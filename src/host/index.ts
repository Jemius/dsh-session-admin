/**
 * Host half of dsh-session-admin: mounts the fenced
 * /session-manager/api JSON routes (list / read / restore / export / delete)
 * over the shared webServer. The row is inserted after every stock web row, so
 * webServer and workspaceRegistry exist when this plugin activates;
 * sessions / sessionQuery / sessionPersistence / sessionProjections are read
 * tolerantly through ctx.get, so headless compositions without them degrade to
 * error envelopes instead of boot failures.
 *
 * No stock rows are restated and no other plugin's service is replaced: the
 * archive set is read from ctx.workspaceRegistry (the SAME state the stock
 * workspace browser writes through its Archive action), so this plugin and the
 * stock UI stay consistent by construction.
 *
 * Transport contract: POST only, one JSON envelope per response, `no-store`
 * (session data must never be cached), 413 for an oversized body, 404 for an
 * unknown method, and 403 for a request that fails the browser-trust fence.
 */
import { isTrustedApiRequest } from './fence.ts'
import { callApi } from './api.ts'
import type { HostContext, HttpRequestLike, HttpResponseLike } from './types.ts'

export const name = 'dsh-session-admin'

/** Host services required at activation (both exist in the web composition). */
export const inject = ['webServer', 'workspaceRegistry']

/** Maximum JSON request body size (defense against unbounded reads). */
export const MAX_BODY_BYTES = 1 << 20

/** One parsed-or-rejected request body. */
type BodyRead =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; reason: 'too-large' | 'malformed' }

/**
 * Read and parse a bounded JSON request body.
 *
 * An oversized body is REJECTED rather than truncated: silently reading it as
 * `{}` made a malformed request indistinguishable from an empty one.
 *
 * @param req - the inbound request stream.
 * @returns the parsed object, or the failure reason.
 */
export async function readJsonBody(req: HttpRequestLike): Promise<BodyRead> {
  // Fast path: an honest Content-Length above the cap needs no read at all.
  const declared = req.headers['content-length']
  const declaredLength = typeof declared === 'string' ? Number(declared) : Number.NaN
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) return { ok: false, reason: 'too-large' }

  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk)
    total += buffer.length
    if (total > MAX_BODY_BYTES) return { ok: false, reason: 'too-large' }
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return { ok: true, value: {} }
  try {
    const parsed = JSON.parse(text) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { ok: true, value: parsed as Record<string, unknown> }
      : { ok: false, reason: 'malformed' }
  } catch {
    return { ok: false, reason: 'malformed' }
  }
}

/** Map one business error code to an HTTP status (default 400). */
export function statusForCode(code: string): number {
  if (code === 'not-found') return 404
  if (code === 'forbidden') return 403
  if (code === 'session-active' || code === 'conflict' || code === 'not-archived') return 409
  if (code === 'unavailable' || code === 'unsupported-backend') return 501
  return 400
}

/** Write the JSON envelope with the given status. */
function writeJson(res: HttpResponseLike, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    // Session data is per-user and per-moment: never cached by any layer.
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(body))
}

/** Write one error envelope. */
function writeError(res: HttpResponseLike, status: number, code: string, message: string): void {
  writeJson(res, status, { ok: false, error: { code, message } })
}

/**
 * Plugin body: mount the fenced API routes (disposed with the fiber).
 * @param ctx - host plugin context (webServer, workspaceRegistry + optional reads).
 */
export function apply(ctx: HostContext): void {
  const webRuntime = ctx.get('webRuntime') as { trustedHosts: readonly string[] } | undefined
  const trustedHosts = webRuntime?.trustedHosts ?? []
  const fence = (req: HttpRequestLike): boolean => isTrustedApiRequest(req, trustedHosts)

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/session-manager/api',
    handler: async (req, res) => {
      if (!fence(req)) {
        writeError(res, 403, 'forbidden', 'forbidden')
        return
      }
      if (req.method !== 'POST') {
        writeError(res, 405, 'method-error', 'method not allowed')
        return
      }
      const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
      const prefix = '/session-manager/api/'
      const method = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : undefined
      if (method === undefined || method === '' || method.includes('/')) {
        writeError(res, 404, 'not-found', 'unknown session-manager API method')
        return
      }
      const body = await readJsonBody(req)
      if (!body.ok) {
        if (body.reason === 'too-large') {
          writeError(res, 413, 'too-large', `request body exceeds ${MAX_BODY_BYTES} bytes`)
        } else {
          writeError(res, 400, 'bad-request', 'request body must be a JSON object')
        }
        return
      }
      const result = await callApi(ctx, method, body.value)
      if (result.ok) {
        writeJson(res, 200, result)
        return
      }
      writeError(res, statusForCode(result.error.code), result.error.code, result.error.message)
    },
  }), 'dsh-session-admin: /session-manager/api routes')
}
