/**
 * Browser-trust fence specs, mirroring the connection layer's own case list so
 * this copy cannot drift from the in-box behaviour it stands in for.
 */
import { describe, expect, it } from 'vitest'
import { isLoopbackHostname, isTrustedApiRequest } from '../src/host/fence.ts'

/** One request with the given headers. */
function request(headers: Record<string, string>): { headers: Record<string, string> } {
  return { headers }
}

describe('isLoopbackHostname', () => {
  it('accepts the loopback authorities', () => {
    expect(isLoopbackHostname('localhost')).toBe(true)
    expect(isLoopbackHostname('[::1]')).toBe(true)
    expect(isLoopbackHostname('127.0.0.1')).toBe(true)
    expect(isLoopbackHostname('127.1.2.3')).toBe(true)
  })

  it('rejects everything else', () => {
    expect(isLoopbackHostname('128.0.0.1')).toBe(false)
    expect(isLoopbackHostname('127.0.0.999')).toBe(false)
    expect(isLoopbackHostname('127.0.0')).toBe(false)
    expect(isLoopbackHostname('harness.example')).toBe(false)
  })
})

describe('isTrustedApiRequest', () => {
  it('accepts a loopback Host with no browser markers', () => {
    expect(isTrustedApiRequest(request({ host: '127.0.0.1:3080' }), [])).toBe(true)
  })

  it('accepts a trusted authority, with or without a port', () => {
    expect(isTrustedApiRequest(request({ host: '192.168.1.5:3080' }), ['192.168.1.5'])).toBe(true)
    expect(isTrustedApiRequest(request({ host: 'harness.internal:3080' }), ['harness.internal:3080'])).toBe(true)
    expect(isTrustedApiRequest(request({ host: 'harness.internal' }), ['harness.internal'])).toBe(true)
  })

  it('refuses an untrusted authority or a mismatched trusted port', () => {
    expect(isTrustedApiRequest(request({ host: '192.168.1.5:3080' }), [])).toBe(false)
    expect(isTrustedApiRequest(request({ host: 'harness.example' }), [])).toBe(false)
    expect(isTrustedApiRequest(request({ host: 'harness.internal:9999' }), ['harness.internal:3080'])).toBe(false)
  })

  it('refuses a missing, empty, or unparsable Host', () => {
    expect(isTrustedApiRequest(request({}), [])).toBe(false)
    expect(isTrustedApiRequest(request({ host: '' }), [])).toBe(false)
    expect(isTrustedApiRequest(request({ host: 'bad host' }), [])).toBe(false)
  })

  it('refuses cross-site browser markers', () => {
    expect(isTrustedApiRequest(request({ host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site' }), [])).toBe(false)
  })

  it('accepts a same-origin marker without an Origin header', () => {
    expect(isTrustedApiRequest(request({ host: 'localhost:3080', 'sec-fetch-site': 'same-origin' }), [])).toBe(true)
  })

  it('compares a present Origin against the request authority', () => {
    expect(isTrustedApiRequest(request({ host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }), [])).toBe(true)
    expect(isTrustedApiRequest(request({ host: '127.0.0.1:3080', origin: 'http://evil.example' }), [])).toBe(false)
    expect(isTrustedApiRequest(request({ host: '127.0.0.1:3080', origin: 'null' }), [])).toBe(false)
  })

  it('normalizes authority case', () => {
    expect(isTrustedApiRequest(request({ host: 'Harness.INTERNAL:3080', origin: 'http://harness.internal:3080' }), ['harness.internal:3080'])).toBe(true)
  })

  it('ignores unusable trustedHosts entries', () => {
    expect(isTrustedApiRequest(request({ host: 'harness.internal' }), ['bad entry', 'harness.internal'])).toBe(true)
    expect(isTrustedApiRequest(request({ host: 'harness.internal' }), ['bad entry'])).toBe(false)
  })

  it('accepts a Headers-like bag as well as a node header object', () => {
    const bag = { get: (name: string) => (name === 'host' ? '127.0.0.1:3080' : null) }
    expect(isTrustedApiRequest({ headers: bag } as never, [])).toBe(true)
  })
})
