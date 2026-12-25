import assert from 'node:assert/strict'
import test from 'node:test'
import { generateKeyPairSync } from 'node:crypto'

// Access profiles (member-access.ts): each tool call signs the profile its connection was allowed with on the console's
// consent screen (oauth_client_profiles on the membership, by OAuth client ID) into the console JWT as its `access`
// claim, as the console does. Without a choice: no claim for Admins and Members, a Restricted member's first assigned
// profile. A choice that can no longer be used is refused, never widened. Clerk's Backend API is a stand-in behind a
// fetch stub, installed before the server loads because the Clerk SDK binds fetch when it is imported.

const POD = '8b0c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d'
const CLIENT = 'cl_claude'
const groupMembers = new Map() // "<directory>/<group>" → Clerk user ids

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    const group = url.origin === 'https://api.clerk.com' && /^\/v1\/directories\/([^/]+)\/groups\/([^/]+)\/members$/.exec(url.pathname)
    if (group) {
        const members = groupMembers.get(`${group[1]}/${group[2]}`)
        if (!members) return json({ errors: [{ code: 'resource_not_found' }] }, 404)
        return json({ data: members.map((user_id) => ({ id: `scim_${user_id}`, user_id })), cursor: { starting_after: null } })
    }
    throw new Error(`unexpected request ${url}`)
}

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
process.env.CONSOLE_JWT_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' })
// The Clerk SDK refuses to call without a secret key; the stand-in above answers, so any value does.
process.env.CLERK_PUBLISHABLE_KEY = 'pk_test_contract'
process.env.CLERK_SECRET_KEY = 'sk_test_member_access'
process.env.AGENTMAIL_MCP_NO_LISTEN = '1'
process.env.AGENTMAIL_API_URL = 'https://api.example.test'
const { listUserOrgMemberships, resolveClerkConsoleJwt, NoAccessProfileError } = await import('../packages/server/build/index.js')
const { narrowedClaim, connectionProfile, memberProfiles } = await import('../packages/server/build/member-access.js')

const claims = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString())

const support = { name: 'Support', scope: { pod_id: POD }, permissions: { message_read: true, message_send: true, inbox_read: false } }
const billing = { name: 'Billing inbox', scope: { inbox_id: 'billing@acme.com' }, permissions: 'all' }
const readOnly = (parent) => ({ name: 'Read only', scope: {}, permissions: { message_read: true, inbox_read: true }, parent })

let orgCount = 0
/** Caches `userId`'s membership of a new organization, returning its Clerk ID. */
async function member(userId, { permissions = [], privateMetadata = {}, organizationMetadata = {} } = {}) {
    const id = `org_${++orgCount}`
    const organization = { id, name: id, publicMetadata: { internalOrgId: `internal_${id}` }, privateMetadata: organizationMetadata }
    await listUserOrgMemberships(userId, { listMemberships: async () => ({ data: [{ organization, permissions, privateMetadata }] }) })
    return id
}

test('an Admin or Member who allowed Full access signs no claim, for 24 hours', async () => {
    const org = await member('user_admin', { privateMetadata: { custom_profiles: { cus_read: readOnly('full') } } })
    const token = claims((await resolveClerkConsoleJwt('user_admin', org, CLIENT)).jwt)
    assert.equal(token.access, undefined)
    assert.equal(token.exp - token.iat, 24 * 60 * 60)
})

test('a custom profile can only inherit Agent Armor release from an explicit parent grant', async () => {
    const profile = { ...readOnly('full'), permissions: { message_read: true, agent_armor_release: true } }
    const org = await member('user_optin', {
        privateMetadata: { custom_profiles: { cus_optin: profile }, oauth_client_profiles: { [CLIENT]: 'cus_optin' } },
    })
    const token = claims((await resolveClerkConsoleJwt('user_optin', org, CLIENT)).jwt)
    assert.deepEqual(token.access, { permissions: { message_read: true } })
    assert.deepEqual(narrowedClaim({ permissions: null }, profile), token.access)
    assert.deepEqual(narrowedClaim({ permissions: { agent_armor_release: true } }, profile), { permissions: { agent_armor_release: true } })
})

