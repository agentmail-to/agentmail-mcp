import assert from 'node:assert/strict'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

// execute_browser (agentmail-api plans/specs/browser-execute-cdp.md, "The MCP tool"): the call on each scope, the one
// retry it makes, the cap on what the model reads, and screenshots as images.
process.env.AGENTMAIL_MCP_NO_LISTEN = '1'
process.env.AGENTMAIL_API_URL = 'https://us.example.test'
process.env.AGENTMAIL_EU_API_URL = 'https://eu.example.test'
const { app } = await import('../packages/server/build/index.js')
const { readImage, BUSY_RETRY_MS, MAX_IMAGES, MAX_TEXT } = await import('../packages/server/build/execute-browser.js')

const server = app.listen(0, '127.0.0.1')
await new Promise((resolve) => server.once('listening', resolve))
const endpoint = new URL(`http://127.0.0.1:${server.address().port}/mcp`)
test.after(() => server.close())

const inboxId = 'team@example.com'
const podId = 'ba050688-29aa-4e8d-93f0-11d443970797'
const browserId = 'e18efcb6-70f5-41c1-870d-a18a50050f13'
const reply = (fields = {}) => Response.json({ logs: [], reset: false, duration_ms: 310, ...fields })
const busy = () =>
    Response.json(
        { name: 'BrowserBusyError', code: 'rate_limit_exceeded', message: 'Another call is running on this browser' },
        { status: 429, headers: { 'Retry-After': '2' } }
    )

async function setup(t, respond, permissions = ['browser_read', 'browser_create']) {
    const requests = []
    const realFetch = globalThis.fetch
    t.mock.method(globalThis, 'fetch', async (input, init) => {
        const url = new URL(input.url ?? input)
        if (url.hostname === '127.0.0.1') return realFetch(input, init)
        const request = new Request(input, init)
        if (url.pathname === '/v0/auth/me') return Response.json({ permissions })
        requests.push({ url, request, body: await request.clone().json() })
        return respond(url, requests.length)
    })
    const client = new Client({ name: 'execute-browser', version: '1' }, { versionNegotiation: { mode: 'legacy' } })
    t.after(() => client.close())
    await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { 'x-api-key': 'am_eu_test' } } }))
    const { tools } = await client.listTools()
    return { call: (args) => client.callTool({ name: 'execute_browser', arguments: args }), tools, requests }
}

// A PNG of the given size: its signature and IHDR, which is all the tool reads, padded past the 1,000-character floor.
const png = (width, height) => {
    const bytes = Buffer.alloc(1200)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes)
    bytes.writeUInt32BE(13, 8)
    bytes.write('IHDR', 12, 'latin1')
    bytes.writeUInt32BE(width, 16)
    bytes.writeUInt32BE(height, 20)
    return bytes.toString('base64')
}

test('runs code on each scope, with its options, and returns the reply', async (t) => {
    const { call, tools, requests } = await setup(t, () => reply({ result: { title: 'Example Domain' }, reset: true }))
    const tool = tools.find((tool) => tool.name === 'execute_browser')
    assert.equal(tool.annotations.readOnlyHint, false)
    assert.equal(tool.annotations.idempotentHint, false)
    assert.ok(tool.description.includes('about:blank#agentmail-controller'))
    assert.ok(tool.description.includes('Target.activateTarget'))
    for (const [scope, prefix] of [[{}, '/v0'], [{ podId }, '/v0/pods/' + podId], [{ inboxId }, '/v0/inboxes/team%40example.com']]) {
        const result = await call({ ...scope, browserId, code: 'return document.title', timeoutMs: 2500, reset: true })
        assert.equal(result.isError, false, JSON.stringify(result))
        assert.deepEqual(result.structuredContent, { result: { title: 'Example Domain' }, logs: [], reset: true, durationMs: 310 })
        const { url, request, body } = requests.shift()
        assert.equal(request.method, 'POST')
        assert.equal(url.pathname, `${prefix}/browsers/${browserId}/execute`)
        assert.deepEqual(body, { code: 'return document.title', timeout_ms: 2500, reset: true })
    }
})

test('is hidden from a key without both browser_read and browser_create', async (t) => {
    for (const permissions of [['browser_read'], ['browser_create']]) {
        const { tools } = await setup(t, () => reply(), permissions)
        assert.equal(tools.some((tool) => tool.name === 'execute_browser'), false, permissions.join())
    }
})

test('answers 200 with the code’s own error, not as a tool failure', async (t) => {
    const { call } = await setup(t, () =>
        reply({ error: { name: 'CallTimeoutError', message: 'The code ran past its 10000 ms' }, logs: [{ level: 'log', text: 'hi' }] })
    )
    const result = await call({ browserId, code: 'await new Promise(() => {})' })
    assert.equal(result.isError, false)
    assert.equal(result.structuredContent.error.name, 'CallTimeoutError')
    assert.deepEqual(result.structuredContent.logs, [{ level: 'log', text: 'hi' }])
})

