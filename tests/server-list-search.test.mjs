import assert from 'node:assert/strict'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

process.env.AGENTMAIL_MCP_NO_LISTEN = '1'
process.env.AGENTMAIL_API_URL = 'https://us.example.test'
process.env.AGENTMAIL_EU_API_URL = 'https://eu.example.test'
const { app, SERVER_INSTRUCTIONS } = await import('../packages/server/build/index.js')

const server = app.listen(0, '127.0.0.1')
await new Promise((resolve) => server.once('listening', resolve))
const endpoint = new URL(`http://127.0.0.1:${server.address().port}/mcp`)
test.after(() => server.close())

const inboxId = 'a@example.com'
const timestamp = '2026-11-01T00:00:00.000Z'
const common = { inbox_id: inboxId, thread_id: 't1', timestamp, updated_at: timestamp, created_at: timestamp, labels: [], size: 10 }
const highlights = { subject: ['invoice'] }
const hits = {
    messages: { ...common, message_id: '<m1@example.com>', from: 'b@example.com', highlights },
    threads: { ...common, last_message_id: '<m1@example.com>', senders: [], recipients: [], message_count: 1, highlights },
}

for (const mode of ['legacy', { pin: '2026-07-28' }]) {
    test(`list and search share a tool on ${mode.pin ?? mode}, including calls from older clients`, async (t) => {
        const calls = []
        const realFetch = globalThis.fetch
        t.mock.method(globalThis, 'fetch', async (input, init) => {
            const url = new URL(input.url ?? input)
            if (url.hostname === '127.0.0.1') return realFetch(input, init)
            assert.equal(url.hostname, 'eu.example.test')
            if (url.pathname === '/v0/auth/me') return Response.json({ permissions: ['message_read', 'inbox_read'] })
            calls.push(url)
            const [, resource, search] = url.pathname.match(/\/(messages|threads|apps|inboxes)(\/search)?$/)
            const items = search && hits[resource] ? [hits[resource]] : []
            return Response.json({ count: items.length, limit: 4, [resource]: items })
        })
        const client = new Client({ name: 'list-search-test', version: '1' }, { versionNegotiation: { mode } })
        t.after(() => client.close())
        await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { 'x-api-key': 'am_eu_test' } } }))
        const { tools } = await client.listTools()
        const oldName = /search_(inboxes|messages|threads|apps)/
        assert.equal(tools.filter((tool) => oldName.test(tool.name)).length, 4)
        assert.doesNotMatch(JSON.stringify(tools.filter((tool) => !oldName.test(tool.name))) + SERVER_INSTRUCTIONS, oldName)
        const call = (name, args) => client.callTool({ name, arguments: args })
        for (const resource of ['inboxes', 'threads', 'messages', 'apps']) {
            const name = 'list_' + resource
            const tool = tools.find((entry) => entry.name === name)
            assert.equal(tool.inputSchema.properties.q.type, 'string')
            assert.ok(!tool.inputSchema.required?.includes('q'))
            const mail = resource in hits
            const args = { limit: 4, ...(mail && { inboxId, before: timestamp }), ...(resource !== 'apps' && { pageToken: 'next' }) }
            const path = mail ? `/v0/inboxes/a%40example.com/${resource}` : `/v0/${resource}`
            const list = await call(name, args)
            assert.equal(list.isError, false, JSON.stringify(list))
            assert.equal(calls.at(-1).pathname, path)
            assert.equal(calls.at(-1).searchParams.has('q'), false)
            const search = await call(name, { ...args, q: 'invoice' })
            assert.equal(search.isError, false, JSON.stringify(search))
            const url = calls.at(-1)
            assert.equal(url.pathname, path + '/search')
            assert.equal(url.searchParams.get('q'), 'invoice')
            assert.equal(url.searchParams.get('limit'), '4')
            if (resource !== 'apps') assert.equal(url.searchParams.get('page_token'), 'next')
            if (mail) {
                assert.equal(url.searchParams.get('before'), timestamp)
                assert.deepEqual(search.structuredContent[resource][0].highlights, highlights)
            }
            const alias = await call('search_' + resource, { ...args, q: 'invoice' })
            assert.deepEqual(alias.structuredContent, search.structuredContent)
            assert.equal(calls.at(-1).href, url.href)
        }
        assert.equal(calls.length, 12)
        const defaults = await call('list_messages', {
            inboxId, q: 'invoice', labels: [], from: [], includeSpam: false, includeBlocked: false,
        })
        assert.deepEqual(defaults.structuredContent.messages[0].highlights, highlights)
        assert.deepEqual([...calls.at(-1).searchParams.keys()].sort(), ['limit', 'q'])
        for (const [name, args] of [
            ['list_messages', { inboxId, labels: ['sent'] }],
            ['list_threads', { inboxId, includeTrash: true }],
            ['list_messages', { inboxId, ascending: false }],
            ['list_apps', { pageToken: 'next' }],
            ['list_apps', { category: 'search' }],
            ['list_apps', { limit: 51 }],
            ['list_inboxes', { limit: 101 }],
            ['list_messages', { inboxId, q: '   ' }],
        ]) {
            const result = await call(name, { q: 'invoice', ...args })
            assert.equal(result.isError, true, JSON.stringify(result))
        }
        assert.equal(calls.length, 13, 'invalid combinations never reach the API')
    })
}