test('a connection allowed with a custom profile signs it, for 15 minutes; another client keeps Full access', async () => {
    const org = await member('user_member', {
        privateMetadata: { custom_profiles: { cus_read: readOnly('full') }, oauth_client_profiles: { [CLIENT]: 'cus_read' } },
    })
    const token = claims((await resolveClerkConsoleJwt('user_member', org, CLIENT)).jwt)
    assert.deepEqual(token.access, { permissions: { message_read: true, inbox_read: true } })
    assert.equal(token.exp - token.iat, 15 * 60)
    assert.equal(claims((await resolveClerkConsoleJwt('user_member', org, 'cl_other')).jwt).access, undefined)
})

test("a Restricted member's connection uses the profile it was allowed with, else their first assigned one", async () => {
    const privateMetadata = { assigned_profiles: { asg_support: support, asg_billing: billing }, custom_profiles: { cus_read: readOnly('asg_support') } }
    const org = await member('user_restricted', { permissions: ['org:access:restricted'], privateMetadata })
    // In name order, Billing inbox comes first.
    assert.deepEqual(claims((await resolveClerkConsoleJwt('user_restricted', org, CLIENT)).jwt).access, { inbox_id: 'billing@acme.com', permissions: null })

    const chosen = await member('user_restricted_2', {
        permissions: ['org:access:restricted'],
        privateMetadata: { ...privateMetadata, oauth_client_profiles: { [CLIENT]: 'cus_read' } },
    })
    // Narrowed inside Support: its pod, and only the permissions both grant.
    assert.deepEqual(claims((await resolveClerkConsoleJwt('user_restricted_2', chosen, CLIENT)).jwt).access, {
        pod_id: POD,
        permissions: { message_read: true },
    })
})

test("a Restricted member gets their directory groups' profiles, not other groups'", async () => {
    groupMembers.set('dir_1/grp_support', ['user_in_group'])
    groupMembers.set('dir_1/grp_sales', ['user_someone_else'])
    const organizationMetadata = {
        group_profiles: {
            grp_a: { ...support, directory_id: 'dir_1', group_id: 'grp_support', group_name: 'Support' },
            grp_b: { ...billing, name: 'Sales', directory_id: 'dir_1', group_id: 'grp_sales', group_name: 'Sales' },
        },
    }
    const org = await member('user_in_group', { permissions: ['org:access:restricted'], organizationMetadata })
    assert.deepEqual(claims((await resolveClerkConsoleJwt('user_in_group', org, CLIENT)).jwt).access, {
        pod_id: POD,
        permissions: { message_read: true, message_send: true },
    })
})

test('a connection whose profile was removed, or no longer fits, is refused rather than widened', async () => {
    const removed = await member('user_removed', { privateMetadata: { oauth_client_profiles: { [CLIENT]: 'cus_gone' } } })
    await assert.rejects(resolveClerkConsoleJwt('user_removed', removed, CLIENT), NoAccessProfileError)

    // Its parent, Support, was taken away by an admin.
    const orphaned = await member('user_orphaned', {
        permissions: ['org:access:restricted'],
        privateMetadata: {
            assigned_profiles: { asg_billing: billing },
            custom_profiles: { cus_read: readOnly('asg_support') },
            oauth_client_profiles: { [CLIENT]: 'cus_read' },
        },
    })
    await assert.rejects(resolveClerkConsoleJwt('user_orphaned', orphaned, CLIENT), NoAccessProfileError)
})

test('a Restricted member with no profile is refused', async () => {
    const org = await member('user_nothing', { permissions: ['org:access:restricted'] })
    await assert.rejects(resolveClerkConsoleJwt('user_nothing', org, CLIENT), /none yet/)
})

test('a token issued after the cached memberships were read reads them again, with the consent screen choice', async () => {
    let reads = 0
    let privateMetadata = { custom_profiles: { cus_read: readOnly('full') } }
    const organization = { id: 'org_fresh', name: 'Fresh', publicMetadata: { internalOrgId: 'internal_fresh' }, privateMetadata: {} }
    const listMemberships = async () => {
        reads++
        return { data: [{ organization, permissions: [], privateMetadata }] }
    }
    const before = Date.now() - 1000
    await listUserOrgMemberships('user_fresh', { listMemberships })
    // The consent screen stores the choice, then Clerk issues the token.
    privateMetadata = { ...privateMetadata, oauth_client_profiles: { [CLIENT]: 'cus_read' } }
    const issuedAt = Date.now() + 1000

    // An older token is served from the cache; the new one is not.
    await listUserOrgMemberships('user_fresh', { listMemberships }, before)
    assert.equal(reads, 1)
    const memberships = await listUserOrgMemberships('user_fresh', { listMemberships }, issuedAt)
    assert.equal(reads, 2)
    assert.equal(memberships[0].privateMetadata.oauth_client_profiles[CLIENT], 'cus_read')
})

