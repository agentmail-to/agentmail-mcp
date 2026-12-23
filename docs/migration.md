# Migration

New clients should connect directly to `https://mcp.agentmail.to/mcp`. Existing `agentmail-mcp` npm and PyPI commands continue to work through thin stdio bridges.

The former local npm implementation is preserved by the `legacy-local-v0.2.2` tag and release. Duplicate hosted and marketplace repositories become permanent archived pointers only after production and marketplace cutover gates pass.

Old human-facing pages redirect to the canonical documentation. Old MCP protocol hostnames may temporarily route to the same runtime, but authenticated POST requests must not be redirected blindly across origins.

The historical repositories `agentmail-manufact-mcp` and `agentmail-smithery-mcp` are retained for links and audit history. They are not maintained implementations after cutover.

See `migration-surfaces.yaml` for controlled and third-party status. Immutable commits, forks, mirrors, and caches are recorded rather than erased.

## Agent verification and Labs

Remove these four tools from MCP workflows and any bridge `--tools` filters. Clients that call them directly will get a tool-not-found error.

| Removed tool | REST API replacement |
| --- | --- |
| `agent_attach_human` | `POST /v0/agent/human` |
| `agent_verify` | `POST /v0/agent/verify` |
| `get_labs` | `GET /v0/organizations/labs` |
| `join_labs` | `POST /v0/organizations/labs` |

Organization admins can also manage membership in the [AgentMail console](https://console.agentmail.to/dashboard/labs).

## Agent Drive beta

Remove `upload_file`, `list_files`, `get_file` and `delete_file` from workflows and bridge `--tools` filters. The API retired the beta endpoints. Direct calls to these names now return a tool-not-found error. Email attachments still work through `get_attachment` and the `attachments` field on outgoing mail.

## Calendar events

Use `list_events` wherever you used `get_agenda`. Both names call `GET /v0/inboxes/{inbox_id}/calendar/agenda` with the same inputs and return the same page of events. The agenda expands recurring events into dates, omits canceled dates and sorts by start time. The separate REST endpoint `GET /v0/inboxes/{inbox_id}/calendar/events` lists stored records by last update.

Both names appear in discovery for now, because ChatGPT still uses the old one. If you filter the npm or Python bridge with `--tools`, add `list_events` and keep `get_agenda` while any automation calls it. Restart the bridge and refresh the tool list.

Use `respond_to_event` to RSVP to an invitation the inbox received by email. It replaces `respond_to_invitation`, which also stays in discovery for now, and calls the same `POST /v0/inboxes/{inbox_id}/calendar/events/{event_id}/respond` endpoint. The organizer receives an email by default. Set `sendReply: false` to record the answer locally.

For a filtered bridge, include both names in `--tools` until callers migrate. Restart the bridge and refresh the tool list.
