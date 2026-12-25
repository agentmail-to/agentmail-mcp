import './discovery-api.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

process.env.AGENTMAIL_MCP_NO_LISTEN = '1'
// Fake but well-formed Clerk keys, so the OAuth challenge path is mounted.
process.env.CLERK_PUBLISHABLE_KEY = `pk_test_${Buffer.from('example.clerk.accounts.dev$').toString('base64')}`
process.env.CLERK_SECRET_KEY = 'sk_test_protocol_eras'

const { app } = await import('../packages/server/build/index.js')

const server = app.listen(0)
await new Promise((resolve) => server.once('listening', resolve))
const { port } = server.address()
const url = new URL(`http://127.0.0.1:${port}/mcp`)
test.after(() => server.close())

async function connect(t, mode, options = {}) {
    const client = new Client({ name: 'eras-test', version: '1.0.0' }, { versionNegotiation: { mode }, ...options })
    t.after(() => client.close().catch(() => {}))
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { 'x-api-key': 'am_dummy' } } }))
    return client
}

const counters = async () => (await (await fetch(`http://127.0.0.1:${port}/health`)).json()).requests.protocol_fast_path

const MODERN_META = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'eras-test', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {},
}

/** A raw 2026-07-28 request, so assertions see the wire and not a client's parsed view. */
const modern = (method, extraHeaders = { 'x-api-key': 'am_dummy' }, params = {}, init = {}) =>
    fetch(url, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': '2026-07-28',
            'mcp-method': method,
            ...extraHeaders,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'eras', method, params: { ...params, _meta: MODERN_META } }),
        ...init,
    })

test('a 2026-07-28 client negotiates the modern era over server/discover', async (t) => {
    const client = await connect(t, { pin: '2026-07-28' })
    assert.equal(client.getProtocolEra(), 'modern')
    assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28')
    assert.match(client.getInstructions() ?? '', /AgentID/, 'instructions delivered on the modern path')
})

test('server/discover on the wire offers 2026-07-28 with the tools capability', async () => {
    const res = await modern('server/discover')
    assert.equal(res.status, 200)
    const { result } = await res.json()
    assert.deepEqual(result.supportedVersions, ['2026-07-28'])
    assert.ok(result.capabilities.tools)
    assert.match(result.instructions, /AgentID/)
})

test('modern tools/list and tools/call go to the SDK, not the 2025-era fast path', async (t) => {
    const before = await counters()
    const client = await connect(t, { pin: '2026-07-28' })
    const { tools } = await client.listTools()
    assert.ok(tools.length > 30)
    assert.equal((await counters()).tools_list, before.tools_list)
    // No real API behind it: the call must still come back as a tool result, not a protocol error.
    const result = await client.callTool({ name: 'list_inboxes', arguments: { limit: 1 } })
    assert.equal(typeof result.isError, 'boolean')
})

test('a 2025-era client still negotiates the legacy era and works', async (t) => {
    const client = await connect(t, 'legacy')
    assert.equal(client.getProtocolEra(), 'legacy')
    assert.equal(client.getNegotiatedProtocolVersion(), '2025-11-25')
    const { tools } = await client.listTools()
    assert.ok(tools.length > 30)
})

test('list_events and get_agenda are both listed and use the same agenda endpoint in both protocol eras', async (t) => {
    const realFetch = globalThis.fetch
    const requests = []
    t.mock.method(globalThis, 'fetch', async (input, init) => {
        const target = new URL(input.url ?? input)
        if (target.hostname === '127.0.0.1' || target.pathname === '/v0/auth/me') return realFetch(input, init)
        requests.push({ method: init?.method ?? input.method, target })
        return Response.json({ events: [], count: 0, next_page_token: 'next' })
    })
    const args = { inboxId: 'a@example.com', after: '2026-12-01T00:00:00Z', limit: 10, pageToken: 'current' }
    for (const mode of ['legacy', { pin: '2026-07-28' }]) {
        const client = await connect(t, mode)
        const { tools } = await client.listTools()
        assert.equal(tools.find(tool => tool.name === 'get_agenda').title, 'Get Agenda')
        assert.doesNotMatch(JSON.stringify(tools.filter(tool => tool.name !== 'get_agenda')) + client.getInstructions(), /get_agenda|Get Agenda/)
        const list = tools.find(tool => tool.name === 'list_events')
        assert.equal(list.title, 'List Events')
        assert.equal(list.annotations.readOnlyHint, true)
        for (const name of ['list_events', 'get_agenda']) {
            const result = await client.callTool({ name, arguments: args })
            assert.deepEqual(result.structuredContent, { events: [], count: 0, nextPageToken: 'next' })
            const { method, target } = requests.shift()
            assert.equal(method, 'GET')
            assert.equal(target.pathname, '/v0/inboxes/a%40example.com/calendar/agenda')
            assert.equal(target.searchParams.get('page_token'), args.pageToken)
            assert.equal(target.searchParams.get('limit'), '10')
            assert.equal(Date.parse(target.searchParams.get('after')), Date.parse(args.after))
        }
    }
    assert.equal(requests.length, 0)
})

