import { z } from 'zod'
import { scope, scopedTool } from './scoped-tools.js'

// execute_browser (agentmail-api plans/specs/browser-execute-cdp.md, "The MCP tool"): runs code on a browser through
// POST .../browsers/{browser_id}/execute, for a model whose own shell can't reach the browser's cdp_url.

// What the model gets back as text, under Claude Code's default limit on MCP output and far under the API's 5.5 MB.
export const MAX_TEXT = 40_000
// The lease's 429 is retried while the retry starts this far into the call at the latest, so the request it sends (up
// to 22 s) still answers inside the server's 30 s request limit.
export const BUSY_RETRY_MS = 6_000
const BUSY_WAIT_MS = 2_000
// The API's Lambda times out at 20 s.
const REQUEST_TIMEOUT_SECONDS = 22

// Images Claude takes: at most 2,000 px a side once a request holds more than 20, and 5 MB of base64.
export const MAX_IMAGE_SIDE = 2_000
export const MAX_IMAGE_BASE64 = 5 * 1024 * 1024
// Images sent from one reply. Claude refuses a request with more than 100, and holds one with more than 20 to 2,000 px
// a side, so a result with many screencast frames sends the first 20 and says so for the rest.
export const MAX_IMAGES = 20
const MIN_IMAGE_BASE64 = 1_000

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

type Image = { mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; width: number; height: number }

// The format and size from the image's own header, never from what the code says it asked for.
export function readImage(bytes: Buffer): Image | undefined {
    if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        if (bytes.toString('latin1', 12, 16) !== 'IHDR') return undefined
        return { mimeType: 'image/png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
    }
    if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        let offset = 2
        while (offset + 4 <= bytes.length) {
            if (bytes[offset] !== 0xff) return undefined
            const marker = bytes[offset + 1]
            if (marker === 0xff) {
                offset++
                continue
            }
            // Markers with no length: the start of image, restarts, and a stray temporary one.
            if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
                offset += 2
                continue
            }
            const length = bytes.readUInt16BE(offset + 2)
            if (length < 2) return undefined
            // Start of frame: every SOFn but the Huffman table, JPEG extensions and arithmetic coding markers.
            if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
                if (offset + 9 > bytes.length) return undefined
                return { mimeType: 'image/jpeg', height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) }
            }
            offset += 2 + length
        }
        return undefined
    }
    if (bytes.length >= 30 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') {
        const chunk = bytes.toString('latin1', 12, 16)
        if (chunk === 'VP8 ') {
            return { mimeType: 'image/webp', width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff }
        }
        if (chunk === 'VP8L') {
            const bits = bytes.readUInt32LE(21)
            return { mimeType: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
        }
        if (chunk === 'VP8X') {
            return { mimeType: 'image/webp', width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 }
        }
    }
    return undefined
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/
// canvas.toDataURL() and <img src> values carry the base64 after this prefix.
const DATA_URL = /^data:image\/(?:png|jpeg|webp);base64,/

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }

// Every string in the result that is base64 of a PNG, JPEG or WebP image goes to the model as an image, and its place
// in the JSON says so. One Claude would refuse fails the request it is in and every later one, since it stays in the
// conversation, so one too large is sent as no image, and its place says to retake it smaller.
export function extractImages(value: unknown, images: { data: string; mimeType: string }[]): unknown {
    if (typeof value === 'string') {
        const data = value.replace(DATA_URL, '')
        if (data.length < MIN_IMAGE_BASE64 || data.length % 4 !== 0 || !BASE64.test(data)) return value
        const image = readImage(Buffer.from(data.slice(0, 64 * 1024), 'base64')) ?? readImage(Buffer.from(data, 'base64'))
        if (!image) return value
        const { mimeType, width, height } = image
        if (!width || !height) return value
        if (data.length > MAX_IMAGE_BASE64 || width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE)
            return `[${mimeType} ${width}×${height}, not sent: over ${MAX_IMAGE_SIDE} px a side or 5 MB. Retake it smaller, with clip or a scale.]`
        if (images.length >= MAX_IMAGES) return `[${mimeType} ${width}×${height}, not sent: a reply sends at most ${MAX_IMAGES} images]`
        images.push({ data, mimeType })
        return `[image ${images.length}: ${mimeType} ${width}×${height}, sent as an image]`
    }
    if (Array.isArray(value)) return value.map(entry => extractImages(entry, images))
    if (value && typeof value === 'object')
        return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, extractImages(entry, images)]))
    return value
}

const OVER = `the reply was over ${MAX_TEXT.toLocaleString('en-US')} characters`
const resultTooLarge = {
    name: 'ResultTooLargeError',
    message:
        `Result and logs were dropped: ${OVER}. The code ran to the end and what it did stands, so don't run it ` +
        'again. To read a large value, keep it on globalThis and return slices of it across calls',
}

