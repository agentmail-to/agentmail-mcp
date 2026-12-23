import assert from 'node:assert/strict'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

process.env.AGENTMAIL_MCP_NO_LISTEN = '1'
process.env.AGENTMAIL_API_URL = 'https://us.example.test'
process.env.AGENTMAIL_EU_API_URL = 'https://eu.example.test'
const { app } = await import('../packages/server/build/index.js')

const server = app.listen(0, '127.0.0.1')
await new Promise((resolve) => server.once('listening', resolve))
const endpoint = new URL(`http://127.0.0.1:${server.address().port}/mcp`)
test.after(() => server.close())

const inboxId = 'team@example.com'
const podId = 'ba050688-29aa-4e8d-93f0-11d443970797'
const browserId = 'e18efcb6-70f5-41c1-870d-a18a50050f13'
const created = '2026-12-19T15:00:00.000Z'
const credential = {
    credential_id: 'id1', type: 'password', name: 'Portal', key: 'portal',
    origins: ['https://example.com'], version: 2, created_at: created, updated_at: created,
    password: 'private-value', user: { name: 'private-user' }, value: 'private-value',
}
const browser = {
    browser_id: browserId, status: 'active', created_at: created, expires_at: '2026-12-19T15:15:00.000Z',
    cdp_url: 'wss://example.com/private-cdp', live_url: 'https://example.com/private-live',
    extension_url: 'https://example.com/private-extension',
}

async function setup(t, mode, permissions) {
    const requests = []
    const realFetch = globalThis.fetch
    t.mock.method(globalThis, 'fetch', async (input, init) => {
        const url = new URL(input.url ?? input)
        if (url.hostname === '127.0.0.1') return realFetch(input, init)
        assert.equal(url.hostname, 'eu.example.test')
        const request = new Request(input, init)
        assert.equal(request.headers.get('authorization'), 'Bearer am_eu_test')
        if (url.pathname === '/v0/auth/me') return Response.json({ permissions })
        requests.push({ url, request })
        if (url.pathname.endsWith('/denied')) return Response.json({ message: 'private-error' }, { status: 403 })
        if (url.pathname.endsWith('/credentials/search') || url.pathname.endsWith('/credentials')) {
            return Response.json({ count: 1, credentials: [credential], next_page_token: 'more' })
        }
        if (url.pathname.includes('/credentials/')) return Response.json(credential)
        if (request.method === 'POST') {
            const options = await request.clone().json()
            if (options.duration_minutes === 7) return Response.json({ ...browser, status: null })
            if (options.duration_minutes === 8) throw new Error('private-network-error')
            if (!Object.keys(options).length) return Response.json({ ...browser, status: 'provisioning', stopped_at: null })
        }
        if (request.method === 'PATCH') return Response.json({ ...browser, status: 'stopped' })
        if (request.method === 'GET' && url.pathname.endsWith('/browsers')) {
            return Response.json({ count: 1, browsers: [browser], next_page_token: 'more' })
        }
        return Response.json(browser)
    })
    const client = new Client({ name: 'scoped-tools', version: '1' }, { versionNegotiation: { mode } })
    t.after(() => client.close())
    await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { 'x-api-key': 'am_eu_test' } } }))
    const { tools } = await client.listTools()
    const call = (name, args) => client.callTool({ name, arguments: args })
    const get = tools.find(tool => tool.name === 'get_browser')
    if (get) assert.equal(get.annotations.readOnlyHint, false)
    return { call, names: tools.map(tool => tool.name).sort(), requests }
}

test('each browser permission reveals only its own operations', async t => {
    for (const [permission, expected] of [
        ['browser_read', ['get_browser', 'list_browsers']],
        ['browser_create', ['create_browser']],
        ['browser_update', ['stop_browser']],
    ]) {
        await t.test(permission, async t => {
            const { names } = await setup(t, 'legacy', [permission])
            assert.deepEqual(names, expected)
        })
    }
})

