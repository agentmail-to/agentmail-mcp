import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import test from 'node:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'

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
    assert.deepEqual(
        s.captured.map((x) => x.event),
        ['mcp.follow_up.lookup_failed', 'mcp.follow_up.lookup_failed']
    )
    s.calendarStatus = 200
    s.stall = false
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
