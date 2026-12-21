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
