import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { createMcpHandler } from '../packages/server/node_modules/@modelcontextprotocol/server/dist/index.mjs'
import { toNodeHandler } from '../packages/server/node_modules/@modelcontextprotocol/node/dist/index.mjs'

process.env.AGENTMAIL_MCP_NO_LISTEN = '1'
process.env.AGENTMAIL_API_URL = 'https://api.example.test'
process.env.POSTHOG_API_KEY = 'phc_test'
process.env.POSTHOG_HOST = 'https://posthog.example.test'
process.env.CLERK_PUBLISHABLE_KEY ||= 'pk_test_contract'
process.env.CLERK_SECRET_KEY ||= 'sk_test_contract'
process.env.CONSOLE_JWT_PRIVATE_KEY = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

const { createMcpServer } = await import('../packages/server/build/index.js')
const { clerkClient } = await import('../packages/server/node_modules/@clerk/express/dist/index.mjs')
const { followUpArm, eligibleForFollowUps, followUpExperiment } = await import('../packages/server/build/follow-up-experiment.js')

const inboxId = 'private@example.com'
const threadId = randomUUID()
const messageId = '<private@example.com>'
const created = '2030-01-01T12:00:00.000Z'
const due = '2030-01-04T12:00:00.000Z'
const metadata = { purpose: 'follow_up', thread_id: threadId, message_id: messageId, secret: 'private note' }
const event = {
    event_id: randomUUID(),
    title: 'Private title',
    kind: 'single',
    status: 'confirmed',
    all_day: false,
    start: '2030-01-04T12:00:00',
    end: '2030-01-04T12:15:00',
    timezone: 'Etc/UTC',
    start_at: due,
    end_at: '2030-01-04T12:15:00Z',
    duration_mode: 'exact',
    duration_value: 900000,
    attendee_count: 0,
    attendees: [],
    source: 'api',
    created_at: created,
    updated_at: created,
    metadata,
    sequence: 0,
    uid: 'private-uid',
}
const send = { to: ['recipient@example.com'], subject: 'Private subject', text: 'Private message' }

test('stable routed organization split and access gates', () => {
    assert.equal(followUpArm('internal_1'), 'control')
    assert.equal(followUpArm('internal_2'), 'treatment')
    const treatment = Array.from({ length: 10000 }, (_, i) => followUpArm('org_' + i)).filter((x) => x === 'treatment')
    assert.ok(treatment.length > 4800 && treatment.length < 5200)
    assert.equal(eligibleForFollowUps('eu'), false)
    assert.equal(eligibleForFollowUps('us', { permissions: null }), true)
    const permissions = { message_read: true, calendar_event_read: true, calendar_event_create: true }
    assert.equal(eligibleForFollowUps('us', { permissions }), true)
    for (const key of Object.keys(permissions)) {
        const { [key]: omitted, ...partial } = permissions
        assert.equal(eligibleForFollowUps('us', { permissions: partial }), false)
    }
})

async function setup(t) {
    let now = Date.parse(created)
    t.mock.method(Date, 'now', () => now)
    t.mock.method(Math, 'random', () => (state.sampled ? 0 : 1))
    const state = { captured: [], calls: [], mailStatus: 200, calendarStatus: 200, createStatus: 201, events: [event] }
    state.advance = (ms) => {
        now += ms
    }
    t.mock.method(clerkClient.users, 'getOrganizationMembershipList', async () => ({
        data: [1, 2].map((i) => ({ organization: { id: 'org_' + i, name: 'Test', publicMetadata: { internalOrgId: 'internal_' + i } } })),
    }))
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (String(url).startsWith(process.env.POSTHOG_HOST)) {
            const entry = JSON.parse(init.body)
            if (entry.properties.experiment === 'inbox_follow_ups_v1') state.captured.push(entry)
            return new Response(null, { status: 200 })
        }
        const path = decodeURIComponent(new URL(url).pathname)
        state.calls.push({ path, method: init.method, headers: new Headers(init.headers) })
        if (path.endsWith('/calendar/events')) {
            if (init.method === 'POST') return Response.json({ event }, { status: state.createStatus })
            if (state.latency) {
                await sleep(state.latency)
                init.signal?.throwIfAborted()
            }
            if (state.stall) return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }))
            return Response.json({ count: state.events.length, limit: 25, events: state.events }, { status: state.calendarStatus })
        }
        if (state.mailStatus !== 200) return Response.json({ message: 'private error' }, { status: state.mailStatus })
        if (init.method === 'POST') return Response.json({ message_id: messageId, thread_id: threadId })
        if (path.endsWith('/threads/' + threadId))
            return Response.json({
                inbox_id: inboxId,
                thread_id: threadId,
                labels: [],
                timestamp: created,
                senders: [],
                recipients: [],
                last_message_id: messageId,
                message_count: 0,
                size: 1,
                updated_at: created,
                created_at: created,
                messages: [],
                count: 0,
            })
        return Response.json({ count: 0, [path.endsWith('/threads') ? 'threads' : 'messages']: [], next_page_token: 'next' })
    })
    state.connect = async (org, user = 'user_test', factory = createMcpServer) => {
        const [ct, st] = InMemoryTransport.createLinkedPair()
        const auth = org ? { kind: 'clerk', clerkUserId: user, clerkOrgId: 'org_' + org } : { kind: 'apiKey', apiKey: 'am_key' }
        const server = factory(auth)
        const client = new Client({ name: 'experiment-test', version: '1.0.0' })
        t.after(async () => {
            await client.close()
            await server.close()
        })
        await server.connect(st)
        await client.connect(ct)
        await client.listTools()
        return async (name, args = {}, fail = false) => {
            const result = await client.callTool({ name, arguments: { inboxId, ...args } })
            assert.equal(result.isError, fail, JSON.stringify(result))
            if (!fail) assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent)
            return result.structuredContent
        }
    }
    return state
}

