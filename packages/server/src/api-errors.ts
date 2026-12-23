import { z } from 'zod'

// Project the public AgentMail error envelope. SDK exceptions can include the
// entire response, including arbitrary proxy bodies and validation inputs.
const issue = z.object({
    path: z.array(z.union([z.string(), z.number()])).optional(),
    message: z.string(),
})
const envelope = z.object({
    name: z.string().max(80).regex(/^[A-Za-z]+Error(Response)?$/).optional().catch(undefined),
    code: z.string().regex(/^[a-z][a-z0-9_]{0,79}$/).optional().catch(undefined),
    message: z.string(),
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
}).refine(body => body.code || body.name)

const fallback: Record<number, string> = {
    400: 'Check the arguments and page token.',
    401: 'Reconnect or check the API key.',
    403: 'Check the connection permissions, scope and plan.',
    404: 'No matching resource in this scope.',
    409: 'Check the current resource state before retrying.',
    429: 'Rate limited.',
}

function numericHeader(response: Response, name: string) {
    const value = response.headers.get(name)
    return value && /^\d{1,16}$/.test(value) ? value : undefined
}

export class ToolApiError extends Error {
    constructor(readonly status: number, message: string) {
        super(message)
    }
}

async function apiFailure(response: Response, args: Record<string, unknown>, apiKey: string) {
    const { status } = response
    const body = envelope.safeParse(await response.json().catch(() => undefined)).data
    const message = body?.message || fallback[status] || 'The AgentMail request failed.'
    const code = body?.code ?? body?.name
    const parts = [message, `(HTTP ${status}${code ? ', ' + code : ''})`]
    if (body?.fix) parts.push(body.fix)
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
        limit: body?.limit ?? numericHeader(response, 'x-agentmail-limit'),
        remaining: numericHeader(response, 'x-agentmail-remaining'),
        current_revision: body?.current_revision,
    }
    for (const [key, value] of Object.entries(fields)) {
        if (value !== undefined) parts.push(`${key}: ${value}`)
    }
    if (body?.suggestions?.length) parts.push(`Suggestions: ${body.suggestions.slice(0, 10).join(', ')}`)
    for (const issue of body?.errors?.slice(0, 5) ?? []) {
        parts.push([issue.path?.join('.'), issue.message].filter(Boolean).join(': '))
    }
    if (body?.upgrade_url) parts.push(body.upgrade_url)
    if (body?.docs) parts.push(body.docs)

    // Also remove literal secrets echoed inside otherwise public messages.
    const credential = args.credential as Record<string, unknown> | undefined
    const sensitive = [
        apiKey, credential?.password, credential?.privateKey, credential?.seed, credential?.otpauthUri,
        credential?.value, args.body, args.url, ...Object.values(args.headers ?? {}),
    ]
    // Redact before truncating so the boundary cannot expose part of a secret.
    const text = parts.map(part => {
        for (const value of sensitive) {
            if (typeof value === 'string' && value) part = part.replaceAll(value, '…')
        }
        return part.length > 1024 ? part.slice(0, 1024) + '…' : part
    }).join(' ')
    return new ToolApiError(status, text.length > 2048 ? text.slice(0, 2048) + '…' : text)
}

// One instance per tool invocation. The toolkit catches SDK errors and logs
// their bodies before returning isError. Keep the public explanation here and
// let the SDK see only the status and a generic body on failure.
export class ToolResponse {
    status?: number
    error?: ToolApiError

    constructor(private readonly args: Record<string, unknown> = {}) {}

    async observe(response: Response, apiKey: string) {
        this.status = response.status
        if (response.ok) return response
        this.error = await apiFailure(response, this.args, apiKey)
        return Response.json({ message: 'AgentMail request failed.' }, { status: response.status })
    }
}
