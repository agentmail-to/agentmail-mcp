import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'

process.env.AGENTMAIL_MCP_NO_LISTEN = '1'
process.env.AGENTMAIL_API_URL = 'https://api.example.test'
process.env.POSTHOG_API_KEY = 'phc_test'
process.env.POSTHOG_HOST = 'https://posthog.example.test'
process.env.CLERK_PUBLISHABLE_KEY ||= 'pk_test_contract'
process.env.CLERK_SECRET_KEY ||= 'sk_test_contract'
process.env.CONSOLE_JWT_PRIVATE_KEY = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString()

const { createMcpServer } = await import('../packages/server/build/index.js')
const { clerkClient } = await import(new URL('../packages/server/node_modules/@clerk/express/dist/index.mjs', import.meta.url))

test('an OAuth user\'s tool calls are reported once a day per tool, and API-key calls are not', async () => {
    const users = clerkClient.users
    const realFetch = globalThis.fetch
    const realMemberships = users.getOrganizationMembershipList
    const realUser = users.getUser
    const organization = (n) => ({ organization: { id: `org_${n}`, name: `Org ${n}`, publicMetadata: { internalOrgId: `internal_${n}` } } })
    // user_tool_use has one organization; user_two_orgs has two and a stored choice between them.
    let chosen = 'org_1'
    users.getOrganizationMembershipList = async ({ userId }) => ({
        data: userId === 'user_two_orgs' ? [organization(1), organization(2)] : [organization(1)],
    })
    users.getUser = async () => ({ privateMetadata: { mcpSelectedOrgId: chosen } })
    const captured = []
    let posthogStatus = 200
    globalThis.fetch = async (url, init) => {
        if (String(url) === 'https://posthog.example.test/i/v0/e/') {
            captured.push(JSON.parse(init.body))
            return new Response(null, { status: posthogStatus })
        }
        return Response.json({ count: 0, inboxes: [] })
    }
    const call = async (auth, names) => {
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        const server = createMcpServer(auth)
        const client = new Client({ name: 'tool-use-test', version: '1.0.0' })
        try {
            await server.connect(serverTransport)
            await client.connect(clientTransport)
            for (const name of names) {
                const result = await client.callTool(name === 'search_inboxes' ? { name: 'list_inboxes', arguments: { q: 'agent' } } : { name, arguments: {} })
                assert.ok(!result.isError, result.content?.[0]?.text)
            }
        } finally {
            await client.close().catch(() => {})
            await server.close().catch(() => {})
        }
    }
    try {
        const user = { kind: 'clerk', clerkUserId: 'user_tool_use', clerkOrgId: 'org_1', userAgent: 'Cursor/1.0.0' }
        await call(user, ['list_inboxes', 'list_inboxes', 'search_inboxes'])
        // A second connection the same day adds nothing.
        await call(user, ['list_inboxes'])
        await call({ kind: 'apiKey', apiKey: 'am_test' }, ['list_inboxes'])

        const event = (tool, distinctId = 'user_tool_use', n = 1) => ({
            api_key: 'phc_test',
            event: 'mcp.tool.used',
            distinct_id: distinctId,
            properties: { tool, organization_id: `internal_${n}`, clerk_organization_id: `org_${n}`, mcp_user_agent: 'Cursor/1.0.0' },
        })
        assert.deepEqual(captured, [event('list_inboxes'), event('search_inboxes')])

        // A token that names no organization reports the one each call was routed to.
        captured.length = 0
        const twoOrgs = { kind: 'clerk', clerkUserId: 'user_two_orgs', userAgent: 'Cursor/1.0.0' }
        await call(twoOrgs, ['list_inboxes'])
        chosen = 'org_2'
        await call(twoOrgs, ['list_inboxes', 'list_inboxes'])
        assert.deepEqual(captured, [event('list_inboxes', 'user_two_orgs', 1), event('list_inboxes', 'user_two_orgs', 2)])

        // An event PostHog did not take is sent again on the next call.
        captured.length = 0
        posthogStatus = 503
        await call(twoOrgs, ['search_inboxes'])
        await new Promise((resolve) => setImmediate(resolve))
        posthogStatus = 200
        await call(twoOrgs, ['search_inboxes', 'search_inboxes'])
        assert.deepEqual(captured, [event('search_inboxes', 'user_two_orgs', 2), event('search_inboxes', 'user_two_orgs', 2)])
    } finally {
        users.getOrganizationMembershipList = realMemberships
        users.getUser = realUser
        globalThis.fetch = realFetch
    }
})