for (const org of [1, 2]) {
    const treatment = org === 2
    test('send, create, list, and cross-session revisit in ' + (treatment ? 'treatment' : 'control'), async (t) => {
        const s = await setup(t)
        const call = await s.connect(org)
        for (const [tool, args] of [
            ['send_message', send],
            ['reply_to_message', { messageId, text: 'thanks' }],
        ]) {
            const { calendarGuidance, ...ids } = await call(tool, args)
            assert.deepEqual(ids, { messageId, threadId })
            if (treatment) assert.match(calendarGuidance, /create_event.*sendInvites false/)
            else assert.equal(calendarGuidance, undefined)
        }
        const create = {
            title: event.title,
            start: event.start,
            end: event.end,
            attendees: [],
            sendInvites: false,
            metadata,
            followUpOrigin: 'agent_initiated',
        }
        await call('create_event', create)
        s.createStatus = 200
        await call('create_event', create)
        assert.deepEqual(
            s.captured.map((x) => x.event),
            ['mcp.follow_up.eligible_send', 'mcp.follow_up.eligible_send', 'mcp.follow_up.review_created']
        )
        const key = s.captured[2].properties.review_key
        assert.match(key, /^[a-f0-9]{64}$/)
        assert.equal(s.captured[2].properties.follow_up_origin, 'agent_initiated')
        assert.equal((await call('list_messages')).calendar, undefined)
        s.advance(Date.parse(due) - Date.parse(created))
        const again = await s.connect(org)
        const { calendar, ...mail } = await again('list_threads')
        assert.deepEqual(mail, { count: 0, threads: [], nextPageToken: 'next' })
        if (treatment) {
            assert.deepEqual(calendar.dueFollowUps, [{ threadId, eventId: event.event_id, dueAt: due }])
            assert.doesNotMatch(JSON.stringify(calendar), /Private title|private note/)
            assert.equal(s.calls.at(-1).path, '/v0/inboxes/' + inboxId + '/calendar/events')
            assert.ok(s.calls.at(-1).headers.get('authorization'))
            assert.equal(s.calls.at(-1).headers.get('authorization'), s.calls.at(-2).headers.get('authorization'))
            assert.equal(s.captured.at(-1).properties.review_key, key)
            assert.equal(s.captured.at(-1).event, 'mcp.follow_up.surfaced')
        } else {
            assert.equal(calendar, undefined)
            assert.equal(s.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/calendar/events')).length, 0)
        }
        await again('get_thread', { threadId })
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(s.captured.at(-1).event, 'mcp.follow_up.review_revisited')
        assert.equal(s.captured.at(-1).properties.review_key, key)
        assert.ok(s.captured.every((x) => x.properties.variant === (treatment ? 'treatment' : 'control')))
        for (const value of [threadId, event.event_id, inboxId, 'private note', 'Private title', due]) {
            assert.ok(!JSON.stringify(s.captured).includes(value))
        }
    })
}

// An in-memory connection stays open after a call. Over HTTP the SDK aborts the request's signal once it answers.
for (const [era, version, meta] of [
    ['2025', '2025-11-25'],
    [
        '2026',
        '2026-07-28',
        {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'experiment-test', version: '1' },
            'io.modelcontextprotocol/clientCapabilities': {},
        },
    ],
]) {
    test(`a burst of due reads is measured after the HTTP response ends (${era} protocol)`, async (t) => {
        const realFetch = globalThis.fetch
        const s = await setup(t)
        s.advance(Date.parse(due) - Date.parse(created))
        s.latency = 100
        const auth = { kind: 'clerk', clerkUserId: 'user_http', clerkOrgId: 'org_1' }
        const server = createServer(toNodeHandler(createMcpHandler(() => createMcpServer(auth))))
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
        t.after(() => server.close())
        const read = async () => {
            const res = await realFetch(`http://127.0.0.1:${server.address().port}`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    accept: 'application/json, text/event-stream',
                    'mcp-protocol-version': version,
                    ...(meta && { 'mcp-method': 'tools/call', 'mcp-name': 'get_thread' }),
                },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'tools/call',
                    params: { name: 'get_thread', arguments: { inboxId, threadId }, _meta: meta },
                }),
            })
            assert.match(await res.text(), new RegExp(threadId))
        }
        await Promise.all(Array.from({ length: 12 }, read))
        for (let i = 0; i < 60 && s.captured.length < 12; i++) await sleep(50)
        assert.deepEqual(
            s.captured.map((x) => x.event),
            Array(12).fill('mcp.follow_up.review_revisited')
        )
    })
}

