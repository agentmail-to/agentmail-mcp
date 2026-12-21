import assert from 'node:assert/strict'
import test from 'node:test'
import { createEventProperties, threadRevisit } from '../packages/server/build/follow-up-analytics.js'

const actor = { clerkUserId: 'one', organizationId: 'org', userAgent: 'Claude-User' }
const args = { inboxId: 'agent@example.test', threadId: 'thread' }
const saved = {
    createdAt: '2026-12-01T10:00:00Z',
    startAt: '2026-12-01T11:00:00Z',
    kind: 'single',
    attendeeCount: 0,
    allDay: false,
    metadata: { threadId: 'thread', purpose: 'Review' },
}

test('separates a linked follow-up from the agent’s optional report of who initiated it', () => {
    const create = (fields = {}, input = {}) => createEventProperties(actor, input, { ...saved, ...fields }, 201)
    const linked = create()
    assert.equal(linked.linked_follow_up, true)
    assert.equal(linked.follow_up_origin, 'unspecified')
    assert.equal(linked.lead_time_bucket, '1h_to_1d')
    assert.equal(create({ metadata: { messageId: 'message', purpose: 'Review' } }).linked_follow_up, true)
    assert.equal(create({ metadata: { thread_id: 'thread' } }, { followUpOrigin: 'agent_initiated' }).linked_follow_up, false)
    for (const metadata of [undefined, null, [], 'private', {}, { purpose: '   ', thread_id: 'thread' },
        { purpose: 'Planning', message_id: {}, threadId: '   ' }, { purpose: 'Planning', message_id: 42 }]) {
        assert.equal(create({ metadata }).linked_follow_up, false)
    }
    assert.equal(create({ attendeeCount: 1 }).linked_follow_up, false)
    assert.equal(create({}, { sendInvites: true }).linked_follow_up, false)
    assert.equal(create({ startAt: saved.createdAt }).linked_follow_up, false)
    assert.equal(create({ startAt: 'invalid' }).lead_time_bucket, 'unknown')
    assert.equal(create({ startAt: '2026-12-08T10:00:00Z' }).lead_time_bucket, '7d_or_more')
    assert.equal(create({ metadata: { ...saved.metadata, followUpOrigin: 'agent_initiated' } }).follow_up_origin, 'unspecified')
    assert.deepEqual(create({ attendeeCount: 'private' }), { outcome: 'failed' })
})

test('matches only the same user, organization, client, inbox and thread, once before and once after the start', (t) => {
    let now = Date.parse(saved.createdAt)
    t.mock.method(Date, 'now', () => now)
    createEventProperties(actor, { ...args, followUpOrigin: 'user_requested' }, saved, 201)
    for (const change of [{ clerkUserId: 'two' }, { organizationId: 'other' }, { userAgent: 'other' }]) {
        assert.equal(threadRevisit({ ...actor, ...change }, args), undefined)
    }
    for (const change of [{ inboxId: 'other@example.test' }, { threadId: 'other' }, { pageToken: 'page' }]) {
        assert.equal(threadRevisit(actor, { ...args, ...change }), undefined)
    }
    assert.deepEqual(threadRevisit(actor, args), { timing: 'before_start', follow_up_origin: 'user_requested' })
    assert.equal(threadRevisit(actor, args), undefined)
    now = Date.parse(saved.startAt)
    assert.deepEqual(threadRevisit(actor, args), { timing: 'at_or_after_start', follow_up_origin: 'user_requested' })
    assert.equal(threadRevisit(actor, args), undefined)
    createEventProperties(actor, args, saved, 200)
    assert.equal(threadRevisit(actor, args), undefined)
    createEventProperties(actor, args, saved, 201)
    now += 14 * 24 * 60 * 60 * 1000
    assert.equal(threadRevisit(actor, args), undefined)
})