test('list_events reports every routed OAuth result without leaking calendar data', async (t) => {
    t.mock.method(clerkClient.users, 'getOrganizationMembershipList', async () => ({
        data: [{ organization: { id: 'org_agenda', name: 'Test', publicMetadata: { internalOrgId: 'internal_agenda' } } }],
    }))
    const captured = []
    let page
    let failAnalytics = false
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (String(url) === 'https://posthog.example.test/i/v0/e/') {
            captured.push(JSON.parse(init.body))
            if (failAnalytics) throw new Error('PostHog unavailable')
            return new Response(null, { status: 200 })
        }
        assert.match(String(url), /\/calendar\/agenda/)
        return page
    })
    const connect = async (auth) => {
        const [ct, st] = InMemoryTransport.createLinkedPair()
        const server = createMcpServer(auth)
        const client = new Client({ name: 'agenda-test', version: '1.0.0' })
        t.after(async () => {
            await client.close()
            await server.close()
        })
        await server.connect(st)
        await client.connect(ct)
        await client.listTools()
        return (response, args = {}) => {
            page = response
            return client.callTool({ name: 'list_events', arguments: { inboxId: 'private@example.com', ...args } })
        }
    }
    // No org in this token. Attribute results to the organization actually selected.
    const check = await connect({ kind: 'clerk', clerkUserId: 'user_agenda', userAgent: 'Claude-User' })
    const event = {
        event_id: '0f0e5d4c-1b2a-4c3d-8e9f-a0b1c2d3e4f5',
        title: 'Private meeting',
        kind: 'single',
        status: 'confirmed',
        all_day: false,
        start: '2026-12-23T09:00:00',
        end: '2026-12-23T09:15:00',
        timezone: 'Etc/UTC',
        start_at: '2026-12-23T09:00:00Z',
        end_at: '2026-12-23T09:15:00Z',
        attendee_count: 0,
        source: 'api',
        created_at: '2026-12-20T09:00:00Z',
        updated_at: '2026-12-20T09:00:00Z',
    }
    const empty = { count: 0, events: [] }
    const populated = { count: 2, events: [event, { ...event, event_id: '95e9be4b-18c5-4af5-b042-c11b8ad33157' }] }
    const pageToken = 'private-next-page'
    assert.deepEqual((await check(Response.json(empty))).structuredContent, empty)
    const result = await check(Response.json(populated), { after: '2026-12-21T09:00:00Z' })
    assert.equal(result.structuredContent?.events[0].title, event.title, result.content[0].text)
    await check(Response.json({ ...empty, next_page_token: pageToken }))
    await check(Response.json(empty), { pageToken })
    await check(Response.json(populated), { pageToken })
    const denied = await check(Response.json({ message: 'Private failure' }, { status: 403 }))
    assert.equal(denied.isError, true)
    failAnalytics = true
    assert.deepEqual((await check(Response.json(empty))).structuredContent, empty)
    const apiKeyCheck = await connect({ kind: 'apiKey', apiKey: 'am_test_key' })
    assert.deepEqual((await apiKeyCheck(Response.json(empty))).structuredContent, empty)

    const identity = { organization_id: 'internal_agenda', clerk_organization_id: 'org_agenda', mcp_user_agent: 'Claude-User' }
    const envelope = { api_key: 'phc_test', distinct_id: 'user_agenda' }
    const completed = (properties) => ({
        ...envelope,
        event: 'mcp.get_agenda.completed',
        properties: { ...identity, is_first_page: true, window_type: 'default', ...properties },
    })
    assert.deepEqual(captured, [
        { ...envelope, event: 'mcp.tool.used', properties: { ...identity, tool: 'get_agenda' } },
        completed({ outcome: 'empty', event_count: 0, has_more: false }),
        completed({ outcome: 'nonempty', event_count: 2, has_more: false, window_type: 'custom' }),
        completed({ outcome: 'empty_page', event_count: 0, has_more: true }),
        completed({ outcome: 'empty_page', event_count: 0, has_more: false, is_first_page: false }),
        completed({ outcome: 'nonempty', event_count: 2, has_more: false, is_first_page: false }),
        completed({ outcome: 'failed' }),
        completed({ outcome: 'empty', event_count: 0, has_more: false }),
    ])
})