// Past the cap, the logs go first, then the result. An error the code already had is kept, with a note, since the
// code didn't run to the end: only a result that was returned is a ResultTooLargeError.
function fit(payload: Record<string, unknown>) {
    const images: { data: string; mimeType: string }[] = []
    // Only the returned value: a log line or error message cut at 1,000 characters can start like an image and isn't one.
    const shown = 'result' in payload ? { ...payload, result: extractImages(payload.result, images) } : payload
    if (JSON.stringify(shown).length <= MAX_TEXT) return { shown, images }
    const withoutLogs = { ...shown, logs: [{ level: 'warn', text: `Logs were dropped: ${OVER}.` }] }
    if (JSON.stringify(withoutLogs).length <= MAX_TEXT) return { shown: withoutLogs, images }
    const { result: _result, error, ...rest } = shown
    const kept = error as { name: string; message: string; stack?: string } | undefined
    // A thrown error can itself be past the cap, so its parts are cut to a share of it, counted as JSON escapes them.
    const cut = (text: string, max: number) => {
        if (JSON.stringify(text).length <= max) return text
        let end = Math.min(text.length, max)
        while (end > 0 && JSON.stringify(text.slice(0, end)).length > max) end = Math.floor(end / 2)
        return `${text.slice(0, end)}…`
    }
    return {
        shown: {
            ...rest,
            logs: [],
            error: kept
                ? {
                      ...kept,
                      name: cut(String(kept.name), 200),
                      message: `${cut(String(kept.message), MAX_TEXT / 4)} (Result and logs were dropped: ${OVER}.)`,
                      ...(kept.stack === undefined ? {} : { stack: cut(String(kept.stack), MAX_TEXT / 4) }),
                  }
                : resultTooLarge,
        },
        images: [],
    }
}

export function present(payload: Record<string, unknown>): { content: Content[]; structuredContent: Record<string, unknown> } {
    const { shown, images } = fit(payload)
    return {
        content: [{ type: 'text', text: JSON.stringify(shown) }, ...images.map(({ data, mimeType }) => ({ type: 'image' as const, data, mimeType }))],
        structuredContent: shown,
    }
}

const DESCRIPTION = [
    'Run JavaScript that drives an active browser over the Chrome DevTools Protocol, for when you cannot reach its cdpUrl.',
    '`code` is an async function body with `cdp.send(method, params?, sessionId?)`, `cdp.on`/`cdp.off(method, listener)`',
    '(listener gets params, sessionId), `console` (returned in logs) and timers. Return JSON-serializable data.',
    'It runs in its own tab at about:blank#agentmail-controller: skip it in Target.getTargets and never navigate it.',
    'globalThis persists between calls; reply `reset: true` means it started empty. Keep target ids there, not session',
    'ids: attach in each call with Target.attachToTarget({ targetId, flatten: true }). Session settings such as a',
    'viewport or Fetch.enable end with the call.',
    'Code runs up to timeoutMs (max 10000): split longer work. One call at a time per browser; use Promise.all for',
    'several tabs.',
    'Dialogs are dismissed (confirm false, prompt null). Timers or alert() left running can hang the controller, and the',
    'next call then starts with globalThis empty. requestAnimationFrame may not fire.',
    'Returned base64 PNG, JPEG or WebP (Page.captureScreenshot data) comes back as an image: keep it under 2000 px a side.',
    'Bring a tab to the front with Target.activateTarget before screencasting it.',
    'Replies over 40,000 characters drop logs, then the result, though the code ran: return slices. Stack line numbers',
    'are 3 more than in your code. Pass reset: true if the controller itself seems broken.',
    "A call the region's limit throttles gets the gateway's 5xx. A failed call may still have run: check the page before",
    'repeating clicks or submits.',
].join(' ')

export const executeBrowser = scopedTool({
    name: 'execute_browser',
    title: 'Execute Browser',
    description: DESCRIPTION,
    // The code can click, type and submit in a signed-in session.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: {
        ...scope,
        browserId: z.uuid().describe('An active session from list_browsers or create_browser.'),
        code: z.string().min(1).max(100_000).describe('The body of an async function, at most 100 KB.'),
        timeoutMs: z.int().min(1000).max(10_000).optional().describe('How long the code may run, 1000 to 10000 ms. Default 10000.'),
        reset: z.boolean().optional().describe('Close the controller first, so the code starts on a new one with globalThis empty.'),
    },
    outputSchema: {
        result: z.unknown().optional().describe('What the code returned, with images replaced by a note. Absent on error.'),
        error: z
            .object({
                name: z.string().describe('CallTimeoutError, ControllerClosedError, ConnectionLostError, ResultTooLargeError, RelayLimitError or the thrown error’s.'),
                message: z.string().describe('What went wrong, and for a server error what to do next.'),
                stack: z.string().optional().describe('Where the thrown error came from; lines are 3 more than in your code.'),
            })
            .optional()
            .describe('Why the code failed, such as CallTimeoutError or what it threw.'),
        logs: z
            .array(
                z.object({
                    level: z.string().describe('The console method used, such as log or error.'),
                    text: z.string().describe('What was logged, cut at 1,000 characters.'),
                })
            )
            .describe('What the code logged, first 100 entries.'),
        reset: z.boolean().describe('True when globalThis started empty for this call.'),
        durationMs: z.number().describe('How long the call took.'),
    },
    async call(client, { inboxId, podId, browserId, code, timeoutMs, reset }, api) {
        const request = { code, timeoutMs, reset }
        const options = { timeoutInSeconds: REQUEST_TIMEOUT_SECONDS, maxRetries: 0 }
        const send = () => {
            if (inboxId) return client.inboxes.browsers.execute(inboxId, browserId, request, options)
            if (podId) return client.pods.browsers.execute(podId, browserId, request, options)
            return client.browsers.execute(browserId, request, options)
        }
        const start = Date.now()
        for (;;) {
            try {
                return await send()
            } catch (error) {
                // Only the lease's 429 ran nothing. Every other failure may follow a run, so it is never retried.
                if (api.error?.status !== 429 || api.error.apiName !== 'BrowserBusyError') throw error
                if (Date.now() - start + BUSY_WAIT_MS > BUSY_RETRY_MS) throw error
                await sleep(BUSY_WAIT_MS)
            }
        }
    },
    present,
    // The code's own nulls are data: `{ el: null }` says the element wasn't found.
    keepNulls: true,
})
