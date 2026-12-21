import { toolPermissions } from '../packages/server/build/tool-permissions.js'

// Exercise both HTTP protocol eras without sending test credentials to a live API.
process.env.AGENTMAIL_API_URL = 'https://us.example.test'
process.env.AGENTMAIL_EU_API_URL = 'https://eu.example.test'
const realFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
    const url = new URL(input.url ?? input)
    if (url.hostname === '127.0.0.1') return realFetch(input, init)
    if (url.pathname !== '/v0/auth/me' || url.search !== '?include_permissions=true') return Response.json({}, { status: 403 })
    const bearer = new Headers(init.headers).get('authorization')
    if (bearer === 'Bearer am_dummy') return Response.json({ permissions: [...new Set(Object.values(toolPermissions))] })
    if (bearer === 'Bearer am_read' && url.hostname === 'us.example.test') return Response.json({ permissions: ['message_read'] })
    if (bearer === 'Bearer am_eu_send' && url.hostname === 'eu.example.test') return Response.json({ permissions: ['message_send'] })
    if (bearer === 'Bearer am_empty') return Response.json({ permissions: [] })
    if (bearer === 'Bearer am_old') return Response.json({ scope_type: 'organization' })
    if (bearer === 'Bearer am_failure') return Response.json({}, { status: 503 })
    return Response.json({}, { status: 401 })
}