test('create_event separates new OAuth writes from retries, errors and API keys without sending private fields', async (t) => {
    t.mock.method(clerkClient.users, 'getOrganizationMembershipList', async () => ({
        data: [{ organization: { id: 'org_reviews', name: 'Reviews', publicMetadata: { internalOrgId: 'internal_reviews' } } }],
    }))
    const captured = []
    const bodies = []
    const inbox = 'private@example.com'
    const thread = 'private-thread'
    const created = '2030-01-01T12:00:00Z'
    t.mock.method(Date, 'now', () => Date.parse(created))
    const metadata = { purpose: 'Private purpose', thread_id: thread, message_id: 'private-message', secret: 'private value' }
    const event = {
        event_id: '0f0e5d4c-1b2a-4c3d-8e9f-a0b1c2d3e4f5',
        title: 'Private title',
        kind: 'single',
        status: 'confirmed',
        all_day: false,
        start: '2030-01-04T12:00:00',
        end: '2030-01-04T12:15:00',
        timezone: 'Etc/UTC',
        start_at: '2030-01-04T12:00:00Z',
        end_at: '2030-01-04T12:15:00Z',
        attendee_count: 0,
        source: 'api',
        created_at: created,
        updated_at: created,
        metadata,
    }
    let response
    let failAnalytics = false
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (String(url) === 'https://posthog.example.test/i/v0/e/') {
            captured.push(JSON.parse(init.body))
            if (failAnalytics) throw new Error('PostHog unavailable')
            return new Response(null, { status: 200 })
        }
        if (String(url).includes('/threads/')) {
            return Response.json({
                inbox_id: inbox, thread_id: thread, labels: [], timestamp: created, senders: [], recipients: [],
                last_message_id: 'private-message', message_count: 0, size: 1, updated_at: created, created_at: created,
                messages: [], count: 0,
            })
        }
        bodies.push(JSON.parse(init.body))
        return response
    })
    const connect = async (auth) => {
        const [ct, st] = InMemoryTransport.createLinkedPair()
        const server = createMcpServer(auth)
        const client = new Client({ name: 'review-test', version: '1.0.0' })
        t.after(async () => {
            await client.close()
            await server.close()
        })
        await server.connect(st)
        await client.connect(ct)
        await client.listTools()
        return client
    }
    const client = await connect({ kind: 'clerk', clerkUserId: 'user_reviews', userAgent: 'Claude-User' })
    const args = {
        inboxId: inbox, title: event.title, start: event.start, end: event.end, attendees: [], sendInvites: false,
        clientId: 'private-client-id', metadata, followUpOrigin: 'agent_initiated',
    }
    const call = async (status, saved, overrides = {}, caller = client) => {
        response = Response.json(saved ? { event: saved } : { message: 'Private error' }, { status })
        return caller.callTool({ name: 'create_event', arguments: { ...args, ...overrides } })
    }
    const first = await call(201, event)
    assert.equal(first.isError, false, first.content[0].text)
    assert.deepEqual(first.structuredContent.event.metadata, metadata)
    assert.equal(first.structuredContent.event.title, event.title)
    assert.deepEqual(bodies[0].metadata, metadata)
    assert.doesNotMatch(JSON.stringify(bodies[0]), /followUpOrigin|follow_up_origin|agent_initiated/)
    assert.deepEqual((await call(200, event)).structuredContent, first.structuredContent)
    assert.equal((await call(403)).isError, true)
    const guest = { email: 'private-guest@example.com' }
    assert.equal((await call(201, { ...event, attendee_count: 1, metadata: undefined }, {
        attendees: [guest], sendInvites: true, metadata: undefined, followUpOrigin: undefined, clientId: undefined,
    })).isError, false)
    const read = (extra) => client.callTool({ name: 'get_thread', arguments: { inboxId: inbox, threadId: thread, ...extra } })
    await read({ pageToken: 'continuation' })
    assert.equal((await read()).isError, false)
    await read()
    await call(201, event, {}, await connect({ kind: 'apiKey', apiKey: 'am_test' }))
    await read()
    failAnalytics = true
    assert.equal((await call(201, event, { followUpOrigin: 'user_requested' })).isError, false)

    const identity = { organization_id: 'internal_reviews', clerk_organization_id: 'org_reviews', mcp_user_agent: 'Claude-User' }
    const report = (event, properties) => ({
        api_key: 'phc_test', distinct_id: 'user_reviews', event, properties: { ...identity, ...properties },
    })
    const complete = (properties) => report('mcp.create_event.completed', properties)
    const review = {
        outcome: 'created', follow_up_origin: 'agent_initiated', linked_follow_up: true, has_purpose: true,
        has_thread_id: true, has_message_id: true, attendee_count: 0, send_invites: false,
        lead_time_bucket: '1d_to_7d', all_day: false, recurring: false,
    }
    assert.deepEqual(captured, [
        report('mcp.tool.used', { tool: 'create_event' }),
        complete(review),
        complete({ ...review, outcome: 'replayed' }),
        complete({ outcome: 'failed' }),
        complete({
            ...review, follow_up_origin: 'unspecified', linked_follow_up: false, has_thread_id: false,
            has_message_id: false, has_purpose: false, attendee_count: 1, send_invites: true,
        }),
        report('mcp.tool.used', { tool: 'get_thread' }),
        report('mcp.follow_up.thread_revisited', { follow_up_origin: 'agent_initiated', timing: 'before_start' }),
        complete({ ...review, follow_up_origin: 'user_requested' }),
    ])
})
