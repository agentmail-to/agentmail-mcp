import { AgentMailError, type AgentMailClient } from 'agentmail'
import { z } from 'zod'

// These operations are in the SDK but not yet in agentmail-toolkit. Reuse the
// server's per-call client for regional routing, authorization and cancellation.
export const scope = {
    podId: z.uuid().optional().describe('Restrict the request to this pod. Omit when supplying inboxId.'),
    inboxId: z.email().optional().describe('Restrict the request to this inbox address. Omit both selectors for the connection’s full scope.'),
}

export const pagination = {
    limit: z.int().min(1).max(500).optional().describe('Maximum number of results on this page.'),
    pageToken: z.string().min(1).optional().describe('Pass nextPageToken from the previous page with the same scope and filters.'),
    ascending: z.boolean().optional().describe('Set true for ascending order or false for descending order. Omit for ranked searches.'),
}

export const page = {
    count: z.int().describe('Number of results returned on this page.'),
    limit: z.int().optional().describe('Requested page size when returned by the API.'),
    nextPageToken: z.string().optional().describe('Pass as pageToken for more results, even after a short or empty page.'),
}

export const owner = {
    podId: z.string().optional().describe('Owning pod, when one is assigned.'),
    inboxId: z.string().optional().describe('Owning inbox address, when one is assigned.'),
    createdAt: z.string().describe('UTC timestamp when this record was created.'),
    expiresAt: z.string().optional().describe('UTC timestamp when this resource expires, if applicable.'),
}

export class InputError extends Error {}

// SDK errors can contain entire upstream response bodies, including sensitive
// fields. Replace them before they reach either MCP content or server logs.
function safeError(error: unknown) {
    if (error instanceof InputError) return error
    if (error instanceof z.ZodError) return new Error('Unexpected AgentMail response.')
    if (error instanceof Error && error.name === 'AbortError') return new Error('AgentMail request cancelled.')
    if (!(error instanceof AgentMailError) || !error.statusCode) return new Error('The AgentMail request failed.')
    const status = error.statusCode
    const guidance: Record<number, string> = {
        400: 'Check the arguments and page token.',
        401: 'Reconnect or check the API key.',
        403: 'Check the connection permissions, scope and plan.',
        404: 'No matching resource in this scope.',
        409: 'Check the current resource state before retrying.',
        429: 'The request reached a usage or rate limit.',
    }
    return new Error(`AgentMail returned HTTP ${status}. ${guidance[status] ?? 'The operation failed.'}`)
}

// A lost or malformed response can follow a successful write. Never echo
// arguments or upstream errors, even when suggesting how to verify the result.
function recovery(name: string, result: unknown) {
    switch (name) {
        case 'create_browser': {
            const known = z.object({ browserId: z.uuid() }).safeParse(result)
            const target = known.success ? ' ' + known.data.browserId : ''
            return `Browser${target} may have started. Check list_browsers for starting and active sessions or ask the user to verify.`
        }
        case 'create_credential':
        case 'register_passkey':
            return 'The vault may have created the credential. Check list_credentials or ask the user to verify.'
        case 'proxy_with_credential':
            return 'The destination may have processed the request. Verify the outcome at the destination.'
        case 'sign_with_credential':
            return 'The vault may have signed the message. Confirm with the user before signing again.'
        case 'assert_passkey':
            return 'The vault may have issued an assertion. Verify the sign-in state and request a fresh challenge if needed.'
        default:
            return 'The operation may have completed. Verify the outcome first.'
    }
}

export function scopedTool<T extends z.ZodRawShape>(definition: {
    name: string
    title: string
    description: string
    inputSchema: T
    outputSchema: z.ZodRawShape
    annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean }
    call: (client: AgentMailClient, args: z.infer<z.ZodObject<T>>) => Promise<unknown>
}) {
    const { call, ...config } = definition
    const input = z.object(config.inputSchema)
    const output = z.object(config.outputSchema)
    return {
        ...config,
        async execute(client: AgentMailClient, args: Record<string, unknown>, normalize: (value: unknown) => unknown) {
            if (args.podId !== undefined && args.inboxId !== undefined) throw new InputError('Choose either podId or inboxId.')
            const parsed = input.safeParse(args)
            if (!parsed.success) throw new InputError('Check the tool arguments.')
            let result: unknown
            try {
                result = await call(client, parsed.data)
                // Allowlist before producing both JSON text and structuredContent.
                return output.parse(normalize(result))
            } catch (error) {
                const failure = safeError(error)
                const status = error instanceof AgentMailError ? error.statusCode : undefined
                if (!config.annotations.idempotentHint && !(error instanceof InputError) && (!status || status === 408 || status >= 500)) {
                    throw new Error(`${failure.message} Do not retry automatically. ${recovery(config.name, result)}`)
                }
                throw failure
            }
        },
    }
}

export const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
