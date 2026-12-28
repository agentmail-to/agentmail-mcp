"""Exercise the real MCP client and server with in-memory stdio and HTTP."""

import json
from contextlib import asynccontextmanager
from datetime import timedelta

import anyio
import httpx
import pytest
from mcp import ClientSession

from agentmail_mcp import bridge


@pytest.mark.anyio
async def test_incomplete_stream_times_out_without_replaying_or_losing_session(
    monkeypatch,
):
    calls = []
    timeouts = []

    def hosted(request):
        data = json.loads(request.content)
        if "id" not in data:
            return httpx.Response(202)
        if data["method"] == "initialize":
            result = {
                "protocolVersion": data["params"]["protocolVersion"],
                "serverInfo": {"name": "fixture", "version": "1"},
                "capabilities": {"tools": {}},
            }
        elif data["method"] == "tools/list":
            result = {"tools": [{"name": "echo", "inputSchema": {"type": "object"}}]}
        else:
            assert data["method"] == "tools/call"
            calls.append(data["params"]["arguments"])
            timeouts.append(request.extensions["timeout"])
            if len(calls) == 1:
                # An SSE response that ends without a JSON-RPC result or a resume ID.
                return httpx.Response(
                    200,
                    headers={"Content-Type": "text/event-stream"},
                    content=b": end\n\n",
                )
            result = {"content": [{"type": "text", "text": "ok"}]}
        return httpx.Response(
            200, json={"jsonrpc": "2.0", "id": data["id"], "result": result}
        )

    client_send, server_receive = anyio.create_memory_object_stream(10)
    server_send, client_receive = anyio.create_memory_object_stream(10)

    @asynccontextmanager
    async def stdio():
        yield server_receive, server_send

    original = httpx.AsyncClient
    monkeypatch.setattr(bridge.mcp.server.stdio, "stdio_server", stdio)
    monkeypatch.setattr(
        bridge.httpx,
        "AsyncClient",
        lambda **kw: original(transport=httpx.MockTransport(hosted), **kw),
    )
    monkeypatch.setattr(
        bridge, "RESPONSE_TIMEOUT", timedelta(seconds=0.25), raising=False
    )

    async with anyio.create_task_group() as tasks:
        tasks.start_soon(bridge.run, "fixture", None)
        async with ClientSession(client_receive, client_send) as client:
            with anyio.fail_after(3):
                await client.initialize()
                await client.list_tools()
                failed = await client.call_tool("echo", {"id": 1})
                assert failed.isError and "timed out" in failed.content[0].text.lower()
                assert "may have completed" in failed.content[0].text
                assert calls == [{"id": 1}]
                result = await client.call_tool("echo", {"id": 2})
                assert not result.isError and result.content[0].text == "ok"
                assert calls == [{"id": 1}, {"id": 2}]
                assert timeouts[0]["read"] > 30
                assert (
                    timeouts[0]["connect"]
                    == timeouts[0]["write"]
                    == timeouts[0]["pool"]
                    == 5
                )
        tasks.cancel_scope.cancel()


def test_hosted_request_has_room_to_finish():
    assert 30 < bridge.HTTP_TIMEOUT.read < bridge.RESPONSE_TIMEOUT.total_seconds() <= 60
