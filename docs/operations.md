# Operations

The production endpoint is `https://mcp.agentmail.to/mcp`. Preserve the existing production project, domain, environment, analytics, deployment history, and rollback revisions when changing its source repository.

Before promotion, record real baseline health, latency, authenticated completion, and tool-call success. Verify `/health`, OAuth discovery, a direct authenticated read, a representative write, npm stdio, PyPI stdio, and the runtime contract.

## Clerk OAuth configuration

The hosted server advertises `openid`, `email`, `profile`, and `user:org:read` through protected-resource metadata. MCP SDK clients copy that list into their dynamic client registration and request it at authorization; Clerk rejects the whole authorization with `invalid_scope` if the client was not allowed any one of them. Some clients, including ChatGPT, omit `scope` during registration and are granted Clerk's instance defaults instead. Production must therefore keep all of these settings:

- Dynamic OAuth client registration enabled
- JWT access tokens enabled
- Default scopes for dynamic clients containing `openid`, `email`, `profile`, and `user:org:read` (Clerk Dashboard → OAuth applications → Settings)

Check an instance without changing it:

```bash
CLERK_SECRET_KEY=sk_live_... pnpm check:oauth-config
```

`user:org:read` is what puts the user's consent-screen organization choice into the token as `org_id`; without it, multi-org users fall back to the `select_organization` tool.

The consent screen is the console's own page (`https://console.agentmail.to/oauth-consent`, set in the Clerk Dashboard under Paths → OAuth consent). Beside the organization, it asks which of the member's access profiles the connection uses there and stores the answer on their membership's private metadata, `oauth_client_profiles` keyed by OAuth client ID, before Clerk issues the connection's tokens. Each tool call signs that profile into the console JWT as its `access` claim (`member-access.ts`); without an entry, Admins and Members get Full access (no claim) and Restricted members their first assigned profile. A profile that was removed, or no longer fits, is refused until the user reconnects, never replaced with a wider one. Changing a connection's profile means connecting again, as changing its organization does. Memberships are cached, but never past a token issued after they were read, so a new consent applies at once.

Changing the defaults only fixes future registrations. A client registered before a scope was allowed keeps its original allowed set, so advertising a new scope breaks every existing installation on its next authorization until those clients are backfilled. `user:org:read` was advertised from 2026-05-08 and withdrawn on 2026-06-18 for exactly this reason. It was re-advertised on 2026-09-24, and on 2026-09-26 Clerk backfilled `user:org:read` and `openid` onto every existing dynamic client in production (~330k). The `openid` pass also repaired the oldest clients, registered before `openid` was advertised on 2026-08-03, which had been failing re-authorization since then.

To add another scope, repeat the sequence: add it to the dynamic-client defaults, deploy the metadata change, then have Clerk backfill every dynamic client created before that deploy (Clerk runs it; the Backend API cannot address a dynamic client by its `client_id`). Existing clients that re-authorize between the deploy and the end of the backfill fail, so keep that window short.

Keep human GET navigation separate from MCP protocol traffic. Human pages may redirect to documentation. Authenticated MCP POST requests must stay on the same runtime or be served by a protocol alias, not redirected across origins.

The deployment provider is an implementation detail. Operational alerts and dashboards should identify the AgentMail hosted MCP, repository commit, and production project revision.

Authentication hardening is a separate rollout. This migration preserves the current hosted inputs and observable behavior.

## Protocol versions

The server runs MCP SDK v2 (`@modelcontextprotocol/server` with the
`@modelcontextprotocol/node` adapter). One handler serves both protocol eras
from the same server factory:

- 2026-07-28 clients (`server/discover`, a per-request `_meta` envelope plus
  matching `MCP-Protocol-Version` and `Mcp-Method` headers, no `initialize`) on
  the SDK's modern path. Header/body mismatches are the SDK's `-32020`. ChatGPT,
  Claude Code and Codex negotiate this era (Manufact analytics, 2026-10-11).
- 2025-era clients (`initialize` handshake: Cursor and most other clients)
  through the SDK's stateless legacy fallback, as before.

Authentication is identical for both: `server/discover` without credentials
gets the same `401` OAuth challenge as `initialize`. The auth source the router
resolves reaches the server factory through the SDK's pass-through `AuthInfo`
(`extra["agentmail/authSource"]`).

