/**
 * Access profiles (agentmail-api plans/CONSOLE_MEMBER_ACCESS.md). Everything a member can use in an organization is an
 * access profile: a scope inside the organization and the permissions it grants (API key permission keys). The one a
 * connection uses is signed into each request's console JWT as its `access` claim, and the API enforces it like a
 * restricted API key.
 *
 * - **Full access**: built in for Admins and Members; no claim at all.
 * - **Assigned profiles**: what admins give a Restricted member (Clerk role holding `org:access:restricted`), directly
 *   (`assigned_profiles` on their membership) or through a directory group (`group_profiles` on the organization).
 * - **Custom profiles**: narrowings of Full access or of an assigned profile (`custom_profiles` on the membership), whose
 *   claim is computed from both every time, so it can never be wider than the profile it sits inside.
 *
 * Which profile a connection uses is chosen on the console's OAuth consent page, which stores it on the membership by
 * OAuth client ID (`oauth_client_profiles`) before Clerk issues the connection's tokens.
 *
 * The console (agentmail-web apps/console/app/lib/member-access.ts) writes all of these; this is the same reading, kept
 * in step with it. Pure apart from the group member lookup, so tests can import it.
 */

/** A stored access profile: a scope inside the organization and the permissions it grants. */
interface AccessProfile {
    name: string
    // {} is the whole organization; never a pod and an inbox at once.
    scope: { pod_id: string } | { inbox_id: string } | Record<string, never>
    // Only granted keys; a missing key is denied. 'all': every permission within the scope (and, for a custom profile,
    // every one its parent grants).
    permissions: Record<string, boolean> | 'all'
}

interface GroupProfile extends AccessProfile {
    directory_id: string
    group_id: string
}

interface CustomProfile extends AccessProfile {
    parent: string
}

/** The API's `access` claim: a scope, and only the permissions granted (null: all of them). */
export type ConsoleAccessClaim = { pod_id?: string; inbox_id?: string; permissions: Record<string, true> | null }

/** A profile a member can use. */
export interface MemberProfile {
    id: string
    name: string
    kind: 'full' | 'assigned' | 'group' | 'custom'
    // The claim it signs; undefined for Full access.
    claim: ConsoleAccessClaim | undefined
    // A custom profile whose parent is gone, or no longer fits it, can't be used.
    available: boolean
}

export const FULL_ACCESS_ID = 'full'

const PROFILE_STORES = {
    assigned: { key: 'assigned_profiles', prefix: 'asg_' },
    group: { key: 'group_profiles', prefix: 'grp_' },
    custom: { key: 'custom_profiles', prefix: 'cus_' },
} as const

type StoredProfileKind = keyof typeof PROFILE_STORES

/** Membership private metadata key: the profile each OAuth client was allowed with, by client ID. */
export const OAUTH_CLIENT_PROFILES_KEY = 'oauth_client_profiles'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NAME_MAX_LENGTH = 100
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function profileKind(id: string): 'full' | StoredProfileKind | undefined {
    if (id === FULL_ACCESS_ID) return 'full'
    return (Object.keys(PROFILE_STORES) as StoredProfileKind[]).find((kind) => id.startsWith(PROFILE_STORES[kind].prefix))
}

function parseAccessProfile(value: unknown): AccessProfile | undefined {
    if (!isRecord(value) || typeof value.name !== 'string' || !isRecord(value.scope)) return undefined
    const name = value.name.trim()
    if (name === '' || name.length > NAME_MAX_LENGTH) return undefined
    const { pod_id, inbox_id, ...rest } = value.scope
    if (Object.keys(rest).length > 0 || (pod_id !== undefined && inbox_id !== undefined)) return undefined
    const scope: AccessProfile['scope'] | undefined =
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
    return { name, scope, permissions: permissions as Record<string, boolean> | 'all' }
}

function parseGroupProfile(value: unknown): GroupProfile | undefined {
    if (!isRecord(value)) return undefined
    const { directory_id, group_id } = value
    if (typeof directory_id !== 'string' || directory_id === '' || typeof group_id !== 'string' || group_id === '') return undefined
    const profile = parseAccessProfile(value)
    return profile && { ...profile, directory_id, group_id }
}

function parseCustomProfile(value: unknown): CustomProfile | undefined {
    if (!isRecord(value) || typeof value.parent !== 'string') return undefined
    const parentKind = profileKind(value.parent)
    if (parentKind !== 'full' && parentKind !== 'assigned' && parentKind !== 'group') return undefined
    const profile = parseAccessProfile(value)
    return profile && { ...profile, parent: value.parent }
}

// The profiles of one kind in a Clerk object's private metadata. A profile that doesn't parse, or whose ID doesn't carry
// its kind's prefix, is left out: never read as wider access.
function storedProfiles<T>(metadata: unknown, kind: StoredProfileKind, parse: (value: unknown) => T | undefined): Array<T & { id: string }> {
    const stored = isRecord(metadata) ? metadata[PROFILE_STORES[kind].key] : undefined
    if (!isRecord(stored)) return []
    return Object.entries(stored).flatMap(([id, value]) => {
        const profile = id.startsWith(PROFILE_STORES[kind].prefix) ? parse(value) : undefined
        return profile ? [{ ...profile, id }] : []
    })
}