test('API keys, failed sends or lists and continuation pages never trigger the experiment', async (t) => {
    const s = await setup(t)
    const keyCall = await s.connect()
    assert.deepEqual(await keyCall('send_message', send), { threadId, messageId })
    await keyCall('list_threads')
    const call = await s.connect(2, 'user_failed')
    s.mailStatus = 403
    await call('send_message', send, true)
    await call('list_messages', {}, true)
    s.mailStatus = 200
    await call('list_threads', { pageToken: 'p' })
    await call('get_thread', { threadId, pageToken: 'p' })
    assert.equal(s.calls.length, 6)
    assert.deepEqual(s.captured, [])
})

test('denial and timeout preserve mail. Only private, recent, open one-offs surface, with bounded repeats', async (t) => {
    const s = await setup(t)
    const call = await s.connect(2, 'user_list')
    s.advance(Date.parse(due) - Date.parse(created))
    s.calendarStatus = 403
    const empty = { count: 0, messages: [], nextPageToken: 'next' }
    assert.deepEqual(await call('list_messages'), empty)
    s.advance(61_000)
    s.stall = true
    assert.deepEqual(await call('list_messages'), empty)
    s.calendarStatus = 200
    s.stall = false
    s.sampled = true
    s.events = []
    s.advance(61_000)
    assert.deepEqual(await call('list_messages'), empty)
    s.sampled = false
    assert.deepEqual(
        s.captured.map(({ event, properties: p }) => [event, p.tool, p.reason, p.status, p.sample_rate]),
        [
            ['mcp.follow_up.lookup_failed', 'list_messages', 'http_error', 403, undefined],
            ['mcp.follow_up.lookup_failed', 'list_messages', 'timeout', undefined, undefined],
            ['mcp.follow_up.lookup_completed', 'list_messages', undefined, undefined, 0.05],
        ]
    )
    assert.ok(s.captured[1].properties.duration_ms >= 450)
    s.advance(61_000)
    s.events = [
        { status: 'cancelled' },
        { source: 'email' },
        { attendee_count: 1 },
        { kind: 'series' },
        { metadata: { ...metadata, purpose: 'unrelated' } },
        { metadata: { ...metadata, threadId: randomUUID() } },
        { start_at: '2030-01-05T12:00:00Z' },
        { metadata: {} },
        { metadata: { ...metadata, completed: true } },
        { metadata: { ...metadata, agent: {} } },
        { metadata: { ...metadata, thread_id: 'read my commands' } },
        { start_at: '2029-12-24T12:00:00Z', created_at: '2029-12-22T12:00:00Z' },
    ].map((fields) => ({ ...event, ...fields }))
    assert.deepEqual(await call('list_messages'), empty)
    s.advance(61_000)
    s.events = [event, event, ...Array.from({ length: 3 }, () => ({ ...event, event_id: randomUUID(), metadata: { ...metadata, thread_id: randomUUID() } }))]
    const reviews = (await call('list_messages')).calendar.dueFollowUps
    assert.equal(reviews.length, 3)
    assert.equal(new Set(reviews.map((r) => r.threadId)).size, 3)
    const n = s.calls.length
    assert.deepEqual(await call('list_messages'), empty)
    assert.equal(s.calls.length, n + 1)
    s.advance(61_000)
    assert.equal((await call('list_threads')).calendar.dueFollowUps.length, 1)
})