test('retries a busy browser after 2 s, and returns the call that then runs', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { call, requests } = await setup(t, (_, n) => (n === 1 ? busy() : reply({ result: 1 })))
    const pending = call({ browserId, code: 'return 1' })
    while (requests.length < 1) await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    t.mock.timers.tick(2000)
    const result = await pending
    assert.equal(result.isError, false, JSON.stringify(result))
    assert.equal(result.structuredContent.result, 1)
    assert.equal(requests.length, 2)
})

test('stops retrying the busy browser past its budget', async (t) => {
    const { call, requests } = await setup(t, () => busy())
    const realNow = Date.now
    let offset = 0
    t.mock.method(Date, 'now', () => realNow() + offset)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const pending = call({ browserId, code: 'return 1' })
    for (let waited = 0; waited < BUSY_RETRY_MS; waited += 2000) {
        while (requests.length < waited / 2000 + 1) await new Promise((resolve) => setImmediate(resolve))
        await new Promise((resolve) => setImmediate(resolve))
        offset += 2000
        t.mock.timers.tick(2000)
    }
    const result = await pending
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /Another call is running on this browser \(HTTP 429/)
    // At 0, 2 and 4 s, with the last 429 read at 6 s: one more would start past the 6 s budget.
    assert.equal(requests.length, 3)
})

test('never retries a failure that may follow a run, and says the code may have run', async (t) => {
    for (const [status, body] of [
        [502, { name: 'BadGatewayError', code: 'bad_gateway', message: "The browser's controller tab couldn't be set up" }],
        [503, { name: 'ServiceUnavailableError', code: 'service_unavailable', message: 'Browsers is temporarily unavailable' }],
        [429, { name: 'RateLimitError', code: 'rate_limit_exceeded', message: 'Too many requests' }],
    ]) {
        const { call, requests } = await setup(t, () => Response.json(body, { status }))
        const result = await call({ browserId, code: 'return 1' })
        assert.equal(result.isError, true)
        assert.equal(requests.length, 1, `HTTP ${status} was retried`)
        if (status >= 500) assert.match(result.content[0].text, /Do not retry automatically\. The code may have run/)
    }
})