test('profiles and narrowing match the console', async () => {
    // A pod narrowed to an inbox names both; a scope outside the parent doesn't fit.
    assert.deepEqual(narrowedClaim({ pod_id: POD, permissions: null }, { name: 'x', scope: { inbox_id: 'a@b.c' }, permissions: 'all' }), {
        pod_id: POD,
        inbox_id: 'a@b.c',
        permissions: null,
    })
    assert.equal(narrowedClaim({ inbox_id: 'a@b.c', permissions: null }, { name: 'x', scope: { pod_id: POD }, permissions: 'all' }), null)

    // Profiles that don't parse, or whose ID isn't their kind's, are left out.
    const profiles = await memberProfiles(
        {
            privateMetadata: {
                assigned_profiles: { asg_ok: support, cus_wrong_prefix: billing, asg_bad: { name: '', scope: {}, permissions: 'all' } },
                custom_profiles: { cus_ok: readOnly('asg_ok'), cus_bad_parent: readOnly('someone') },
            },
            organization: { privateMetadata: {} },
        },
        'user_x',
        true,
        async () => new Set()
    )
    assert.deepEqual(
        profiles.map(({ id, available }) => [id, available]),
        [
            ['asg_ok', true],
            ['cus_ok', true],
        ]
    )
    assert.equal(connectionProfile(profiles, undefined)?.id, 'asg_ok')
    assert.equal(connectionProfile(profiles, 'cus_ok')?.id, 'cus_ok')
    assert.equal(connectionProfile(profiles, 'full'), undefined)
})

test('OAuth discovery uses the selected profile and the API effective grants', async (t) => {
    const { EventEmitter } = await import('node:events')
    const { filterToolDiscovery, toolsListJsonFor, loadProtocolSnapshot } = await import('../packages/server/build/index.js')
    const user = 'user_discovery'
    const org = await member(user, {
        privateMetadata: {
            custom_profiles: { cus_read: readOnly('full') },
            oauth_client_profiles: { [CLIENT]: 'cus_read' },
        },
    })
    let access
    const original = globalThis.fetch
    t.after(() => { globalThis.fetch = original })
    globalThis.fetch = async (input, init) => {
        if (String(input) !== 'https://api.example.test/v0/auth/me') return original(input, init)
        access = claims(init.headers.Authorization.slice(7)).access
        return json({ permissions: ['message_read'] })
    }
    const discover = async (clerkUserId, clerkOrgId) => {
        const req = { body: { method: 'tools/list' }, authSource: { kind: 'clerk', clerkUserId, clerkOrgId, clerkClientId: CLIENT, getStarted: true } }
        await filterToolDiscovery(req, new EventEmitter(), () => {})
        return JSON.parse(toolsListJsonFor(await loadProtocolSnapshot(), req.authSource)).tools.map(t => t.name)
    }
    const tools = await discover(user, org)
    assert.deepEqual(access.permissions, { inbox_read: true, message_read: true })
    assert.ok(tools.includes('get_message'))
    assert.ok(!tools.includes('list_organizations') && !tools.includes('select_organization'))
    assert.ok(!tools.includes('get_started') && !tools.includes('send_message') && !tools.includes('list_inboxes'))

    // A single membership resolves automatically even without a token organization.
    assert.deepEqual(await discover(user), tools)
    globalThis.fetch = async () => json({}, 403)
    assert.deepEqual(await discover(user), [])
    assert.deepEqual(await discover(user, org), [])
})