test('respond_to_event and respond_to_invitation are both listed and submit the same RSVP in both protocol eras', async (t) => {
    const realFetch = globalThis.fetch
    const requests = []
    const eventId = 'a1d5c7e9-2b4f-4c6a-9e8d-3f7b1c5a9d20'
    const args = { inboxId: 'a@example.com', eventId, status: 'tentative', comment: 'Checking', sendReply: false, ifMatch: '"v1"' }
    const start = '2026-12-01T10:00:00Z'
    const end = '2026-12-01T11:00:00Z'
    t.mock.method(globalThis, 'fetch', async (input, init) => {
        const target = new URL(input.url ?? input)
        if (target.hostname === '127.0.0.1' || target.pathname === '/v0/auth/me') return realFetch(input, init)
        requests.push(new Request(input, init))
        return Response.json({ event: {
            event_id: eventId, kind: 'single', title: 'Planning', status: 'confirmed', all_day: false,
            start, end, timezone: 'UTC', start_at: start, end_at: end, attendee_count: 1,
            source: 'email', response_status: 'tentative', created_at: start, updated_at: start,
        } })
    })
    for (const mode of ['legacy', { pin: '2026-07-28' }]) {
        const client = await connect(t, mode)
        const { tools } = await client.listTools()
        assert.equal(tools.find(tool => tool.name === 'respond_to_invitation').title, 'Respond to Invitation')
        // search_messages keeps its old definition too, which names respond_to_invitation.
        const current = tools.filter(tool => !['respond_to_invitation', 'search_messages'].includes(tool.name))
        assert.doesNotMatch(JSON.stringify(current) + client.getInstructions(), /respond_to_invitation|Respond to Invitation/)
        const respond = tools.find(tool => tool.name === 'respond_to_event')
        assert.equal(respond.title, 'Respond to Event')
        assert.equal(respond.annotations.idempotentHint, false)
        for (const name of ['respond_to_event', 'respond_to_invitation']) {
            const result = await client.callTool({ name, arguments: args })
            assert.equal(result.structuredContent?.event.responseStatus, args.status, JSON.stringify(result))
            assert.equal(requests.length, 1)
            const request = requests.shift()
            assert.equal(request.method, 'POST')
            assert.equal(new URL(request.url).pathname, `/v0/inboxes/a%40example.com/calendar/events/${eventId}/respond`)
            assert.equal(request.headers.get('if-match'), args.ifMatch)
            assert.deepEqual(await request.json(), { status: args.status, comment: args.comment, send_reply: false })
        }
    }
})

test('removed Drive tools cannot be discovered or called by cached name in either protocol era', async (t) => {
    for (const mode of ['legacy', { pin: '2026-07-28' }]) {
        const client = await connect(t, mode)
        const { tools } = await client.listTools()
        const names = new Set(tools.map((tool) => tool.name))
        assert.ok(names.has('get_attachment'))
        for (const name of ['upload_file', 'list_files', 'get_file', 'delete_file']) {
            assert.ok(!names.has(name))
            await assert.rejects(client.callTool({ name, arguments: {} }), new RegExp(`Tool ${name} not found`))
        }
    }
})

/** The JSON-RPC message in a response, whether sent as JSON or as a one-event SSE stream. */
async function messageOf(res) {
    const text = await res.text()
    if (!(res.headers.get('content-type') ?? '').includes('text/event-stream')) return JSON.parse(text)
    return JSON.parse(
        text
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .at(-1)
            .slice('data:'.length)
    )
}

test('2026-07-28 tools/list may be cached per caller for five minutes; nothing else changes', async () => {
    const { result: list } = await messageOf(await modern('tools/list'))
    assert.equal(list.ttlMs, 5 * 60 * 1000)
    // Private: users in the get_started test get a different list.
    assert.equal(list.cacheScope, 'private')

    // server/discover keeps the SDK's conservative defaults.
    const { result: discover } = await messageOf(await modern('server/discover'))
    assert.equal(discover.ttlMs, 0)
    assert.equal(discover.cacheScope, 'private')

    // 2025-era responses never carry cache fields.
    const legacy = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-api-key': 'am_dummy' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    const { result: legacyList } = await messageOf(legacy)
    assert.ok(legacyList.tools.length > 30)
    assert.equal('ttlMs' in legacyList, false)
    assert.equal('cacheScope' in legacyList, false)
})

