import assert from 'node:assert/strict'
import test from 'node:test'
import { ToolResponse } from '../packages/server/build/api-errors.js'

test('a handled API failure cannot mask a later success or transport failure in the same tool', async () => {
    const api = new ToolResponse()
    const missing = () => api.request(async () => Response.json({ name: 'NotFoundError', message: 'Inbox not found' }, { status: 404 }), 'dummy')
    await missing()
    assert.equal(api.error.status, 404)
    const success = Response.json({ count: 0 })
    assert.equal(await api.request(async () => success, 'dummy'), success)
    assert.equal(api.status, 200)
    assert.equal(api.error, undefined)
    await missing()
    await assert.rejects(api.request(async () => { throw new Error('disconnected') }, 'dummy'), /disconnected/)
    assert.equal(api.status, undefined)
    assert.equal(api.error, undefined)
})

test('legacy client errors retain a bare message, but sensitive tools require an API envelope', async () => {
    const send = async () => Response.json({ message: 'Inbox is taken' }, { status: 403 })
    const api = new ToolResponse()
    await api.request(send, 'dummy')
    assert.match(api.error.message, /Inbox is taken \(HTTP 403\)/)
    const sensitive = new ToolResponse({}, true)
    await sensitive.request(send, 'dummy')
    assert.doesNotMatch(sensitive.error.message, /Inbox is taken/)
})

test('a validation detail cannot echo a decoded or normalized TOTP seed or JSON-escaped credential', async () => {
    const api = new ToolResponse({ credential: { otpauthUri: 'otpauth://totp/example?secret=example%20seed' } }, true)
    await api.request(async () => Response.json({
        code: 'validation_error', message: 'Invalid seed example seed', fix: 'Replace EXAMPLESEED',
    }, { status: 400 }), 'dummy')
    assert.match(api.error.message, /Invalid seed/)
    assert.doesNotMatch(api.error.message, /example/i)

    const password = 'example"password'
    const other = new ToolResponse({ credential: { password } }, true)
    await other.request(async () => Response.json({
        code: 'validation_error', message: 'Invalid password ' + JSON.stringify(password),
    }, { status: 400 }), 'dummy')
    assert.doesNotMatch(other.error.message, /example/)
})

test('proxy request values do not corrupt HTTP status or content type guidance', async () => {
    const api = new ToolResponse({ body: '0', headers: { 'Content-Type': 'application/json', 'X-Token': 'private-header' } }, true)
    await api.request(async () => Response.json({
        code: 'Invalid-Content', message: 'Use application/json', fix: 'Remove private-header',
    }, { status: 400 }), 'dummy')
    assert.match(api.error.message, /Use application\/json \(HTTP 400, Invalid-Content\)/)
    assert.doesNotMatch(api.error.message, /private-header/)
})
