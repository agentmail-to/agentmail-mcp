import type { AgentMailClient } from 'agentmail'
import type { ToolResponse } from './api-errors.js'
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
    return new Error('The AgentMail request failed.')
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
            return 'The vault may have created the credential. Check list_credentials or ask the user to verify.'
        case 'execute_browser':
            return 'The code may have run. Check the page before running code that clicks, types or submits again.'
        case 'call_mcp_tool':
        case 'proxy_with_credential':
            return 'The destination may have processed the request. Verify the outcome at the destination.'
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
    call: (client: AgentMailClient, args: z.infer<z.ZodObject<T>>, api: ToolResponse) => Promise<unknown>
    // Keeps null values in the result, for a tool whose result is data the caller chose, not an API record.
    keepNulls?: boolean
    // Shapes a tool's result for the model, when it is more than its JSON, such as images.
    present?: (payload: Record<string, unknown>) => { content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]; structuredContent: Record<string, unknown> }
}) {
    const { call, ...config } = definition
    const input = z.object(config.inputSchema)
    const output = z.object(config.outputSchema)
    return {
        ...config,
        async execute(client: AgentMailClient, args: Record<string, unknown>, normalize: (value: unknown) => unknown, api: ToolResponse) {
            if (args.podId !== undefined && args.inboxId !== undefined) throw new InputError('Choose either podId or inboxId.')
            const parsed = input.safeParse(args)
            if (!parsed.success) throw new InputError('Check the tool arguments.')
            let result: unknown
            try {
                result = await call(client, parsed.data, api)
                // Allowlist before producing both JSON text and structuredContent.
                return output.parse(normalize(result))
            } catch (error) {
                const failure = api.error ?? safeError(error)
                const status = api.error?.status
                // An API error that says nothing ran needs no caution: execute's setup failures in agentmail-api's
                // execute-browser.ts end their message with "so nothing ran", and apiFailure adds " (HTTP 5xx".
                const nothingRan = /nothing ran\.? \(HTTP 5\d\d\b/.test(api.error?.message ?? '')
                // Vault can return 422 after the remote MCP server has executed the tool.
                const uncertain = !status || status === 408 || status >= 500 || (config.name === 'call_mcp_tool' && status === 422)
                if (uncertain && !config.annotations.idempotentHint && !(error instanceof InputError) && !nothingRan) {
                    failure.message += ` Do not retry automatically. ${recovery(config.name, result)}`
                }
                throw failure
            }
        },
    }
}

export const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