/** The claim a stored profile carries on its own: its scope and only the permissions it grants. */
export function accessClaim(profile: AccessProfile): ConsoleAccessClaim {
    return {
        ...profile.scope,
        permissions:
            profile.permissions === 'all'
                ? null
                : (Object.fromEntries(Object.entries(profile.permissions).filter(([, granted]) => granted)) as Record<string, true>),
    }
}

/**
 * A custom profile's claim: the narrower of its scope and its parent's (undefined: Full access), and the permissions both
 * grant. Null when the two don't fit: another pod, another inbox, or a pod under an inbox. A pod narrowed to an inbox
 * names both, and the API checks the inbox is in the pod.
 */
export function narrowedClaim(parent: ConsoleAccessClaim | undefined, profile: AccessProfile): ConsoleAccessClaim | null {
    const own = accessClaim(profile)
    // Full access excludes opt-in grants. A member-created profile can only inherit
    // Agent Armor release from an explicit grant on an admin-assigned parent.
    if (parent?.permissions == null && own.permissions) delete own.permissions.agent_armor_release
    const permissions =
        parent?.permissions == null
            ? own.permissions
            : own.permissions === null
              ? parent.permissions
              : (Object.fromEntries(
                    Object.keys(own.permissions)
                        .filter((key) => parent.permissions?.[key])
                        .map((key) => [key, true])
                ) as Record<string, true>)
    if (!parent || (parent.pod_id === undefined && parent.inbox_id === undefined)) return { ...profile.scope, permissions }
    if (parent.inbox_id !== undefined) {
        const { pod_id, inbox_id } = profile.scope as { pod_id?: string; inbox_id?: string }
        if (pod_id !== undefined || (inbox_id !== undefined && inbox_id !== parent.inbox_id)) return null
        return { ...(parent.pod_id ? { pod_id: parent.pod_id } : {}), inbox_id: parent.inbox_id, permissions }
    }
    const { pod_id, inbox_id } = profile.scope as { pod_id?: string; inbox_id?: string }
    if (pod_id !== undefined && pod_id !== parent.pod_id) return null
    return inbox_id !== undefined ? { pod_id: parent.pod_id, inbox_id, permissions } : { pod_id: parent.pod_id, permissions }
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

const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name)

/**
 * Every profile a member has in an organization, in the console's order: Full access (Admins and Members) or their
 * assigned profiles, then the profiles of the directory groups they're in, then custom ones, each in name order.
 */
export async function memberProfiles(
    membership: { privateMetadata?: unknown; organization: { privateMetadata?: unknown } },
    clerkUserId: string,
    restricted: boolean,
    groupMembers: GroupMemberLookup
): Promise<MemberProfile[]> {
    const base =
        (kind: 'assigned' | 'group') =>
        (profile: AccessProfile & { id: string }): MemberProfile => ({
            id: profile.id,
            name: profile.name,
            kind,
            claim: accessClaim(profile),
            available: true,
        })
    let bases: MemberProfile[] = [{ id: FULL_ACCESS_ID, name: 'Full access', kind: 'full', claim: undefined, available: true }]
    if (restricted) {
        const groups = storedProfiles(membership.organization.privateMetadata, 'group', parseGroupProfile)
        const distinct = new Map(groups.map((group) => [`${group.directory_id}/${group.group_id}`, group]))
        const memberOf = new Set(
            (
                await Promise.all(
                    [...distinct].map(async ([key, group]) => ((await groupMembers(group.directory_id, group.group_id)).has(clerkUserId) ? [key] : []))
                )
            ).flat()
        )
        bases = [
            ...storedProfiles(membership.privateMetadata, 'assigned', parseAccessProfile).sort(byName).map(base('assigned')),
            ...groups
                .filter((group) => memberOf.has(`${group.directory_id}/${group.group_id}`))
                .sort(byName)
                .map(base('group')),
        ]
    }
    const customs = storedProfiles(membership.privateMetadata, 'custom', parseCustomProfile)
        .sort(byName)
        .map((profile): MemberProfile => {
            const parent = bases.find((candidate) => candidate.id === profile.parent)
            const claim = parent ? narrowedClaim(parent.claim, profile) : null
            return { id: profile.id, name: profile.name, kind: 'custom', claim: claim ?? undefined, available: claim !== null }
        })
    return [...bases, ...customs]
}

/** The profile ID an OAuth client was allowed with, from a membership's private metadata. */
export function oauthClientProfileId(membershipPrivateMetadata: unknown, clientId: string | undefined): string | undefined {
    if (!clientId) return undefined
    const stored = isRecord(membershipPrivateMetadata) ? membershipPrivateMetadata[OAUTH_CLIENT_PROFILES_KEY] : undefined
    const id = isRecord(stored) ? stored[clientId] : undefined
    return typeof id === 'string' ? id : undefined
}

/**
 * The profile a connection uses: the one it was allowed with on the consent page, else the member's default, Full access
 * or their first assigned profile. Undefined means the one it was allowed with can no longer be used, or a Restricted
 * member has none: never a wider one in its place.
 */
export function connectionProfile(profiles: readonly MemberProfile[], allowedId: string | undefined): MemberProfile | undefined {
    return allowedId !== undefined
        ? profiles.find((profile) => profile.available && profile.id === allowedId)
        : profiles.find((profile) => profile.available && profile.kind !== 'custom')
}
