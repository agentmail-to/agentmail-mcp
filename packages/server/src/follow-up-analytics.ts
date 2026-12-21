import { createHmac, randomBytes } from 'node:crypto'
import { z } from 'zod'

// This is a self-report. The server never sees the instructions that prompted the call.
export const followUpOrigin = z.enum(['agent_initiated', 'user_requested']).optional().describe(
    'For your own follow-up, use agent_initiated if you chose to schedule it without being asked, or user_requested if the user asked for it. Omit for other events or if unsure. Analytics only, never stored on the event.'
)

type Origin = NonNullable<z.infer<typeof followUpOrigin>> | 'unspecified'
type Actor = { clerkUserId: string; organizationId: string; userAgent?: string }
const text = (value: unknown) => typeof value === 'string' ? value.trim() || undefined : undefined

const hour = 60 * 60 * 1000
function leadTime(ms: number) {
    if (!Number.isFinite(ms)) return 'unknown'
    if (ms <= 0) return 'started'
    if (ms < hour) return 'under_1h'
    if (ms < 24 * hour) return '1h_to_1d'
    if (ms < 7 * 24 * hour) return '1d_to_7d'
    return '7d_or_more'
}

// Best-effort evidence of a later read on this replica. Keep one pending review per
// actor and thread. Neither the process-local key nor the digest goes to PostHog.
const secret = randomBytes(32)
const pending = new Map<string, { origin: Origin; due: number; expires: number; seenEarly: boolean }>()
const maxPending = 10_000
const retention = 14 * 24 * hour
function threadKey(actor: Actor, inbox: string, thread: string) {
    return createHmac('sha256', secret)
        .update(JSON.stringify([actor.organizationId, actor.clerkUserId, actor.userAgent, inbox, thread]))
        .digest('hex')
}

export function threadRevisit(actor: Actor, args: Record<string, unknown>) {
    if (!pending.size || args.pageToken) return
    const inbox = text(args.inboxId)
    const thread = text(args.threadId)
    if (!inbox || !thread) return
    const key = threadKey(actor, inbox, thread)
    const review = pending.get(key)
    if (!review) return
    const now = Date.now()
    if (now >= review.expires) {
        pending.delete(key)
        return
    }
    // Reading the thread while setting up the review must not hide a later check when due.
    if (now < review.due) {
        if (review.seenEarly) return
        review.seenEarly = true
        return { follow_up_origin: review.origin, timing: 'before_start' }
    }
    pending.delete(key)
    return { follow_up_origin: review.origin, timing: 'at_or_after_start' }
}

const savedEvent = z.object({
    attendeeCount: z.number().int().nonnegative(),
    allDay: z.boolean(),
    kind: z.string(),
    startAt: z.string(),
    createdAt: z.string(),
    metadata: z.unknown().optional(),
})

// Only project allowlisted properties from the validated tool result. In particular,
// purpose is free text and cannot establish why a follow-up was scheduled.
export function createEventProperties(
    actor: Actor,
    args: Record<string, unknown>,
    result: unknown,
    status: number | undefined
) {
    const parsed = savedEvent.safeParse(result)
    if (!parsed.success) return { outcome: 'failed' }
    const event = parsed.data
    // The toolkit exposes the same event shape for a new write and an idempotent retry.
    const outcome = status === 201 ? 'created' : status === 200 ? 'replayed' : 'unknown'
    const origin: Origin = args.followUpOrigin === 'agent_initiated' || args.followUpOrigin === 'user_requested'
        ? args.followUpOrigin
        : 'unspecified'
    const metadata = event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata)
        ? event.metadata as Record<string, unknown>
        : {}
    const thread = text(metadata.thread_id) ?? text(metadata.threadId)
    const message = text(metadata.message_id) ?? text(metadata.messageId)
    const purpose = text(metadata.purpose)
    const due = Date.parse(event.startAt)
    const lead = due - Date.parse(event.createdAt)
    const sendInvites = args.sendInvites === true
    const linked = event.attendeeCount === 0 && !sendInvites && lead > 0 && !!purpose && !!(thread || message)
    const inbox = text(args.inboxId)
    if (outcome === 'created' && linked && thread && inbox) {
        const key = threadKey(actor, inbox, thread)
        pending.delete(key)
        if (pending.size >= maxPending) pending.delete(pending.keys().next().value!)
        pending.set(key, { origin, due, expires: Date.now() + retention, seenEarly: false })
    }
    return {
        outcome,
        follow_up_origin: origin,
        linked_follow_up: linked,
        has_thread_id: !!thread,
        has_message_id: !!message,
        has_purpose: !!purpose,
        attendee_count: event.attendeeCount,
        send_invites: sendInvites,
        lead_time_bucket: leadTime(lead),
        all_day: event.allDay,
        recurring: event.kind === 'series',
    }
}
