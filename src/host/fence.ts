/**
 * Browser-trust fence for the /session-manager routes, behaviorally identical
 * to the connection layer's fence (`packages/client/connection/src/api-request-trust.ts`,
 * re-exported through the /api gateway): Host-header loopback or a configured
 * trusted authority passes; cross-site browser markers refuse. This is a
 * DNS-rebinding / cross-site defense, not authentication. The ~50-line helper
 * is copied rather than imported because the node half of that package is not
 * part of this plugin's peer surface.
 *
 * Header access accepts BOTH shapes the runtime can hand a route handler: a
 * plain node header bag (`req.headers`) and a `Headers`-like object with
 * `get()`. The in-box helper does the same, so the two stay equivalent.
 */
import type { HttpRequestLike } from './types.ts'

/** The only request face the fence reads (a route handler's request qualifies). */
export interface TrustRequestLike {
  headers: HttpRequestLike['headers']
}

/** Read one header from a node header bag or a `Headers`-like object. */
function header(headers: HttpRequestLike['headers'], name: string): string | undefined {
  const bag = headers as unknown as { get?: (name: string) => string | null } & Record<string, unknown>
  if (typeof bag.get === 'function') {
    const value = bag.get(name)
    return typeof value === 'string' ? value : undefined
  }
  const value = bag[name]
  return typeof value === 'string' ? value : undefined
}

/** Normalized URL of a Host-header authority, or undefined when unparsable. */
function parseAuthority(authority: string): URL | undefined {
  try {
    return new URL(`http://${authority}`)
  } catch {
    return undefined
  }
}

/** Whether a normalized URL hostname names the local loopback authority. */
export function isLoopbackHostname(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return parts.length === 4
    && parts[0] === '127'
    && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

/** Canonical authority form: hostname, or hostname:port when a port was written. */
function canonicalAuthority(entry: string, entryUrl: URL): string {
  const port = entryUrl.port !== '' ? entryUrl.port : new URL(`https://${entry}`).port
  return port === '' ? entryUrl.hostname : `${entryUrl.hostname}:${port}`
}

/** Whether the request authority matches a trustedHosts entry (exact or port-less). */
function isTrustedAuthority(hostUrl: URL, trustedHosts: readonly string[]): boolean {
  return trustedHosts.some((entry) => {
    const entryUrl = parseAuthority(entry)
    if (entryUrl === undefined) return false
    return canonicalAuthority(entry, entryUrl) === entryUrl.hostname
      ? entryUrl.hostname === hostUrl.hostname
      : entryUrl.host === hostUrl.host
  })
}

/**
 * Decide whether one request may reach the plugin routes.
 * @param request - node HTTP request facts (headers).
 * @param trustedHosts - non-loopback authorities this deployment serves.
 * @returns true when the Host is ours (loopback or trusted) and browser markers are same-origin.
 */
export function isTrustedApiRequest(request: TrustRequestLike, trustedHosts: readonly string[]): boolean {
  const host = header(request.headers, 'host')
  if (host === undefined || host === '') return false
  const hostUrl = parseAuthority(host)
  if (hostUrl === undefined) return false
  if (!isLoopbackHostname(hostUrl.hostname) && !isTrustedAuthority(hostUrl, trustedHosts)) return false
  if (header(request.headers, 'sec-fetch-site') === 'cross-site') return false
  const origin = header(request.headers, 'origin')
  if (origin === undefined) return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}
