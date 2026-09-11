/**
 * Shared fixtures for the host-half specs: a minimal HostContext with one
 * controllable service per seam, so each test states exactly which harness
 * shape it is exercising.
 */
import type { HostContext } from '../src/host/types.ts'

/** One recorded workspace-registry write. */
export interface RegistryWrite {
  archivedSessionIds: readonly string[]
}

/** A registry stand-in exposing the same public + runtime-reachable surface. */
export interface FakeRegistry {
  readonly archivedSessionIds: readonly string[]
  readonly writes: RegistryWrite[]
  requireState(): { archivedSessionIds: readonly string[]; workspaceIds?: readonly string[] }
  setState(state: Record<string, unknown>): Promise<void>
  list(): Array<{ id: string; sessionIds: readonly string[]; detachSession(id: string): Promise<void> }>
}

/**
 * Build a registry stand-in.
 * @param ids - the archived ids it starts with.
 * @param onWrite - optional hook returning `true` to APPLY the write (default)
 *   or `false` to simulate a concurrent writer that discarded it.
 */
export function fakeRegistry(ids: readonly string[], onWrite?: (state: RegistryWrite, attempt: number) => boolean): FakeRegistry {
  let state: { archivedSessionIds: readonly string[]; workspaceIds?: readonly string[] } = {
    archivedSessionIds: [...ids],
    workspaceIds: [],
  }
  const writes: RegistryWrite[] = []
  return {
    get archivedSessionIds() { return state.archivedSessionIds },
    writes,
    requireState: () => state,
    async setState(next) {
      writes.push({ archivedSessionIds: (next.archivedSessionIds ?? []) as readonly string[] })
      const attempt = writes.length
      if (onWrite !== undefined && !onWrite(writes[writes.length - 1], attempt)) return
      state = next as typeof state
    },
    list: () => [],
  }
}

/** Everything a test needs to observe the host half. */
export interface FakeHost {
  ctx: HostContext
  warnings: string[]
  /** Replace one service for the next lookup. */
  provide(name: string, value: unknown): void
}

/**
 * Build a HostContext whose services are supplied per test.
 * @param options - the registry plus the optional service map.
 */
export function fakeHost(options: {
  registry: FakeRegistry
  services?: Record<string, unknown>
}): FakeHost {
  const services: Record<string, unknown> = { ...options.services }
  const warnings: string[] = []
  const ctx = {
    webServer: { register: () => () => {} },
    workspaceRegistry: options.registry,
    get: (name: string) => services[name],
    effect: (fn: () => void | (() => void)) => { fn() },
    logger: {
      warn: (message: string) => { warnings.push(message) },
      error: () => {},
    },
  } as unknown as HostContext
  return { ctx, warnings, provide: (name, value) => { services[name] = value } }
}

/** A `sessionPersistence` stand-in in the CURRENT harness shape (snapshots). */
export function snapshotPersistence(
  sessions: Array<{ id: string; createdAt?: number; cwd?: string }>,
  locate?: (id: string) => { kind: string; path: string } | undefined,
): Record<string, unknown> {
  return {
    list: async () => sessions.map(session => ({
      header: {
        id: session.id,
        version: 1,
        createdAt: session.createdAt ?? 1_700_000_000_000,
        ...session.cwd === undefined ? {} : { cwd: session.cwd },
      },
      revision: `rev-${session.id}`,
      sizeBytes: 10,
    })),
    ...locate === undefined ? {} : { locate: (meta: { id: string }) => locate(meta.id) },
  }
}

/** A `sessionPersistence` stand-in in the LEGACY shape (bare headers). */
export function headerPersistence(
  sessions: Array<{ id: string; createdAt?: number; cwd?: string }>,
): Record<string, unknown> {
  return {
    list: async () => sessions.map(session => ({
      id: session.id,
      version: 1,
      createdAt: session.createdAt ?? 1_700_000_000_000,
      ...session.cwd === undefined ? {} : { cwd: session.cwd },
    })),
  }
}

/** A `sessionQuery` stand-in exposing the batch title fold. */
export function batchQuery(titles: Record<string, string>, surfaceEvents: unknown[] = []): Record<string, unknown> {
  return {
    readTitleSnapshots: async (ids: readonly string[]) => ids.map(sessionId => ({
      sessionId,
      status: 'fulfilled' as const,
      value: {
        session: { id: sessionId, version: 1, createdAt: 1_700_000_000_000 },
        ...titles[sessionId] === undefined ? {} : { title: { title: titles[sessionId], seq: 1, time: 1 } },
      },
    })),
    readTitle: async (sessionId: string) => (titles[sessionId] === undefined ? undefined : { title: titles[sessionId] }),
    readSurface: async (sessionId: string) => ({
      session: { id: sessionId, version: 1, createdAt: 1_700_000_000_000 },
      capturedThroughSeq: null,
      events: surfaceEvents,
    }),
    readSession: async (sessionId: string) => ({
      session: { id: sessionId, version: 1, createdAt: 1_700_000_000_000 },
      events: surfaceEvents,
    }),
  }
}