test('an unpinned user can select an organization and rediscover the catalog', async (t) => {
    const { EventEmitter } = await import('node:events')
    const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client')
    const { createMcpServer, filterToolDiscovery } = await import('../packages/server/build/index.js')
    const { clerkClient } = await import(new URL('../packages/server/node_modules/@clerk/express/dist/index.mjs', import.meta.url))
    const clerkUserId = 'user_multiple'
    const memberships = ['org_a', 'org_b', 'org_restricted'].map(id => ({
        permissions: id === 'org_restricted' ? ['org:access:restricted'] : [],
        organization: { id, name: id, publicMetadata: { internalOrgId: 'internal_' + id } },
    }))
    await listUserOrgMemberships(clerkUserId, { listMemberships: async () => ({ data: memberships }) })
    const { users } = clerkClient
    const original = { getUser: users.getUser, updateUserMetadata: users.updateUserMetadata }
    const originalFetch = globalThis.fetch
    t.after(() => { Object.assign(users, original); globalThis.fetch = originalFetch })
    let privateMetadata = {}
    users.getUser = async () => ({ privateMetadata })
    users.updateUserMetadata = async (_, update) => { privateMetadata = update.privateMetadata }
    globalThis.fetch = async () => json({ permissions: ['message_read'] })
    const authSource = { kind: 'clerk', clerkUserId }
    const discover = async (clerkOrgId) => {
        const req = { body: { method: 'tools/list' }, authSource: { ...authSource, clerkOrgId } }
        await filterToolDiscovery(req, new EventEmitter(), () => {})
        const server = createMcpServer(req.authSource)
        const client = new Client({ name: 'discovery', version: '1' })
        const [a, b] = InMemoryTransport.createLinkedPair()
        t.after(async () => { await client.close(); await server.close() })
        await server.connect(b)
        await client.connect(a)
        const { tools } = await client.listTools()
        return { names: tools.map(tool => tool.name), client }
    }
    const { names, client } = await discover()
    assert.deepEqual(names, ['list_organizations', 'select_organization'])
    const selected = await client.callTool({ name: 'select_organization', arguments: { organization: 'org_b' } })
    assert.equal(selected.structuredContent.organizationId, 'org_b')
    assert.match(selected.content[1].text, /Refresh/)
    const afterSelection = (await discover()).names
    assert.ok(afterSelection.includes('get_message'))
    assert.ok(afterSelection.includes('list_organizations') && afterSelection.includes('select_organization'))

    // A consent-screen selection takes precedence over the same user's saved choice.
    const pinned = (await discover('org_a')).names
    assert.ok(pinned.includes('get_message'))
    assert.ok(!pinned.includes('list_organizations') && !pinned.includes('select_organization'))

    globalThis.fetch = async () => json({}, 401)
    assert.deepEqual((await discover()).names, names)
    assert.deepEqual((await discover('org_a')).names, [])

    // A missing profile in the stored organization must still allow switching out of it.
    privateMetadata = { mcpSelectedOrgId: 'org_restricted' }
    globalThis.fetch = async () => { throw new Error('no profile should reach the API') }
    assert.deepEqual((await discover()).names, names)
})

test('discovery distinguishes missing membership from a temporary Clerk failure', async (t) => {
    const { EventEmitter } = await import('node:events')
    const { filterToolDiscovery } = await import('../packages/server/build/index.js')
    const { clerkClient } = await import(new URL('../packages/server/node_modules/@clerk/express/dist/index.mjs', import.meta.url))
    const { users } = clerkClient
    const original = users.getOrganizationMembershipList
    t.after(() => { users.getOrganizationMembershipList = original })

    const discover = async (user, org) => {
        const req = {
            body: { id: 27, method: 'tools/list' },
            authSource: { kind: 'clerk', clerkUserId: user, clerkOrgId: org },
        }
        const res = new EventEmitter()
        res.status = code => { res.statusCode = code; return res }
        res.json = body => { res.body = body }
        await filterToolDiscovery(req, res, () => assert.fail('must not serve the full catalog'))
        assert.equal(res.body.id, 27)
        assert.equal(res.body.result, undefined)
        return [res.statusCode, res.body.error.message]
    }

    users.getOrganizationMembershipList = async () => ({ data: [] })
    const [setupStatus, setup] = await discover('user_setup')
    assert.equal(setupStatus, 200)
    assert.match(setup, /console\.agentmail\.to.*finish setup/)

    await member('user_removed')
    const [lostStatus, lost] = await discover('user_removed', 'org_removed')
    assert.equal(lostStatus, 200)
    assert.match(lost, /Reconnect and choose another organization/)
    assert.doesNotMatch(lost, /org_removed|user_removed/)

    const restricted = await member('user_no_profile', { permissions: ['org:access:restricted'] })
    for (const org of [restricted, undefined]) {
        const [profileStatus, profile] = await discover('user_no_profile', org)
        assert.equal(profileStatus, 200)
        assert.match(profile, /Ask an admin.*reconnect/)
    }

    users.getOrganizationMembershipList = async () => { throw new Error('private upstream detail') }
    const [status, message] = await discover('user_outage')
    assert.equal(status, 503)
    assert.match(message, /Retry shortly/)
    assert.doesNotMatch(message, /private upstream/)
})
