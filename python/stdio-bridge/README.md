# AgentMail MCP stdio bridge

This package is the Python compatibility transport for the hosted AgentMail MCP
server. It contains no AgentMail tools or API client: tool definitions and calls
come from `https://mcp.agentmail.to/mcp` at runtime.

```bash
AGENTMAIL_API_KEY=... uvx agentmail-mcp
```

It also works after a normal `pip install agentmail-mcp` as `agentmail-mcp`.
Use `--tools list_inboxes,send_message` to expose only selected remote tools.
The legacy `--api-key` option remains accepted, but the environment variable is
preferred because command-line arguments may be visible to other local users.

## Slow tool calls

The bridge allows 35 seconds between HTTP reads so a quiet tool can use the
hosted server's default 30-second request window. Connect, write and pool
timeouts remain five seconds. A separate 40-second response deadline bounds
the wait for each hosted MCP request, including when a stream ends without
a result. Your MCP client may enforce its own shorter deadline.

A timeout does not confirm that the operation stopped. Check the outcome
before repeating an action such as sending mail. The bridge does not
automatically repeat a timed-out tool call.
