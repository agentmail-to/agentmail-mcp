/**
 * Member access (agentmail-api plans/CONSOLE_MEMBER_ACCESS.md). A member whose Clerk role holds `org:access:restricted`
 * reaches only the access an admin gave them: their own entries, in their membership's private metadata, and the
 * entries of any directory group they are in, in the organization's private metadata. Each request uses one entry,
 * signed into the console JWT as its `access` claim, and the API enforces it like a restricted API key.
 *
 * The console (agentmail-web apps/console/app/lib/member-access.ts) reads and writes these entries; this is the same
 * reading, kept in step with it. Pure apart from the group member lookup, so tests can import it.
 */

/** One access: a scope inside the organization and the permissions it grants (API key permission keys). */
export interface AccessEntry {
    id: string
    name: string
    // {} is the whole organization; never a pod and an inbox at once.
    scope: { pod_id: string } | { inbox_id: string } | Record<string, never>
    // Only granted keys; a missing key is denied. 'all': every permission within the scope.
    permissions: Record<string, boolean> | 'all'
}

interface AccessRule extends AccessEntry {
    directory_id: string
    group_id: string
}

/** The API's `access` claim for an entry: its scope, and only the permissions it grants. */
export type ConsoleAccessClaim = { pod_id?: string; inbox_id?: string; permissions: Record<string, true> | null }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function parseEntry(id: string, value: unknown): AccessEntry | undefined {
    if (!isRecord(value) || typeof value.name !== 'string' || value.name.trim() === '' || !isRecord(value.scope)) return undefined
    const { pod_id, inbox_id, ...rest } = value.scope
    if (Object.keys(rest).length > 0 || (pod_id !== undefined && inbox_id !== undefined)) return undefined
    const scope: AccessEntry['scope'] | undefined =
        pod_id !== undefined
            ? typeof pod_id === 'string' && UUID.test(pod_id)
                ? { pod_id }
                : undefined
            : inbox_id !== undefined
              ? typeof inbox_id === 'string' && inbox_id !== ''
                  ? { inbox_id }
                  : undefined
              : {}
    if (scope === undefined) return undefined
    const { permissions } = value
    if (permissions !== 'all' && !(isRecord(permissions) && Object.values(permissions).every((granted) => typeof granted === 'boolean'))) return undefined
    return { id, name: value.name.trim(), scope, permissions: permissions as Record<string, boolean> | 'all' }
}

/** A member's own entries, from their membership's private metadata (`access`). An entry that doesn't parse is left out. */
export function memberEntries(membershipPrivateMetadata: unknown): AccessEntry[] {
    const stored = isRecord(membershipPrivateMetadata) ? membershipPrivateMetadata.access : undefined
    if (!isRecord(stored)) return []
    return Object.entries(stored).flatMap(([id, value]) => parseEntry(id, value) ?? [])
}

/** An organization's directory group rules, from its private metadata (`access_rules`). */
export function organizationRules(organizationPrivateMetadata: unknown): AccessRule[] {
    const stored = isRecord(organizationPrivateMetadata) ? organizationPrivateMetadata.access_rules : undefined
    if (!isRecord(stored)) return []
    return Object.entries(stored).flatMap(([id, value]) => {
        if (!isRecord(value) || typeof value.directory_id !== 'string' || !value.directory_id) return []
        if (typeof value.group_id !== 'string' || !value.group_id) return []
        const entry = parseEntry(id, value)
        return entry ? [{ ...entry, directory_id: value.directory_id, group_id: value.group_id }] : []
    })
}

export function accessClaim(entry: AccessEntry): ConsoleAccessClaim {
    return {
        ...entry.scope,
        permissions:
            entry.permissions === 'all'
                ? null
                : (Object.fromEntries(Object.entries(entry.permissions).filter(([, granted]) => granted)) as Record<string, true>),
    }
}

