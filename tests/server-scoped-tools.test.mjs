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

async function setup(t, mode, permissions, respond) {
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
        if (respond) return respond(url, request.clone())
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
    for (const tool of tools.filter(tool => ['get_browser', 'create_browser'].includes(tool.name))) {
        assert.equal('connection' in tool.inputSchema.properties, false)
    }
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

    test(`browser lifecycle and default connection links on ${mode.pin ?? mode}`, async t => {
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
            const created = await call('create_browser', { ...scope, durationMinutes: 5, proxy: false })
            const start = requests.shift()
            assert.equal(start.url.pathname, base)
            assert.equal(start.request.method, 'POST')
            assert.deepEqual(await start.request.json(), { duration_minutes: 5, proxy: false })
            const detail = await call('get_browser', { ...scope, browserId })
            assert.equal(requests.shift().url.pathname, base + '/' + browserId)
            for (const result of [created, detail]) {
                assert.equal(result.structuredContent?.browserId, browserId, JSON.stringify(result))
                assert.equal(result.structuredContent.liveUrl, browser.live_url)
                assert.equal(result.structuredContent.cdpUrl, browser.cdp_url)
                assert.equal(result.structuredContent.extensionUrl, browser.extension_url)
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
        assert.equal(defaults.structuredContent.liveUrl, browser.live_url)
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

test('a browser without connection URLs returns metadata without invented links', async t => {
    const { call } = await setup(t, 'legacy', ['browser_read'], () => Response.json({
        browser_id: browserId, status: 'expired', created_at: created, expires_at: created,
    }))
    const result = await call('get_browser', { browserId })
    assert.deepEqual(result.structuredContent, { browserId, status: 'expired', createdAt: created, expiresAt: created })
})

const origin = 'https://example.com'
const passkey = {
    id: 'site-id', rawId: 'site-id', type: 'public-key', authenticatorAttachment: 'platform',
    clientExtensionResults: {}, response: { clientDataJSON: 'client-data', authenticatorData: 'auth-data' },
}
const scopes = [[{}, '/v0'], [{ podId }, '/v0/pods/' + podId], [{ inboxId }, '/v0/inboxes/team%40example.com']]

async function vaultResponse(url, request) {
    assert.equal(request.method, 'POST')
    const body = await request.json()
    if (url.pathname.endsWith('/register')) return Response.json({
        credential: { ...credential, type: 'passkey' },
        registration: { ...passkey, clientExtensionResults: { credProps: { rk: true } }, response: {
            ...passkey.response, attestationObject: 'attestation', publicKey: 'verification',
            publicKeyAlgorithm: -7, transports: ['internal'],
        } },
    })
    if (url.pathname.endsWith('/assert')) return Response.json({
        credential_id: 'id1', assertion: { ...passkey, response: { ...passkey.response, signature: 'proof' } },
    })
    if (url.pathname.endsWith('/sign')) return Response.json({
        type: 'signing_key', algorithm: 'ED25519', signature: 'c2ln', version: 2, private_key: 'private-value',
    })
    if (url.pathname.endsWith('/proxy')) return Response.json({
        status: 201, headers: { 'set-cookie': 'private-session' }, body: 'created', body_encoding: 'utf8',
    })
    if (body.name === 'denied') return Response.json({ message: 'private-upstream' }, { status: 403 })
    return Response.json({
        ...credential, ...body,
        ...(body.type === 'signing_key' && { public_key: {
            algorithm: 'ED25519', jwk: { kty: 'OKP', crv: 'Ed25519', x: 'verification', d: 'private-material' },
        } }),
    })
}

for (const mode of ['legacy', { pin: '2026-07-28' }]) {
    test(`creation and passkey registration are scoped and return no imported values on ${mode.pin ?? mode}`, async t => {
        const { call, names, requests } = await setup(t, mode, ['credential_create'], vaultResponse)
        assert.deepEqual(names, ['create_credential', 'register_passkey'])
        for (const [scope, prefix] of scopes) {
            for (const input of [
                { type: 'password', user: { name: 'private-login' }, origins: [origin] },
                { type: 'secret', value: 'private-value', expiresAt: created },
                { type: 'totp', origins: [origin], otpauthUri: 'private-setup' },
                { type: 'signing_key', algorithm: 'ED25519' },
                { type: 'api_key', origins: [origin], value: 'private-key', auth: { in: 'header', name: 'Authorization', prefix: 'Bearer ' } },
            ]) {
                const result = await call('create_credential', { ...scope, key: 'portal', credential: input })
                assert.equal(result.structuredContent?.type, input.type, JSON.stringify(result))
                assert.doesNotMatch(JSON.stringify(result), /private-/)
                if (input.type === 'signing_key') assert.equal(result.structuredContent.publicKey.jwk.x, 'verification')
                const { url, request } = requests.shift()
                assert.equal(url.pathname, prefix + '/credentials')
                const expected = { ...input, key: 'portal' }
                if (input.otpauthUri) {
                    expected.otpauth_uri = input.otpauthUri
                    delete expected.otpauthUri
                }
                if (input.expiresAt) {
                    expected.expires_at = input.expiresAt
                    delete expected.expiresAt
                }
                assert.deepEqual(await request.json(), expected)
            }
            const options = { challenge: 'YWJj', user: { id: 'YWJj', displayName: 'Example' }, rp: { id: 'example.com' }, extensions: { credProps: true } }
            const registered = await call('register_passkey', { ...scope, origin, options })
            assert.equal(registered.structuredContent?.registration.response.clientDataJSON, 'client-data', JSON.stringify(registered))
            assert.deepEqual(registered.structuredContent.registration.clientExtensionResults, { credProps: { rk: true } })
            assert.doesNotMatch(JSON.stringify(registered), /private-/)
            const { url, request } = requests.shift()
            assert.equal(url.pathname, prefix + '/credentials/register')
            assert.deepEqual(await request.json(), { origin, options })
        }
        const denied = await call('create_credential', { name: 'denied', credential: { type: 'secret', value: 'private-value' } })
        assert.equal(denied.isError, true)
        assert.match(denied.content[0].text, /403/)
        assert.doesNotMatch(JSON.stringify(denied), /private-|may have created/)
        assert.equal(requests.length, 1)
        for (const input of [
            { type: 'secret' },
            { type: 'totp', origins: [origin], seed: 'private-seed', otpauthUri: 'private-uri' },
            { type: 'password', origins: [origin], user: { name: 'account' }, value: 'private-typo' },
        ]) {
            const invalid = await call('create_credential', { credential: input })
            assert.equal(invalid.isError, true)
            assert.doesNotMatch(JSON.stringify(invalid), /private-|may have created/)
        }
        assert.equal(requests.length, 1)
    })

    test(`ambiguous credential outcomes warn against retries on ${mode.pin ?? mode}`, async t => {
        const replies = [
            () => Response.json({ message: 'private-error' }, { status: 503 }),
            () => { throw new Error('private-network-error') },
            () => Response.json({ message: 'private-error' }, { status: 408 }),
            () => Response.json({ signature: 'private-incomplete' }),
            () => Response.json({ message: 'private-error' }, { status: 502 }),
        ]
        const { call, requests } = await setup(t, mode, ['credential_create', 'credential_use'], () => replies.shift()())
        const challenge = 'YWJj'
        for (const [name, args, guidance] of [
            ['create_credential', { credential: { type: 'secret', value: 'private-value' } }, /list_credentials/],
            ['register_passkey', { origin, options: { challenge, rp: {}, user: { id: 'YWJj' } } }, /list_credentials/],
            ['proxy_with_credential', { credentialId: 'portal', url: origin, method: 'POST' }, /destination may have processed/],
            ['sign_with_credential', { credentialId: 'portal', data: 'YWJj' }, /may have signed/],
            ['assert_passkey', { origin, options: { challenge } }, /fresh challenge/],
        ]) {
            const failed = await call(name, args)
            assert.equal(failed.isError, true, name)
            assert.match(failed.content[0].text, /Do not retry automatically/)
            assert.match(failed.content[0].text, guidance)
            assert.doesNotMatch(JSON.stringify(failed), /private-/)
            assert.equal(requests.length, 1, name)
            requests.shift()
        }
    })

    test(`use allows signing, proxying and passkey assertions without retrieval on ${mode.pin ?? mode}`, async t => {
        const { call, names, requests } = await setup(t, mode, ['credential_use'], vaultResponse)
        assert.deepEqual(names, ['assert_passkey', 'proxy_with_credential', 'sign_with_credential'])
        for (const [scope, prefix] of scopes) {
            const args = { ...scope, credentialId: 'portal' }
            const signed = await call('sign_with_credential', { ...args, data: 'YWJj' })
            assert.equal(signed.structuredContent?.signature, 'c2ln', JSON.stringify(signed))
            assert.doesNotMatch(JSON.stringify(signed), /private-/)
            const sign = requests.shift()
            assert.equal(sign.url.pathname, prefix + '/credentials/portal/sign')
            assert.deepEqual(await sign.request.json(), { data: 'YWJj' })
            const payload = { url: origin + '/items', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }
            const proxied = await call('proxy_with_credential', { ...args, ...payload })
            assert.deepEqual(proxied.structuredContent, { status: 201, body: 'created', bodyEncoding: 'utf8' })
            assert.doesNotMatch(JSON.stringify(proxied), /private-/)
            const proxy = requests.shift()
            assert.equal(proxy.url.pathname, prefix + '/credentials/portal/proxy')
            assert.deepEqual(await proxy.request.json(), payload)
            const options = { challenge: 'YWJj', rpId: 'example.com', allowCredentials: [{ id: 'site-id', type: 'public-key' }] }
            const signedIn = await call('assert_passkey', { ...args, origin, options })
            assert.equal(signedIn.structuredContent?.assertion.response.clientDataJSON, 'client-data', JSON.stringify(signedIn))
            assert.deepEqual(signedIn.structuredContent.assertion.clientExtensionResults, {})
            const assertion = requests.shift()
            assert.equal(assertion.url.pathname, prefix + '/credentials/assert')
            assert.deepEqual(await assertion.request.json(), { credential_id: 'portal', origin, options })
        }
        for (const args of [{ url: origin, body: 'bad' }, { url: 'http://example.com' }, { url: origin, credentialId: '..' }]) {
            assert.equal((await call('proxy_with_credential', { credentialId: 'portal', ...args })).isError, true)
        }
        assert.equal(requests.length, 0)
    })
}
