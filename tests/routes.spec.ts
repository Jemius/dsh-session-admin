/**
 * Route-layer specs: the fence verdict, method and path dispatch, the body
 * limit, and the response envelope/headers. These run the REAL handler the
 * plugin registers, with a fake webServer capturing it.
 */
import { describe, expect, it } from 'vitest'
import { apply, MAX_BODY_BYTES, readJsonBody, statusForCode } from '../src/host/index.ts'
import type { HostContext, HttpRequestLike, HttpResponseLike, WebRouteLike } from '../src/host/types.ts'
import { batchQuery, fakeRegistry, snapshotPersistence } from './helpers.ts'

/** One captured response. */
interface Captured {
  status: number
  headers: Record<string, string> | undefined
  body: string
}

/** A minimal request with an optional body. */
function request(options: {
  method?: string
  url?: string
  headers?: Record<string, string>
  body?: string
} = {}): HttpRequestLike {
  const chunks = options.body === undefined ? [] : [Buffer.from(options.body, 'utf8')]
  return {
    method: options.method ?? 'POST',
    url: options.url ?? '/session-manager/api/list',
    headers: { host: '127.0.0.1:3080', ...options.headers },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

/** Mount the plugin's route and return a caller plus the captured response. */
function mount(services: Record<string, unknown> = {}): {
  call: (req: HttpRequestLike) => Promise<Captured>
} {
  let route: WebRouteLike | undefined
  const ctx = {
    webServer: { register: (candidate: WebRouteLike) => { route = candidate; return () => {} } },
    workspaceRegistry: fakeRegistry([]),
    get: (name: string) => services[name],
    effect: (fn: () => void | (() => void)) => { fn() },
    logger: { warn: () => {}, error: () => {} },
  } as unknown as HostContext
  apply(ctx)
  return {
    call: async (req) => {
      let captured: Captured = { status: 0, headers: undefined, body: '' }
      const res: HttpResponseLike = {
        statusCode: 0,
        writeHead: (status, headers) => { captured.status = status; captured.headers = headers; res.statusCode = status },
        end: (body) => { captured.body = typeof body === 'string' ? body : '' },
      }
      await route?.handler(req, res)
      return captured
    },
  }
}

describe('readJsonBody', () => {
  it('parses an object body and treats an empty body as {}', async () => {
    await expect(readJsonBody(request({ body: '{"a":1}' }))).resolves.toEqual({ ok: true, value: { a: 1 } })
    await expect(readJsonBody(request({ body: '   ' }))).resolves.toEqual({ ok: true, value: {} })
  })

  it('rejects malformed JSON and non-object payloads instead of silently emptying them', async () => {
    await expect(readJsonBody(request({ body: '{' }))).resolves.toEqual({ ok: false, reason: 'malformed' })
    await expect(readJsonBody(request({ body: '[1,2]' }))).resolves.toEqual({ ok: false, reason: 'malformed' })
    await expect(readJsonBody(request({ body: '"text"' }))).resolves.toEqual({ ok: false, reason: 'malformed' })
  })

  it('rejects an oversized body, declared or streamed', async () => {
    await expect(readJsonBody(request({ headers: { 'content-length': String(MAX_BODY_BYTES + 1) } })))
      .resolves.toEqual({ ok: false, reason: 'too-large' })
    await expect(readJsonBody(request({ body: 'x'.repeat(MAX_BODY_BYTES + 1) })))
      .resolves.toEqual({ ok: false, reason: 'too-large' })
  })
})

describe('statusForCode', () => {
  it('maps business codes onto HTTP statuses', () => {
    expect(statusForCode('not-found')).toBe(404)
    expect(statusForCode('forbidden')).toBe(403)
    expect(statusForCode('session-active')).toBe(409)
    expect(statusForCode('not-archived')).toBe(409)
    expect(statusForCode('conflict')).toBe(409)
    expect(statusForCode('unavailable')).toBe(501)
    expect(statusForCode('bad-request')).toBe(400)
  })
})

describe('the mounted /session-manager/api route', () => {
  it('answers list with a 200 envelope and no-store headers', async () => {
    const services = {
      sessionPersistence: snapshotPersistence([{ id: 's1' }]),
      sessionQuery: batchQuery({ s1: 'T' }),
    }
    const registry = fakeRegistry(['s1'])
    let route: WebRouteLike | undefined
    const ctx = {
      webServer: { register: (candidate: WebRouteLike) => { route = candidate; return () => {} } },
      workspaceRegistry: registry,
      get: (name: string) => services[name as keyof typeof services],
      effect: (fn: () => void | (() => void)) => { fn() },
      logger: { warn: () => {}, error: () => {} },
    } as unknown as HostContext
    apply(ctx)
    const captured: Captured = { status: 0, headers: undefined, body: '' }
    await route?.handler(request({ body: '{}' }), {
      statusCode: 0,
      writeHead: (status, headers) => { captured.status = status; captured.headers = headers },
      end: (body) => { captured.body = typeof body === 'string' ? body : '' },
    })
    expect(captured.status).toBe(200)
    expect(captured.headers?.['cache-control']).toBe('no-store')
    expect(JSON.parse(captured.body)).toMatchObject({ ok: true, value: { items: [{ sessionId: 's1' }] } })
  })

  it('refuses a request that fails the trust fence', async () => {
    const mounted = mount()
    const response = await mounted.call(request({ headers: { host: 'evil.example' } }))
    expect(response.status).toBe(403)
    expect(JSON.parse(response.body)).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  })

  it('refuses a non-POST method', async () => {
    const mounted = mount()
    const response = await mounted.call(request({ method: 'GET' }))
    expect(response.status).toBe(405)
  })

  it('answers an unknown method with 404, not a generic 400', async () => {
    const mounted = mount()
    const response = await mounted.call(request({ url: '/session-manager/api/nope', body: '{}' }))
    expect(response.status).toBe(404)
    expect(JSON.parse(response.body)).toMatchObject({ ok: false, error: { code: 'not-found' } })
  })

  it('refuses a nested path under the prefix', async () => {
    const mounted = mount()
    expect((await mounted.call(request({ url: '/session-manager/api/a/b', body: '{}' }))).status).toBe(404)
    expect((await mounted.call(request({ url: '/session-manager/api/', body: '{}' }))).status).toBe(404)
  })

  it('answers an oversized body with 413', async () => {
    const mounted = mount()
    const response = await mounted.call(request({ headers: { 'content-length': String(MAX_BODY_BYTES + 1) } }))
    expect(response.status).toBe(413)
    expect(JSON.parse(response.body)).toMatchObject({ ok: false, error: { code: 'too-large' } })
  })

  it('answers a malformed body with 400', async () => {
    const mounted = mount()
    const response = await mounted.call(request({ body: '{' }))
    expect(response.status).toBe(400)
    expect(JSON.parse(response.body)).toMatchObject({ ok: false, error: { code: 'bad-request' } })
  })

  it('answers a missing sessionId with 400', async () => {
    const mounted = mount()
    const response = await mounted.call(request({ url: '/session-manager/api/read', body: '{}' }))
    expect(response.status).toBe(400)
    expect(JSON.parse(response.body)).toMatchObject({ ok: false, error: { code: 'bad-request' } })
  })

  it('answers a read of a session outside the archive with 409', async () => {
    const mounted = mount({ sessionQuery: batchQuery({}) })
    const response = await mounted.call(request({ url: '/session-manager/api/read', body: '{"sessionId":"s9"}' }))
    expect(response.status).toBe(409)
    expect(JSON.parse(response.body)).toMatchObject({ ok: false, error: { code: 'not-archived' } })
  })
})