/** How an entry's scope reads to the member. */
export function scopeLabel(scope: AccessEntry['scope']): string {
    const { pod_id, inbox_id } = scope as { pod_id?: string; inbox_id?: string }
    return inbox_id ? `Inbox ${inbox_id}` : pod_id ? `Pod ${pod_id}` : 'Entire organization'
}

/** How an entry's permissions read to the member. */
export function permissionsLabel(permissions: AccessEntry['permissions']): string {
    if (permissions === 'all') return 'All permissions'
    const granted = Object.entries(permissions)
        .filter(([, on]) => on)
        .map(([key]) => key)
    return granted.length > 0 ? granted.join(', ') : 'No permissions'
}

// A group's members are read from Clerk's Backend API (its SDK has no directory endpoints), at most once a minute per
// group per instance, as the console does: an identity provider's change applies within the minute.
const GROUP_TTL_MS = 60_000
const GROUP_CACHE_MAX_ENTRIES = 10_000
const groupCache = new Map<string, { userIds: ReadonlySet<string>; expiresAt: number }>()

export type GroupMemberLookup = (directoryId: string, groupId: string) => Promise<ReadonlySet<string>>

/** The Clerk users in a directory group. None once the identity provider deleted it. */
export const clerkGroupMembers =
    (fetchJson: (path: string) => Promise<{ status: number; body: unknown }>): GroupMemberLookup =>
    async (directoryId, groupId) => {
        const key = `${directoryId}/${groupId}`
        const cached = groupCache.get(key)
        if (cached && cached.expiresAt > Date.now()) return cached.userIds

        const userIds = new Set<string>()
        let cursor: string | null | undefined
        do {
            const path =
                `/v1/directories/${encodeURIComponent(directoryId)}/groups/${encodeURIComponent(groupId)}/members?limit=500` +
                (cursor ? `&starting_after=${encodeURIComponent(cursor)}` : '')
            const { status, body } = await fetchJson(path)
            if (status === 404) break
            if (status !== 200 || !isRecord(body) || !Array.isArray(body.data)) throw new Error(`Clerk directory group members failed: ${status}`)
            for (const member of body.data) if (isRecord(member) && typeof member.user_id === 'string') userIds.add(member.user_id)
            cursor = body.data.length > 0 && isRecord(body.cursor) && typeof body.cursor.starting_after === 'string' ? body.cursor.starting_after : undefined
        } while (cursor)

        if (groupCache.size >= GROUP_CACHE_MAX_ENTRIES) groupCache.clear()
        groupCache.set(key, { userIds, expiresAt: Date.now() + GROUP_TTL_MS })
        return userIds
    }

/** A restricted member's entries: their own, then each rule whose directory group they are in. */
export async function restrictedMemberEntries(
    membership: { privateMetadata?: unknown; organization: { privateMetadata?: unknown } },
    clerkUserId: string,
    groupMembers: GroupMemberLookup
): Promise<AccessEntry[]> {
    const own = memberEntries(membership.privateMetadata)
    const rules = organizationRules(membership.organization.privateMetadata)
    if (rules.length === 0) return own
    const groups = [...new Map(rules.map((rule) => [`${rule.directory_id}/${rule.group_id}`, rule])).values()]
    const memberOf = new Set(
        (
            await Promise.all(
                groups.map(async (rule) =>
                    (await groupMembers(rule.directory_id, rule.group_id)).has(clerkUserId) ? [`${rule.directory_id}/${rule.group_id}`] : []
                )
            )
        ).flat()
    )
    return [
        ...own,
        ...rules
            .filter((rule) => memberOf.has(`${rule.directory_id}/${rule.group_id}`))
            .map(({ id, name, scope, permissions }) => ({ id, name, scope, permissions })),
    ]
}

/** The entry a request uses: the one the member chose (its id), else their first. None without entries. */
export function chooseEntry(entries: readonly AccessEntry[], chosenId: string | undefined): AccessEntry | undefined {
    return entries.find((entry) => entry.id === chosenId) ?? entries[0]
}