for (const mode of ['legacy', { pin: '2026-07-28' }]) {
    test(`credential metadata, ranked search and no secret output on ${mode.pin ?? mode}`, async t => {
        const { call, names, requests } = await setup(t, mode, ['credential_read'])
        assert.deepEqual(names, ['get_credential', 'list_credentials'])
        for (const [scope, prefix] of [[{}, '/v0'], [{ podId }, '/v0/pods/' + podId], [{ inboxId }, '/v0/inboxes/team%40example.com']]) {
            for (const query of [{ q: '  portal ' }, { origin: 'https://example.com' }]) {
                const result = await call('list_credentials', { ...scope, ...query, limit: 5, pageToken: 'prev' })
                assert.equal(result.isError, false, JSON.stringify(result))
                assert.doesNotMatch(JSON.stringify(result), /private-/)
                assert.equal(result.structuredContent.credentials[0].credentialId, 'id1')
                assert.equal(result.structuredContent.nextPageToken, 'more')
                const { url } = requests.shift()
                assert.equal(url.pathname, prefix + '/credentials' + (query.q ? '/search' : ''))
                assert.deepEqual(Object.fromEntries(url.searchParams), { limit: '5', page_token: 'prev', ...(query.q ? { q: 'portal' } : query) })
            }
            const detail = await call('get_credential', { ...scope, credentialId: 'portal' })
            assert.equal(detail.structuredContent?.version, 2, JSON.stringify(detail))
            assert.doesNotMatch(JSON.stringify(detail), /private-/)
            assert.equal(requests.shift().url.pathname, prefix + '/credentials/portal')
        }
        for (const args of [{ podId, inboxId }, { q: 'ab', limit: 101 }, { q: 'ab', ascending: false }, { q: 'ab', name: 'x' }, { origin: 'https://example.com', site: 'example.com' }, { q: ' ' }]) {
            assert.equal((await call('list_credentials', args)).isError, true)
        }
        assert.equal(requests.length, 0)
        const denied = await call('get_credential', { credentialId: 'denied' })
        assert.equal(denied.isError, true)
        assert.match(denied.content[0].text, /403/)
        assert.doesNotMatch(JSON.stringify(denied), /private-/)
    })

    test(`browser lifecycle and explicit connection links on ${mode.pin ?? mode}`, async t => {
        const { call, names, requests } = await setup(t, mode, ['browser_read', 'browser_create', 'browser_update'])
        assert.deepEqual(names, ['create_browser', 'get_browser', 'list_browsers', 'stop_browser'])
        for (const [scope, prefix] of [[{}, '/v0'], [{ podId }, '/v0/pods/' + podId], [{ inboxId }, '/v0/inboxes/team%40example.com']]) {
            const base = prefix + '/browsers'
            const list = await call('list_browsers', { ...scope, status: ['active', 'starting'], pageToken: 'prev' })
            assert.equal(list.structuredContent?.browsers[0].browserId, browserId, JSON.stringify(list))
            assert.doesNotMatch(JSON.stringify(list), /private-/)
            const { url } = requests.shift()
            assert.equal(url.pathname, base)
            assert.equal(url.searchParams.get('page_token'), 'prev')
            assert.deepEqual(url.searchParams.getAll('status'), ['active', 'starting'])
            for (const connection of [undefined, 'live', 'cdp']) {
                const created = await call('create_browser', { ...scope, durationMinutes: 5, proxy: false, connection })
                const start = requests.shift()
                assert.equal(start.url.pathname, base)
                assert.equal(start.request.method, 'POST')
                assert.deepEqual(await start.request.json(), { duration_minutes: 5, proxy: false })
                const detail = await call('get_browser', { ...scope, browserId, connection })
                assert.equal(requests.shift().url.pathname, base + '/' + browserId)
                for (const result of [created, detail]) {
                    assert.equal(result.structuredContent?.browserId, browserId, JSON.stringify(result))
                    assert.equal(JSON.stringify(result).includes('private-live'), connection === 'live')
                    assert.equal(JSON.stringify(result).includes('private-cdp'), connection === 'cdp')
                    assert.doesNotMatch(JSON.stringify(result), /private-extension/)
                }
            }
            const stopped = await call('stop_browser', { ...scope, browserId })
            assert.equal(stopped.structuredContent.status, 'stopped')
            assert.doesNotMatch(JSON.stringify(stopped), /private-/)
            const stop = requests.shift()
            assert.equal(stop.url.pathname, base + '/' + browserId)
            assert.equal(stop.request.method, 'PATCH')
            assert.deepEqual(await stop.request.json(), { status: 'stopped' })
        }
        const defaults = await call('create_browser', {})
        assert.equal(defaults.isError, false, JSON.stringify(defaults))
        assert.equal(defaults.structuredContent.status, 'provisioning', 'a new upstream status must not cause a second paid create')
        assert.doesNotMatch(JSON.stringify(defaults), /private-/)
        assert.deepEqual(await requests.shift().request.json(), {})
        for (const durationMinutes of [7, 8]) {
            const failed = await call('create_browser', { durationMinutes })
            assert.equal(failed.isError, true)
            assert.match(failed.content[0].text, /may have started.*list_browsers/)
            assert.doesNotMatch(JSON.stringify(failed), /private-/)
            if (durationMinutes === 7) assert.ok(failed.content[0].text.includes(browserId), failed.content[0].text)
            assert.equal(requests.length, 1)
            requests.shift()
        }
        assert.equal((await call('create_browser', { inboxId, podId })).isError, true)
        assert.equal((await call('create_browser', { durationMinutes: 61 })).isError, true)
        assert.equal(requests.length, 0)
    })
}