test('an unauthenticated server/discover gets the OAuth challenge, as initialize does', async () => {
    const res = await modern('server/discover', {})
    assert.equal(res.status, 401)
    assert.match(res.headers.get('www-authenticate') ?? '', /resource_metadata=/)
})

// This stateless server never sends tools/list_changed: the tool list changes only with a
// deploy, and clients see it on their next tools/list. Advertising listChanged made Claude Code
// open subscriptions/listen streams that sat idle in an admission slot until requestTimeout cut
// them at 30 s, about 550k a day (Manufact, 2026-10-13..19).
test('a 2026-07-28 client that watches the tool, prompt and resource lists opens no listen stream', async (t) => {
    const watch = { onChanged: () => {} }
    const client = await connect(t, { pin: '2026-07-28' }, { listChanged: { tools: watch, prompts: watch, resources: watch } })
    assert.equal(client.getProtocolEra(), 'modern')
    assert.equal(client.autoOpenedSubscription, undefined)
})

test('neither era advertises listChanged for tools, prompts or resources', async () => {
    const { result: discover } = await messageOf(await modern('server/discover'))
    for (const capability of ['tools', 'prompts', 'resources']) {
        assert.equal(discover.capabilities[capability].listChanged, false, capability)
    }

    const legacy = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-api-key': 'am_dummy' },
        body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'eras-test', version: '1' } },
        }),
    })
    const { result: initialize } = await messageOf(legacy)
    for (const capability of ['tools', 'prompts', 'resources']) {
        assert.equal(initialize.capabilities[capability].listChanged, false, capability)
    }
})

/** A raw 2025-era request with no initialize first, as Codex sends resources/list. */
const legacy = (method, params) =>
    fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-api-key': 'am_dummy' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params && { params }) }),
    })

// Codex calls resources/list and resources/templates/list whether or not they are advertised.
test('resources and prompts list empty in both eras', async (t) => {
    for (const mode of ['legacy', { pin: '2026-07-28' }]) {
        const client = await connect(t, mode)
        assert.deepEqual((await client.listResources()).resources, [])
        assert.deepEqual((await client.listResourceTemplates()).resourceTemplates, [])
        assert.deepEqual((await client.listPrompts()).prompts, [])
    }

    const { result: resources } = await messageOf(await legacy('resources/list'))
    assert.deepEqual(resources.resources, [])
    const { result: templates } = await messageOf(await legacy('resources/templates/list'))
    assert.deepEqual(templates.resourceTemplates, [])
    const { result: prompts } = await messageOf(await legacy('prompts/list'))
    assert.deepEqual(prompts.prompts, [])
})

test('reading a resource or getting a prompt is a not-found error', async () => {
    const { error: read } = await messageOf(await legacy('resources/read', { uri: 'agentmail://nothing' }))
    assert.equal(read.code, -32602)
    assert.equal(read.data.uri, 'agentmail://nothing')
    const { error: prompt } = await messageOf(await legacy('prompts/get', { name: 'nothing' }))
    assert.equal(prompt.code, -32602)
})

// For a client that listens anyway: nothing it asks for can be honored, so the stream is
// acknowledged and ended at once rather than left holding a slot until requestTimeout.
test('a listen request for tool changes is acknowledged and ended at once', async () => {
    const started = Date.now()
    const res = await modern(
        'subscriptions/listen',
        undefined,
        { notifications: { toolsListChanged: true } },
        { signal: AbortSignal.timeout(10_000) }
    )
    const text = await res.text()
    assert.ok(Date.now() - started < 5_000, `listen stayed open ${Date.now() - started} ms`)
    assert.match(text, /notifications\/subscriptions\/acknowledged/)
    assert.match(text, /"resultType":"complete"/)
})

test('each tools/list uses only the current credential across regions and both protocol eras', async () => {
    const list = async (key, legacy) => {
        const headers = { 'x-api-key': key }
        const res = legacy ? await fetch(url, {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        }) : await modern('tools/list', headers)
        return messageOf(res)
    }
    for (const legacy of [true, false]) {
        const names = async (key) => (await list(key, legacy)).result.tools.map((tool) => tool.name)
        assert.deepEqual(await names('am_read'), [
            'list_threads', 'search_threads', 'get_thread', 'get_attachment',
            'list_messages', 'search_messages', 'get_message',
        ])
        assert.deepEqual(await names('am_eu_send'), ['send_message', 'reply_to_message', 'forward_message'])
        assert.deepEqual(await names('am_empty'), [])
        assert.deepEqual(await names('am_invalid'), [])
        for (const key of ['am_failure', 'am_old']) {
            const response = await list(key, legacy)
            assert.equal(response.error.code, -32603)
            assert.equal(response.result, undefined)
        }
        const all = await names('am_dummy')
        assert.ok(!all.includes('list_organizations') && !all.includes('select_organization'))
    }
})