SDK v2 publishes tool schemas as JSON Schema draft 2020-12 (v1 published
draft-07) and no longer adds `execution: { taskSupport: "forbidden" }` to every
tool. Field names and types are unchanged.

2026-07-28 clients can cache `tools/list` privately for five minutes, except for OAuth tokens
without a pinned organization. Those get a zero TTL so a new selection can take effect on the
next discovery request. Clients without a refresh action may need to reconnect. Permission changes
can take that long to appear after the API reports them. Legacy responses have no cache hints.
Tool calls are never cached.

`tools.listChanged` is `false` in both eras. A server built per request never
sends `notifications/tools/list_changed`, and the cache hint above already covers
a deploy that changes a tool. With the SDK's default `true`, Claude Code opened a
`subscriptions/listen` stream on every 2026-07-28 connection. Each stream sat in
an admission slot until `requestTimeout` cut it at 30 s, and Claude Code then
reconnected: about 550k streams a day. Manufact counted each cut as an
`sse/disconnect` error lasting 30 s, which inflated its error rate and average
latency. SDK clients now open no listen stream; one that listens anyway gets the
acknowledgement and a graceful `complete` at once. To check after a deploy,
query Manufact's `metrics_hourly` for `mcp_method = 'subscriptions/listen'` by
`client_name`. The count should fall toward zero. A rise means some client
reconnects on the graceful close.

The server declares `resources` and `prompts` with nothing in them, both with
`listChanged: false`. `resources/list`, `resources/templates/list` and
`prompts/list` return empty lists; `resources/read` and `prompts/get` return
`-32602`. Codex calls the resource list methods even when
they are not advertised, and before this got `-32601` for each call (up to 63k a
day in December 2026). Clients that do check capabilities may now call these
list methods when they connect. The calls are not billed, and each answer is an
empty list. To check after a deploy, query Manufact's `metrics_hourly` for those
three methods by `client_name`. `-32601` should disappear. Expect a new baseline
of calls, roughly one per connection from Claude Code, Cursor and ChatGPT. If
the volume is a problem, serve them from the protocol fast path.

SDK clients parse results through their own schemas and drop keys they do not
recognize, including unknown server capabilities. Test what the server sends by
reading the HTTP response, not a client's parsed view.

## MCP Events

2026-07-28 clients see an `events` capability in `server/discover` and can call
`events/list`, `events/subscribe` and `events/unsubscribe` (OpenAI's webhook
subset of the MCP Events design sketch; ChatGPT uses it for "when mail arrives,
do X" tasks). Only 2026-07-28 clients are offered the capability, but the
methods answer in both eras: ChatGPT discovers events over 2026-07-28 and then
subscribes from a 2025-11-25 `initialize` session, calling `events/subscribe`
without checking capabilities (Manufact request log, 2026-10-11). Serving them
only on the modern path made every ChatGPT subscription fail with `-32601`.

The server only forwards: each method calls the AgentMail API's `/v0/mcp/*`
route with the caller's own credential (the API key, or for OAuth the console
JWT plus `principal: clerk_user:<id>`, the user the subscription belongs to)
and maps the answer to JSON-RPC. The API owns the catalog,
authorization, callback verification, storage, delivery and revocation. Error
mapping: `422` with `reason` → `-32015` CallbackEndpointError (`data.reason`);
`400`/`404` → `-32602`; `401`/`403` → `-32600` with the API message;
`429`/`5xx`/transport → `-32603` "temporarily unavailable".

## Clerk dependency

Every OAuth tool call needs Clerk's Backend API (membership lookup, and for multi-org users the stored selection); `@clerk/backend` has no request timeout and ignores the request's abort signal. Three bounds keep a slow or rate-limited Clerk from occupying every admission slot:

- `AGENTMAIL_CLERK_TIMEOUT_MS` (default 5000, floor 500): the caller stops waiting and the tool returns a retryable error. The underlying call stays counted until Clerk answers.
- `AGENTMAIL_MAX_CLERK_IN_FLIGHT` (default 64): above it, OAuth tool calls fail instantly with a retry message instead of queueing; API-key calls are unaffected.
- `AGENTMAIL_MEMBERSHIP_CACHE_TTL_MS` (default 300000): a user's organization list is cached per process. Removing someone from an organization takes effect on this server within that TTL, which is far tighter than the 24-hour access token. Empty lists and failures are never cached; the stored `select_organization` choice is never cached.

