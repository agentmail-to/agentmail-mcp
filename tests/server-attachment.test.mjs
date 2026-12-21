import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'

process.env.AGENTMAIL_MCP_NO_LISTEN = '1'
process.env.AGENTMAIL_API_URL = 'https://api.example.test'
const { app } = await import('../packages/server/build/index.js')

// The toolkit downloads the bytes itself, outside the SDK's fetch. Preserve
// coverage of the abort signal passed separately through staticToolkit.invoke().
test('disconnecting during get_attachment cancels the download', { timeout: 5000 }, async (t) => {
    const server = app.listen(0, '127.0.0.1')
    t.after(() => server.close())
    await once(server, 'listening')
    const download = 'https://cdn.example.test/attachment'
    const started = Promise.withResolvers()
    const realFetch = globalThis.fetch
    t.mock.method(globalThis, 'fetch', async (input, init) => {
        const url = new URL(input.url ?? input)
        if (url.href === download) {
            started.resolve(init.signal)
            await once(init.signal, 'abort')
            throw init.signal.reason
        }
        assert.equal(url.hostname, 'api.example.test')
        return Response.json({
            attachment_id: 'a1',
            size: 5,
            download_url: download,
            expires_at: '2030-01-01T00:00:00Z',
        })
    })

    const controller = new AbortController()
    t.after(() => controller.abort())
    const response = realFetch(`http://127.0.0.1:${server.address().port}/mcp`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-api-key': 'am_dummy' },
        body: JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'tools/call',
            params: { name: 'get_attachment', arguments: { inboxId: 'agent@example.com', threadId: 't1', attachmentId: 'a1' } },
        }),
    }).then((res) => res.text())
    const signal = await started.promise
    assert.equal(signal.aborted, false)
    const cancelled = once(signal, 'abort')
    controller.abort()
    await assert.rejects(response, { name: 'AbortError' })
    await cancelled
})
