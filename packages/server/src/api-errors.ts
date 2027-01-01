import { z } from 'zod'

// Project the public AgentMail error envelope. SDK exceptions can include the
// entire response, including arbitrary proxy bodies and validation inputs.
const issue = z.object({
    path: z.array(z.union([z.string(), z.number()])).optional(),
    message: z.string(),
})
const envelope = z.object({
    name: z.string().max(80).regex(/^[A-Za-z]+Error(Response)?$/).optional().catch(undefined),
    code: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,79}$/).optional().catch(undefined),
    message: z.string().optional().catch(undefined),
    detail: z.string().optional().catch(undefined),
    error: z.string().optional().catch(undefined),
    fix: z.string().optional().catch(undefined),
    docs: z.string().startsWith('https://docs.agentmail.to/').optional().catch(undefined),
    upgrade_url: z.string().startsWith('https://console.agentmail.to/').optional().catch(undefined),
    exceeded: z.array(z.string()).optional().catch(undefined),
    failure: z.string().optional().catch(undefined),
    reason: z.string().optional().catch(undefined),
    suspended_reason: z.string().optional().catch(undefined),
    resource: z.string().optional().catch(undefined),
    scope: z.string().optional().catch(undefined),
    window: z.string().optional().catch(undefined),
    limit: z.number().optional().catch(undefined),
    current_revision: z.number().optional().catch(undefined),
    suggestions: z.array(z.string()).optional().catch(undefined),
    errors: z.array(issue).optional().catch(undefined),
})

const fallback: Record<number, string> = {
    400: 'Check the arguments and page token.',
    401: 'Reconnect or check the API key.',
    403: 'Check the connection permissions, scope and plan.',
    404: 'No matching resource in this scope.',
    409: 'Check the current resource state before retrying.',
    413: 'The request payload is too large.',
    429: 'Rate limited.',
}

function numericHeader(response: Response, name: string) {
    const value = response.headers.get(name)
    return value && /^\d{1,16}$/.test(value) ? value : undefined
}

export class ToolApiError extends Error {
    // apiName: the envelope's error name, such as BrowserBusyError, for a tool that retries only one kind of refusal.
    constructor(readonly status: number, message: string, readonly apiName?: string) {
        super(message)
    }
}

function sensitiveValues(args: Record<string, unknown>, apiKey: string) {
    const values = new Set<string>()
    function add(value: unknown) {
        if (typeof value !== 'string' || !value) return
        // Replacing every occurrence of a one-letter password or API
        // version destroys ordinary words. Only match short values quoted.
        const quoted = JSON.stringify(value)
        if (value.length < 4) values.add(quoted)
        else {
            values.add(value)
            values.add(quoted.slice(1, -1))
        }
    }
    add(apiKey)
    const credential = args.credential as Record<string, unknown> | undefined
    if (credential) {
        for (const key of ['password', 'privateKey', 'value', 'seed', 'otpauthUri']) add(credential[key])
        const uri = credential.otpauthUri
        const seed = typeof uri === 'string' && URL.canParse(uri) ? new URL(uri).searchParams.get('secret') : credential.seed
        if (typeof seed === 'string') {
            add(seed)
            const normalized = seed.replace(/[\s=-]/g, '')
            add(normalized.toUpperCase())
            add(normalized.toLowerCase())
        }
    }
    add(args.url)
    add(args.body)
    for (const [key, value] of Object.entries(args.headers ?? {})) {
        if (!/^(accept|content-type)$/i.test(key)) add(value)
    }
    return [...values].sort((a, b) => b.length - a.length)
}

async function apiFailure(response: Response, args: Record<string, unknown>, apiKey: string, requireEnvelope: boolean) {
    const { status } = response
    const parsed = envelope.safeParse(await response.json().catch(() => undefined)).data
    // Older endpoints sometimes return just a message. Browser and credential
    // operations require a recognizable API error before we expose free text.
    const body = parsed?.code || parsed?.name || (!requireEnvelope && status < 500) ? parsed : undefined
    const sensitive = sensitiveValues(args, apiKey)
    // Redact free text before truncation. Status, retry delays and numeric
    // quota fields come from typed fields and must retain their exact values.
    function display(text: string) {
        for (const value of sensitive) text = text.replaceAll(value, '…')
        return text.length > 768 ? text.slice(0, 768) + '…' : text
    }
    const message = body?.message || body?.detail || body?.error || (body?.errors?.length ? 'Request validation failed.' : fallback[status])
    const code = body?.code ?? body?.name
    const parts = [message ? display(message) : 'The AgentMail request failed.', `(HTTP ${status}${code ? ', ' + code : ''})`]
    if (body?.fix) parts.push(display(body.fix))
    else if (status === 429) parts.push('Please wait before retrying.')
    const retry = numericHeader(response, 'retry-after')
    if (retry) parts.push(`Retry-After: ${retry} seconds.`)
    const fields = {
        resource: body?.resource,
        scope: body?.scope,
        window: body?.window,
        exceeded: body?.exceeded?.join(', '),
        reason: body?.reason,
        failure: body?.failure,
        suspended_reason: body?.suspended_reason,
    }
    for (const [key, value] of Object.entries(fields)) {
        if (value) parts.push(`${key}: ${display(value)}`)
    }
    const counts = {
        limit: body?.limit ?? numericHeader(response, 'x-agentmail-limit'),
        remaining: numericHeader(response, 'x-agentmail-remaining'),
        current_revision: body?.current_revision,
    }
    for (const [key, value] of Object.entries(counts)) {
        if (value !== undefined) parts.push(`${key}: ${value}`)
    }
    if (body?.suggestions?.length) parts.push(`Suggestions: ${display(body.suggestions.slice(0, 10).join(', '))}`)
    for (const issue of body?.errors?.slice(0, 5) ?? []) {
        parts.push(display([issue.path?.join('.'), issue.message].filter(Boolean).join(': ')))
    }
    if (body?.upgrade_url) parts.push(display(body.upgrade_url))
    if (body?.docs) parts.push(display(body.docs))
    const text = parts.join(' ')
    return new ToolApiError(status, text.length > 2048 ? text.slice(0, 2048) + '…' : text, body?.name)
}

// One instance per tool invocation. The toolkit catches SDK errors and logs
// their bodies before returning isError. Keep the public explanation here and
// let the SDK see only the status and a generic body on failure.
export class ToolResponse {
    status?: number
    error?: ToolApiError

    constructor(private readonly args: Record<string, unknown> = {}, private readonly requireEnvelope = false) {}

    async request(send: () => Promise<Response>, apiKey: string) {
        // A tool can recover from one error and issue another request. Clear
        // both fields before sending in case that request fails in transport.
        this.status = undefined
        this.error = undefined
        const response = await send()
        this.status = response.status
        if (response.ok) return response
        this.error = await apiFailure(response, this.args, apiKey, this.requireEnvelope)
        return Response.json({ message: 'AgentMail request failed.' }, { status: response.status })
    }
}