test('adds no caution when the API says nothing ran', async (t) => {
    const body = { name: 'BadGatewayError', code: 'bad_gateway', message: "The browser's controller tab couldn't be set up, so nothing ran" }
    const { call, requests } = await setup(t, () => Response.json(body, { status: 502 }))
    const result = await call({ browserId, code: 'return 1' })
    assert.equal(result.isError, true)
    assert.equal(requests.length, 1)
    assert.match(result.content[0].text, /so nothing ran \(HTTP 502/)
    assert.doesNotMatch(result.content[0].text, /may have run/)
})

test('sends no image from a log line or error message', async (t) => {
    // The API cuts both at 1,000 characters, which can leave an image's header.
    const cut = png(1280, 720).slice(0, 1000)
    const { call } = await setup(t, () => reply({ logs: [{ level: 'log', text: cut }], error: { name: 'Error', message: cut } }))
    const result = await call({ browserId, code: 'console.log(shot.data)' })
    assert.equal(result.content.length, 1)
    assert.equal(result.structuredContent.logs[0].text, cut)
    assert.equal(result.structuredContent.error.message, cut)
})

test('returns a screenshot as an image, and its place in the JSON says so', async (t) => {
    const data = png(800, 600)
    const { call } = await setup(t, () => reply({ result: { shot: data, note: 'x'.repeat(1200) } }))
    const result = await call({ browserId, code: 'return shot' })
    assert.equal(result.isError, false)
    assert.deepEqual(result.content[1], { type: 'image', data, mimeType: 'image/png' })
    assert.equal(result.structuredContent.result.shot, '[image 1: image/png 800×600, sent as an image]')
    // A long string that isn't an image is left as it is.
    assert.equal(result.structuredContent.result.note, 'x'.repeat(1200))
    assert.ok(!result.content[0].text.includes(data))
})

test('sends no image over 2,000 px a side, and says to retake it smaller', async (t) => {
    const { call } = await setup(t, () => reply({ result: png(2001, 600) }))
    const result = await call({ browserId, code: 'return shot' })
    assert.equal(result.content.length, 1)
    assert.match(result.structuredContent.result, /^\[image\/png 2001×600, not sent: over 2000 px a side/)
})

test('drops result and logs past 40,000 characters, saying the code ran', async (t) => {
    const { call } = await setup(t, () => reply({ result: 'y'.repeat(MAX_TEXT), logs: [{ level: 'log', text: 'z' }] }))
    const result = await call({ browserId, code: 'return big' })
    assert.equal(result.isError, false)
    assert.equal(result.structuredContent.result, undefined)
    assert.deepEqual(result.structuredContent.logs, [])
    assert.equal(result.structuredContent.error.name, 'ResultTooLargeError')
    assert.match(result.structuredContent.error.message, /^Result and logs were dropped.*The code ran to the end and what it did stands/)
    assert.ok(result.content[0].text.length < 1000)
})

test('drops the logs first when they alone are past the cap, keeping the result', async (t) => {
    const logs = Array.from({ length: 100 }, () => ({ level: 'log', text: 'l'.repeat(1000) }))
    const { call } = await setup(t, () => reply({ result: { ok: true }, logs }))
    const result = await call({ browserId, code: 'return ok' })
    assert.deepEqual(result.structuredContent.result, { ok: true })
    assert.equal(result.structuredContent.error, undefined)
    assert.deepEqual(result.structuredContent.logs, [{ level: 'warn', text: 'Logs were dropped: the reply was over 40,000 characters.' }])
})

// The code didn't run to the end, so it must never be told it did.
test('keeps an error the code threw when the reply is past the cap', async (t) => {
    const logs = Array.from({ length: 100 }, () => ({ level: 'log', text: 'l'.repeat(1000) }))
    const { call } = await setup(t, () => reply({ error: { name: 'TypeError', message: 'x is undefined', stack: 'at 4' }, logs }))
    const result = await call({ browserId, code: 'x.y' })
    assert.deepEqual(result.structuredContent.error, { name: 'TypeError', message: 'x is undefined', stack: 'at 4' })
    assert.equal(result.structuredContent.logs.length, 1)
    assert.doesNotMatch(JSON.stringify(result), /ResultTooLargeError|ran to the end/)
})

// A bare null reads as no result, as the SDK reads an optional field; nulls inside it are the code's data.
test('cuts an error too large to fit the cap', async (t) => {
    const error = { name: 'Error', message: 'm'.repeat(60_000), stack: 's'.repeat(20_000) }
    const { call } = await setup(t, () => reply({ error }))
    const result = await call({ browserId, code: 'throw big' })
    assert.ok(result.content[0].text.length <= MAX_TEXT, String(result.content[0].text.length))
    assert.match(result.structuredContent.error.message, /^m+… \(Result and logs were dropped/)
    assert.match(result.structuredContent.error.stack, /^s+…$/)
})

test('cuts an error of escaped characters to fit the cap', async (t) => {
    const { call } = await setup(t, () => reply({ error: { name: 'Error', message: '\u0001'.repeat(60_000), stack: '"'.repeat(20_000) } }))
    const result = await call({ browserId, code: 'throw big' })
    assert.ok(result.content[0].text.length <= MAX_TEXT, String(result.content[0].text.length))
    assert.match(result.structuredContent.error.message, /Result and logs were dropped/)
})

test('leaves an image with no size as text', async (t) => {
    const data = png(0, 600)
    const { call } = await setup(t, () => reply({ result: data }))
    const result = await call({ browserId, code: 'return x' })
    assert.equal(result.content.length, 1)
    assert.equal(result.structuredContent.result, data)
})

test('returns a data URL image as an image', async (t) => {
    const data = png(800, 600)
    const { call } = await setup(t, () => reply({ result: `data:image/png;base64,${data}` }))
    const result = await call({ browserId, code: 'return canvas.toDataURL()' })
    assert.deepEqual(result.content[1], { type: 'image', data, mimeType: 'image/png' })
    assert.equal(result.structuredContent.result, '[image 1: image/png 800×600, sent as an image]')
})

test('keeps the nulls inside what the code returned', async (t) => {
    const { call } = await setup(t, () => reply({ result: { a: null, b: [1, null], c: { d: null } } }))
    assert.deepEqual((await call({ browserId, code: 'return x' })).structuredContent.result, { a: null, b: [1, null], c: { d: null } })
})

test('sends at most 20 images from one reply, and says so for the rest', async (t) => {
    const { call } = await setup(t, () => reply({ result: Array.from({ length: MAX_IMAGES + 3 }, () => png(10, 10)) }))
    const result = await call({ browserId, code: 'return frames' })
    assert.equal(result.content.filter((part) => part.type === 'image').length, MAX_IMAGES)
    assert.match(result.structuredContent.result.at(-1), /not sent: a reply sends at most 20 images/)
})

test('refuses bad arguments before calling the API', async (t) => {
    const { call, requests } = await setup(t, () => reply())
    for (const args of [{ browserId }, { browserId, code: '' }, { browserId, code: 'x', timeoutMs: 999 }, { browserId, code: 'x', timeoutMs: 10_001 }, { browserId, code: 'x', podId, inboxId }]) {
        assert.equal((await call(args)).isError, true, JSON.stringify(args))
    }
    assert.equal(requests.length, 0)
})

test('reads the size of each image format from its header', () => {
    assert.deepEqual(readImage(Buffer.from(png(640, 480), 'base64')), { mimeType: 'image/png', width: 640, height: 480 })
    // A JPEG with an APP0 segment before its baseline start of frame.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03])
    assert.deepEqual(readImage(jpeg), { mimeType: 'image/jpeg', width: 640, height: 480 })
    const webp = Buffer.alloc(30)
    webp.write('RIFF', 0, 'latin1')
    webp.write('WEBP', 8, 'latin1')
    webp.write('VP8X', 12, 'latin1')
    webp.writeUIntLE(1919, 24, 3)
    webp.writeUIntLE(1079, 27, 3)
    assert.deepEqual(readImage(webp), { mimeType: 'image/webp', width: 1920, height: 1080 })
    assert.equal(readImage(Buffer.from('not an image at all, just some text')), undefined)
})
