import assert from 'node:assert/strict'
import test from 'node:test'
import { generateKeyPairSync } from 'node:crypto'

// A restricted member (Clerk permission org:access:restricted) reaches only the access an admin gave them: their own
// entries, on their membership, and those of any directory group they are in, on the organization. Each tool call signs
// one of them, their choice or else their first, into the console JWT as its `access` claim, as the console does.
// Clerk's Backend API is a stand-in behind a fetch stub, installed before the server loads because the Clerk SDK binds
// fetch when it is imported.

const POD = '8b0c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d'
const chosenAccess = new Map() // Clerk user id → { [Clerk org id]: access id }, as select_access stores it
const groupMembers = new Map() // "<directory>/<group>" → Clerk user ids

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    if (url.origin === 'https://api.clerk.com') {
        const userId = /^\/v1\/users\/([^/]+)$/.exec(url.pathname)?.[1]
        if (userId)
            return json({
                object: 'user',
                id: userId,
                private_metadata: { mcpSelectedAccess: chosenAccess.get(userId) ?? {} },
                public_metadata: {},
                unsafe_metadata: {},
                email_addresses: [],
                phone_numbers: [],
                web3_wallets: [],
                external_accounts: [],
                saml_accounts: [],
                enterprise_accounts: [],
                created_at: 0,
                updated_at: 0,
            })
        const group = /^\/v1\/directories\/([^/]+)\/groups\/([^/]+)\/members$/.exec(url.pathname)
        if (group) {
            const members = groupMembers.get(`${group[1]}/${group[2]}`)
            if (!members) return json({ errors: [{ code: 'resource_not_found' }] }, 404)
            return json({ data: members.map((user_id) => ({ id: `scim_${user_id}`, user_id })), cursor: { starting_after: null } })
        }
    }
    throw new Error(`unexpected request ${url}`)
}

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
process.env.CONSOLE_JWT_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' })
// The Clerk SDK refuses to call without a secret key; the stand-in above answers, so any value does.
process.env.CLERK_SECRET_KEY = 'sk_test_member_access'
process.env.AGENTMAIL_MCP_NO_LISTEN = '1'
process.env.AGENTMAIL_API_URL = 'https://api.example.test'
const { listUserOrgMemberships, resolveClerkConsoleJwt, NoAccessError } = await import('../packages/server/build/index.js')
const { memberEntries, organizationRules, accessClaim } = await import('../packages/server/build/member-access.js')

const claims = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString())

const euSupport = { name: 'EU support', scope: { pod_id: POD }, permissions: { message_read: true, message_send: false } }
const billing = { name: 'Billing inbox', scope: { inbox_id: 'billing@acme.com' }, permissions: 'all' }

// Primes the membership cache with one membership of this user in org_acme.
const memberOf = async (userId, { permissions = ['org:access:restricted'], access = {}, rules = {} } = {}) => {
    await listUserOrgMemberships(userId, {
        listMemberships: async () => ({
            data: [
                {
                    permissions,
                    privateMetadata: { access },
                    organization: {
                        id: 'org_acme',
                        name: 'Acme',
                        publicMetadata: { internalOrgId: 'internal_acme' },
                        privateMetadata: { access_rules: rules },
                    },
                },
            ],
        }),
    })
}

test('a restricted member signs their access into the token, which lasts 15 minutes', async () => {
    await memberOf('user_eu', { access: { acc_eu: euSupport } })
    const token = claims((await resolveClerkConsoleJwt('user_eu', 'org_acme')).jwt)
    assert.deepEqual(token.access, { pod_id: POD, permissions: { message_read: true } })
    assert.equal(token.exp - token.iat, 15 * 60)
})

test('a restricted member uses the access they selected, else their first', async () => {
    await memberOf('user_two', { access: { acc_eu: euSupport, acc_billing: billing } })
    assert.deepEqual(claims((await resolveClerkConsoleJwt('user_two', 'org_acme')).jwt).access, {
        pod_id: POD,
        permissions: { message_read: true },
    })
    chosenAccess.set('user_two', { org_acme: 'acc_billing' })
    assert.deepEqual(claims((await resolveClerkConsoleJwt('user_two', 'org_acme')).jwt).access, {
        inbox_id: 'billing@acme.com',
        permissions: null,
    })
    // A choice that names access they no longer have falls back to their first.
    chosenAccess.set('user_two', { org_acme: 'acc_gone' })
    assert.equal(claims((await resolveClerkConsoleJwt('user_two', 'org_acme')).jwt).access.pod_id, POD)
})

test("a restricted member gets the access of the directory groups they're in", async () => {
    const rules = { rul_support: { directory_id: 'dir_1', group_id: 'grp_support', group_name: 'Support', ...billing } }
    groupMembers.set('dir_1/grp_support', ['user_in_group'])
    await memberOf('user_in_group', { rules })
    assert.equal(claims((await resolveClerkConsoleJwt('user_in_group', 'org_acme')).jwt).access.inbox_id, 'billing@acme.com')

    await memberOf('user_outside', { rules })
    await assert.rejects(resolveClerkConsoleJwt('user_outside', 'org_acme'), NoAccessError)
})

test('a restricted member with no access is told so, and gets no token', async () => {
    await memberOf('user_none')
    await assert.rejects(resolveClerkConsoleJwt('user_none', 'org_acme'), NoAccessError)
})

test('a member without the restriction gets a token with no access claim, as before', async () => {
    await memberOf('user_full', { permissions: ['org:sys_memberships:read'], access: { acc_eu: euSupport } })
    const token = claims((await resolveClerkConsoleJwt('user_full', 'org_acme')).jwt)
    assert.equal(token.access, undefined)
    assert.equal(token.exp - token.iat, 24 * 60 * 60)
})

test('entries and rules that do not parse are left out, as the console leaves them out', () => {
    const entries = memberEntries({
        access: {
            ok: euSupport,
            badPod: { name: 'Not a pod', scope: { pod_id: 'eu' }, permissions: 'all' },
            both: { name: 'Both', scope: { pod_id: POD, inbox_id: 'a@acme.com' }, permissions: 'all' },
            noName: { name: ' ', scope: {}, permissions: 'all' },
            nullGrant: { name: 'Null', scope: {}, permissions: null },
        },
    })
    assert.deepEqual(
        entries.map((entry) => entry.id),
        ['ok']
    )
    const rules = organizationRules({ access_rules: { ok: { directory_id: 'd', group_id: 'g', ...billing }, noGroup: { directory_id: 'd', ...billing } } })
    assert.deepEqual(
        rules.map((rule) => rule.id),
        ['ok']
    )
    assert.deepEqual(accessClaim({ id: 'x', ...billing }), { inbox_id: 'billing@acme.com', permissions: null })
})