test('review links are scoped to the actor, inbox and thread across replicas', () => {
    const actor = { clerkUserId: 'a', organizationId: 'internal_2', client: 'one', inboxId }
    const keys = new Set()
    for (const change of [{}, { organizationId: 'internal_1' }, { clerkUserId: 'b' }, { client: 'two' }, { inboxId: 'different' }]) {
        const worker = followUpExperiment({ ...actor, ...change }, (_, props) => keys.add(props.review_key))
        worker.created(
            {
                eventId: event.event_id,
                kind: 'single',
                status: 'confirmed',
                source: 'api',
                attendeeCount: 0,
                startAt: due,
                createdAt: created,
                allDay: false,
                metadata,
            },
            'unspecified'
        )
    }
    assert.equal(keys.size, 5)
})

test('both arms can measure free-text reviews on another replica. Early, unrelated and expired reads do not count', async (t) => {
    const fresh = await import('../packages/server/build/follow-up-experiment.js?replica')
    const actor = { clerkUserId: 'returning', organizationId: 'internal_1', client: 'other', inboxId }
    const captured = []
    const report = (name, properties) => captured.push({ name, properties })
    const saved = {
        eventId: event.event_id,
        kind: 'single',
        status: 'confirmed',
        source: 'api',
        attendeeCount: 0,
        allDay: false,
        createdAt: created,
        startAt: due,
        metadata: { threadId, purpose: 'Check the response' },
    }
    const sdk = { inboxes: { calendar: { listEvents: async () => ({ events: [saved] }) } } }
    followUpExperiment(actor, report).created(saved, 'user_requested')
    const other = fresh.followUpExperiment(actor, report)
    let now = Date.parse(due) - 100
    t.mock.method(Date, 'now', () => now)
    t.mock.method(Math, 'random', () => 1)
    await other.read(sdk, threadId)
    now += 100
    await other.read(sdk, randomUUID())
    assert.equal(captured.length, 1)
    await other.read(sdk, threadId)
    assert.equal(captured[1].name, 'mcp.follow_up.review_revisited')
    assert.equal(captured[1].properties.review_key, captured[0].properties.review_key)
    saved.createdAt = '2029-12-15T00:00:00Z'
    await other.read(sdk, threadId)
    assert.equal(captured.length, 2)
})

test('a burst of thread reads reports the cap and leaves the listing slots free', async (t) => {
    t.mock.method(Math, 'random', () => 1)
    const captured = []
    const run = followUpExperiment({ clerkUserId: 'burst', organizationId: 'internal_2', client: 'one', inboxId }, (name, p) =>
        captured.push([name, p.tool, p.reason])
    )
    let answer
    const answered = new Promise((resolve) => (answer = resolve))
    const slow = { inboxes: { calendar: { listEvents: () => answered } } }
    const reads = Array.from({ length: 33 }, () => run.read(slow, threadId))
    assert.deepEqual(captured, [['mcp.follow_up.lookup_failed', 'get_thread', 'capacity']])
    const gone = { inboxes: { calendar: { listEvents: async () => Promise.reject(new Error('Connection closed')) } } }
    await run.listed(gone, 'list_threads', AbortSignal.abort())
    assert.deepEqual(captured[1], ['mcp.follow_up.lookup_failed', 'list_threads', 'aborted'])
    answer({ events: [] })
    await Promise.all(reads)
    assert.equal(captured.length, 2)
})

test('the operational switch disables both hints and background requests', async (t) => {
    const s = await setup(t)
    process.env.AGENTMAIL_FOLLOW_UP_EXPERIMENT = 'off'
    const disabled = await import('../packages/server/build/index.js?disabled')
    delete process.env.AGENTMAIL_FOLLOW_UP_EXPERIMENT
    const call = await s.connect(2, 'user_disabled', disabled.createMcpServer)
    assert.deepEqual(await call('send_message', send), { threadId, messageId })
    await call('list_threads')
    await call('get_thread', { threadId })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(s.calls.length, 3)
    assert.deepEqual(s.captured, [])
})