`/health` reports `requests.clerk` (in flight, timeouts, shed, cache size). Set `CLERK_JWT_KEY` (the instance's JWT public key, Clerk Dashboard → API keys) in the deployment environment so access-token verification never needs the JWKS fetch; the secret key stays required for the Backend API calls above.

An expired or rejected OAuth token gets the same `401` + `WWW-Authenticate` challenge as a missing one, so clients restart discovery instead of retrying a dead token.

OAuth token acceptance and the two discovery documents are implemented in this repository (they came from `@clerk/mcp-tools` until 2026-10; the response shapes are unchanged). `/.well-known/oauth-authorization-server` proxies Clerk's frontend-API metadata with a 5-minute cache, a 5-second fetch timeout, one in-flight refresh, and stale-on-failure, so a slow Clerk cannot stall discovery; only a cold cache surfaces a Clerk failure, as `502`.

## Overload protection

The server sheds load instead of queueing it. Two independent triggers, either of
which returns `503` with `Retry-After` before the request costs a per-request MCP
server or a Clerk verification:

- Event loop lag above `AGENTMAIL_MAX_EVENT_LOOP_LAG_MS` (default 500). This is
  the primary trigger. Under saturation a request waits in the kernel and libuv
  queues long before Express routes it, so an in-flight counter reads low while
  real latency is already seconds — measuring the loop catches the backlog
  wherever it sits.
- In-flight requests at or above `AGENTMAIL_MAX_IN_FLIGHT` (default 256). A
  secondary bound on the live set, since every in-flight request pins a whole
  McpServer, transport, and req/res.

Ordering matters as much as the limits. Clerk authentication and JSON body
parsing are mounted *inside* the MCP pipeline, after the admission gate, not as
globals. As globals every request paid both before it could be shed, which is the
cost shedding exists to avoid and the cost that accumulates during a retry storm.

`AGENTMAIL_REQUEST_TIMEOUT_MS` (default 30000) reclaims any request that would
otherwise hold a slot indefinitely. Before headers go out it returns `504`. Once
they have, it destroys the connection instead — the SDK's 2025-era transport
writes SSE headers before a `tools/call` handler settles, so every hung tool call
is already past the point where a status can be sent, and a timeout that merely
returned there would be a no-op for exactly the requests that need it.

`AGENTMAIL_SHED_RETRY_AFTER_SECONDS` (default 2) sets the `Retry-After` value.

A `504` marks the request as timed out, and the MCP handler refuses to run a
tool for a request that has already been answered or whose client has gone.
Otherwise a slow body upload or Clerk round trip that outlived the timeout
would resume, build a server, and execute the tool (send the email) into a
closed response that the client already saw fail and will retry.
`requests.skipped_after_timeout` in `/health` counts these.

JSON-RPC batch bodies (arrays) are rejected with `400`. Batching was removed
from the MCP spec in 2025-06-18 and no client seen here sends one, but the SDK
transport still dispatches up to 100 messages from one array, which would put
100 tool calls through one admission slot. `requests.batches_rejected` counts
them.

## Graceful shutdown

On `SIGTERM` or `SIGINT` the server stops accepting, closes idle keep-alive
connections, answers `/health` with `503 draining`, sheds new MCP requests with
`503` + `Retry-After` + `Connection: close`, and waits for in-flight requests
for up to `AGENTMAIL_DRAIN_TIMEOUT_MS` (default 8000) before exiting. Without
this every deploy killed in-flight tool calls after their upstream side effect
and reset every open connection at once, which clients answered with a
synchronized reconnect at the replacement process. The platform's own kill
grace period bounds the window from outside; if it is shorter than the drain
timeout the drain is simply cut short, never worse than before.

A slot is held until the handler settles, not until the client disconnects, and
the MCP request's abort signal is injected into the AgentMail SDK through a custom
`fetch`. agentmail-toolkit does not forward the request's abort signal, so without that a
client abort left the upstream HTTP request running to completion while the server
reported zero in flight — letting timed-out clients rebuild unbounded background
work behind a cap that looked healthy. The toolkit downloads attachments outside
the SDK, so `staticToolkit.invoke()` receives the same abort signal for
`get_attachment`.

Shedding is self-healing: it clears as soon as the next sample is under the
limits, and logs only the transitions, never the individual sheds.

Watch `requests` in `/health` — `in_flight`, `event_loop_lag_ms`, and `shed_total`.
Note that `https://mcp.agentmail.to/health` is answered by the Manufact gateway and
never reaches the app, so it stays green during an outage. Probe the app's own
`/health` on the deployment's `.fly.dev` host, or an MCP `ping`, for real signal.

## Accept backlog

`app.listen` is given an explicit backlog (`AGENTMAIL_LISTEN_BACKLOG`, default 2048,
bounded by the kernel's `somaxconn`). Node's default when the argument is omitted is
511, and that 511 was the cap the 2026-08-20 outage overflowed: the Fly proxy opens
one connection per request and drives bursts past the steady rate, a burst filled the
queue in a single event-loop tick before the accept callback ran again, and the kernel
dropped the completed handshakes. Those drops are silent — nothing in Node or the proxy
logs them — and the proxy's retries showed up only as multi-second latency on requests
that had not yet reached Express.

The signal is `tcp.tcp_ext.ListenOverflows` in `/health` (equal to `ListenDrops`); any
increase is dropped connections. The server logs `[accept] backlog overflow` on the
transition and `sockets.accepted_total` / `tcp.port.acceptQueue` show the pressure.
If overflows persist at a raised backlog, the burst rate exceeds what one machine can
accept and the levers are reducing per-request work on the accept path and horizontal
scale.

## CPU steal

`/health` reports `cpu.steal_pct` — the share of the last second the hypervisor
refused to schedule this vCPU, from `/proc/stat`. On a shared-CPU machine the
quota freeze is invisible to the process and its logs; steal is the one number
that separates "our code is slow" from "the host is withholding CPU". Sustained
steal above 50% logs `[cpu] steal pressure` and means the machine size, not the
code, is the constraint.

## Permission-aware discovery

Deploy the API change that adds `permissions` to `GET /v0/auth/me` in both regions before
deploying this server. Each `tools/list` reads the effective grants using the API key or the
same regional console JWT as a tool call. A failed lookup or a response without the permission
list returns an error. Missing memberships or a lost organization require setup or reconnection
and return an actionable JSON-RPC error. A rejected credential gets no API tools.

Only OAuth users with multiple memberships and no `org_id` in the token see `list_organizations`
and `select_organization`. They can switch even after saving a choice. Until they choose, or if
the selected organization has no usable access profile, they see just those two tools.
When switching is unavailable, a missing profile returns guidance to reconnect or contact an admin.

`tool-permissions.ts` maps each API tool to its minimum grant. Add a mapping with each new
tool. The manifest lists the complete catalog. The API checks permissions, resource scope,
feature availability and argument-specific requirements on every invocation, including direct
calls made without discovery. For example, creating a scheduled draft also needs `draft_send`.
Discovery adds no permission lookup to tool calls, pings or initialization. Budget one regional
identity request per authenticated list plus OAuth credential resolution. Monitor discovery
latency, API throttling and Clerk load during rollout. The server does not cache grants across
requests because access profiles and the selected organization can change independently of a token.

### Renaming or removing a tool

Keep the old name in `tools/list` until ChatGPT offers the replacement. ChatGPT gives its model a
stored copy of the catalog that can be months old. Before each call it checks the live `tools/list`
and refuses a missing name with `MCP tool <name> was not returned by tools/list`, so accepting the
old name on a direct call does not help. A changed description or schema does not block a call.

To see the stored copy, open a temporary ChatGPT chat, mention `@AgentMail` and ask for its tool
names without calling any. Text in tool results reaches ChatGPT at once, so it should only name
tools in that copy.

## Protocol fast path

For 2025-era requests the server snapshots the SDK's initialization response and serialized
tool definitions at startup. After resolving the caller's permissions it assembles the list
from those definitions in order. Requests with a 2026-07-28 envelope or header go to the SDK
with the same filter. No caller's permission set is stored in the shared snapshot.

A body the SDK's strict schemas would reject (extra keys, a missing
`clientInfo.version`, an unsupported `mcp-protocol-version` header) falls
through to the SDK and gets its error, never a cached success. Authentication
is unchanged: the fast path sits after the auth router. `/health` reports
`requests.protocol_fast_path`; `AGENTMAIL_PROTOCOL_FAST_PATH=0` disables it,
read per request, so it takes effect without a restart. The SDK v2 full path
costs more than v1 did (initialize ~1.2 ms, tools/list ~2.8 ms, server/discover
~1.2 ms), which the fast path absorbs for 2025-era traffic.

## Ping fast path

MCP `ping` (about two thirds of all traffic) is answered immediately after body
parsing — before Clerk verification and before a per-request MCP server is
built — as a plain `application/json` JSON-RPC response. This cuts the CPU cost
of a ping from ~3.7 ms to ~0.05 ms, which matters on a CPU-quota-limited
machine. Pings are deliberately not rate limited and need no credentials: a
rejected or dropped ping makes clients tear down and re-initialize (three
full-path requests, ~200x the cost of answering), so the answer itself is the
cheapest defense. `requests.pings_fast_path` in `/health` counts them.

## Product analytics

`get_started` reports each call to PostHog as `mcp.get_started.called`, with the Clerk user ID as the distinct ID, so it joins the person the console identifies. Properties: `outcome` (`returned` or `failed`), `inbox_count` (of the up to five listed), `more_inboxes`, `has_user_email`, `clerk_organization_id`, `mcp_user_agent`. No address or message content is sent.

Each AgentMail API tool an OAuth user calls is reported as `mcp.tool.used`, under the same distinct ID, at most once a day (UTC) per user, organization and tool from each instance. Properties: `tool`, `organization_id` and `clerk_organization_id` (the organization the call was routed to, which the token does not always name), `mcp_user_agent`. A call that reaches no organization is not reported, and an event PostHog did not take is sent again on the user's next call of that tool. It answers who comes back after sign-up, and whether to read or to send, which otherwise takes a request-log query. Count distinct users, not events: instances and restarts repeat them. API-key calls, `get_started` and the organization tools are not reported.

The hosted `list_events` tool and its compatibility alias `get_agenda` both use the toolkit operation `get_agenda`. PostHog keeps `tool: get_agenda` for both to preserve the daily usage series. Each routed OAuth call also reports `mcp.get_agenda.completed` after the toolkit returns or fails. This includes repeated checks and each page, even when the daily tool-use event was suppressed. The event uses the same Clerk user ID, routed organization IDs and `mcp_user_agent` as `mcp.tool.used`. It records `is_first_page` and `window_type` (`custom` if either time bound was supplied, otherwise `default`). It omits inbox addresses, event content and IDs, timestamps from the requested window, page tokens and error text.

| `outcome` | What the caller received |
| --- | --- |
| `nonempty` | At least one event on this page |
| `empty` | Zero events on the first page and no next page |
| `empty_page` | Zero events on a continuation page or a page with more results to check |
| `failed` | An error or no usable event list. Only successful responses include `event_count` (events on this page) and `has_more`. |

For the share of successful initial checks returning events, use the query below. It keeps empty pages with a next page in the denominator and shows them separately because the whole window may have events. Filter to `Claude-User` for the Claude cohort. An empty window may still answer an availability question.

```sql
SELECT properties.mcp_user_agent AS client,
       countIf(properties.outcome = 'nonempty') AS with_events,
       countIf(properties.outcome = 'empty') AS empty_windows,
       countIf(properties.outcome = 'empty_page') AS inconclusive,
       countIf(properties.outcome = 'failed') AS failures,
       round(100.0 * countIf(properties.outcome = 'nonempty') /
             nullIf(countIf(properties.outcome IN ('nonempty', 'empty', 'empty_page')), 0), 1) AS pct_with_events
FROM events
WHERE event = 'mcp.get_agenda.completed'
  AND timestamp >= now() - INTERVAL 7 DAY
  AND properties.is_first_page = true
GROUP BY client
ORDER BY with_events DESC
```

### Follow-up creation

Each routed OAuth `create_event` call reports `mcp.create_event.completed` with the same identity fields as `mcp.get_agenda.completed`. Use `outcome = 'created'` (HTTP 201) to count new events. A successful idempotent retry (`replayed`, HTTP 200) returns the existing event. An unexpected success status is `unknown`. Tool errors and unusable results are `failed` and carry only identity and outcome. A failed response does not establish whether the server committed the write.

Two independent signals help distinguish follow-ups from meetings or a batch of guest-free entries.

- `follow_up_origin` is the caller's optional self-report via `followUpOrigin`. Use `agent_initiated` when the agent chose to schedule a follow-up without being asked and `user_requested` for an explicit request. Omission produces `unspecified`, including older clients and ordinary events. The server cannot see the prompt. It strips this field before calling the toolkit.
- `linked_follow_up` requires a future start, zero attendees, no invitations, a nonblank metadata `purpose` and at least one nonblank `thread_id` or `message_id` string. Camel-case links also work. `has_purpose`, `has_thread_id` and `has_message_id` record presence only. A link can be missing or incorrect. Purpose text is never analyzed.

Successful calls also include `attendee_count`, `send_invites`, `recurring`, `all_day` and `lead_time_bucket`. Lead time uses the saved UTC start and creation instants. Buckets are `started`, `under_1h`, `1h_to_1d`, `1d_to_7d`, `7d_or_more` and `unknown`. No calendar text, metadata values, addresses, event IDs, thread IDs, message IDs, idempotency keys, exact schedule times or error details go to PostHog.

For Claude, count both events and organizations so a single bulk import is visible. Keep unclassified linked events separate. Restrict the window to time after deployment.

```sql
SELECT properties.follow_up_origin AS origin,
       count() AS new_events,
       countIf(properties.linked_follow_up = true) AS linked_reviews,
       uniqExactIf(properties.organization_id, properties.linked_follow_up = true) AS linked_orgs
FROM events
WHERE event = 'mcp.create_event.completed'
  AND timestamp >= now() - INTERVAL 7 DAY
  AND properties.outcome = 'created'
  AND properties.mcp_user_agent = 'Claude-User'
  AND properties.organization_id IS NOT NULL
  AND properties.organization_id NOT IN (
      SELECT arrayJoin([toString(properties.organization_id), toString(properties.latest_organization_id),
                        toString(properties.initial_organization_id)])
      FROM persons WHERE properties.email ILIKE '%@agentmail.cc'
  )
GROUP BY origin
```

`mcp.follow_up.thread_revisited` records the first successful first-page `get_thread` before the scheduled start and the first at or after it (`timing` of `before_start` or `at_or_after_start`). It carries the original `follow_up_origin` and normal OAuth identity fields. Matching uses a process-local keyed digest of organization, user, client user-agent, inbox and thread. The digest never leaves the process.

Treat these reads as supporting evidence only. The latest new linked review with a thread ID replaces the previous match for that thread. Each replica matches up to 10,000 entries for 14 days from creation. Restarts, other replicas, later edits or deletions and ordinary thread reads make this unsuitable for measuring completion rates.

### Inbox follow-up experiment

`inbox_follow_ups_v1` is on by default. Set `AGENTMAIL_FOLLOW_UP_EXPERIMENT=off` and restart all replicas to stop both interventions and their extra requests and analytics. The existing instructions, optional output schemas and baseline instrumentation stay in place. No event or email is sent automatically.

The routed internal organization ID determines the arm. Half the hash space receives both interventions. Every user and client in that organization has the same assignment. Eligible calls use US OAuth with full access or a profile granting `message_read`, `calendar_event_read` and `calendar_event_create`. The API still enforces scope and organization policy. The server cannot determine whether the user delegated a given task.

- After a successful `send_message` or `reply_to_message`, treatment results include `calendarGuidance`. The agent decides whether a concrete open commitment warrants one private, thread-linked `create_event`.
- A successful first page of `list_messages` or `list_threads` in treatment can include `calendar.dueFollowUps`. Each entry contains only `eventId`, `threadId` and `dueAt`. The agent checks the conversation before taking action. The inbox may be shared. The private review is visible to other authorized users of that inbox.
- Only confirmed, timed, one-off API events scheduled ahead with no guests, a UUID thread link, `metadata.purpose = "follow_up"` and no agent task qualify for display. Cancellation, deletion, `metadata.completed = true` or a completion timestamp suppresses a review. A resolved email alone cannot update an event. At most three distinct threads due within the last seven days appear per listing. Per replica, check at most once per minute per user, client and inbox, and suppress a thread for a day after showing or observing a due read. Restarts, cache eviction and replica changes can repeat a suggestion.

Calendar lookups use the original caller's scoped client. The agenda omits metadata, so each lookup checks the 25 most recently updated stored events for that inbox. The limit, replication lag, changed links, deletion and failures can all hide reviews. Lookups never retry. Listings wait for this optional lookup, so it times out after 500 ms, with at most eight at once per replica. Failures leave the original mail response intact. With PostHog configured, a successful first-page `get_thread` also starts a background lookup in **both** arms to measure due reads independently of surfacing. It runs after the response, on a client that is not bound to the request's abort signal, with a 2 second timeout and its own cap of 32 per replica. These extra API reads are not agent-initiated agenda checks. Monitor mail latency, API volume, rate limiting and lookup failures.

#### Measurement

PostHog events under `mcp.follow_up.` carry the usual routed OAuth identity fields, `experiment` and `variant` (`control` or `treatment`).

| Suffix | Meaning |
| --- | --- |
| `eligible_send` | Successful send or reply in either arm. Use the first per organization for enrollment. |
| `review_created` | New HTTP 201 linked review with a thread, including `follow_up_origin`. Both arms allow any nonblank purpose for measurement. |
| `surfaced` | One review included in a treatment listing. |
| `review_revisited` | Successful read of the linked thread at or after its current due time and within 14 days of creation. May repeat. |
| `lookup_failed` | An optional lookup failed. Every failure is sent, with the originating `tool`, `duration_ms` and a `reason`: `timeout`, `capacity` (the concurrency cap), `aborted` (the caller disconnected during a listing), `http_error` (with `status`) or `other`. |
| `lookup_completed` | A random 5% of successful lookups, with `tool`, `duration_ms` and `sample_rate`. Divide the count by `sample_rate` before comparing it with failures. |

The opaque `review_key` joins a single event across replicas. It includes the API-generated event UUID, organization, user, client, inbox and thread in a domain-separated digest. No raw event, thread or message IDs, addresses, exact due times or mail or calendar text are sent. The server stops emitting the key 14 days after creation. A different user or OAuth client reading the same inbox will not match. Existing `thread_revisited` events use a separate process-local method and should be excluded.

From launch until `lookup_completed` first appears for `get_thread`, the background lookup was aborted whenever the response was sent, so due reads in that period are missing rather than zero. Bound `eligible_send` in the query below to timestamps after it.

Compare the percentage of enrolled organizations with at least one self-reported agent-initiated creation followed by a matching due read in the first 14 days. Wait until both cohorts have matured. Include organizations with zero reviews. Check arm balance and compare all origins separately to detect changes in self-reporting. A read does not prove the agent resolved anything or that the specific enrollment email prompted the review.

```sql
WITH enrolled AS (
    SELECT properties.organization_id AS org, properties.variant AS arm, min(timestamp) AS enrolled_at
    FROM events
    WHERE event = 'mcp.follow_up.eligible_send' AND properties.experiment = 'inbox_follow_ups_v1'
    GROUP BY org, arm
    HAVING enrolled_at <= now() - INTERVAL 14 DAY
), reviews AS (
    SELECT properties.organization_id AS org, properties.variant AS arm, properties.review_key AS link,
           minIf(timestamp, event = 'mcp.follow_up.review_created') AS created_at,
           minIf(timestamp, event = 'mcp.follow_up.review_revisited') AS revisited_at
    FROM events
    WHERE properties.experiment = 'inbox_follow_ups_v1'
      AND ((event = 'mcp.follow_up.review_created' AND properties.follow_up_origin = 'agent_initiated')
           OR event = 'mcp.follow_up.review_revisited')
    GROUP BY org, arm, link
    HAVING countIf(event = 'mcp.follow_up.review_created') > 0
       AND countIf(event = 'mcp.follow_up.review_revisited') > 0
)
SELECT e.arm, uniqExact(e.org) AS organizations,
       uniqExactIf(e.org, r.created_at >= e.enrolled_at AND r.revisited_at >= r.created_at
                   AND r.revisited_at < e.enrolled_at + INTERVAL 14 DAY) AS revisited,
       round(100.0 * revisited / organizations, 2) AS percent
FROM enrolled e LEFT JOIN reviews r ON e.org = r.org AND e.arm = r.arm
GROUP BY e.arm
```

### PostHog configuration

- `POSTHOG_API_KEY`: the PostHog project token (the public one the console uses). Unset, nothing is sent.
- `POSTHOG_HOST` (default `https://us.i.posthog.com`).

The request is not awaited and has a 3-second timeout: a slow or failing PostHog logs a warning and never delays or fails the tool.
