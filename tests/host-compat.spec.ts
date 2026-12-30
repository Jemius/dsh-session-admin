/**
 * Regression specs for the harness-compatibility bugs fixed in 0.2.0, plus the
 * adapters that keep those seams from failing silently again.
 *
 * Every spec here corresponds to a real failure observed against
 * dsh 0.1.5-rc.1:
 * - `persistence.list()` snapshots emptied the archive list,
 * - the same mismatch skipped artifact removal in permanent delete,
 * - `session.events` does not exist on a live Session, so the running guard
 *   never fired,
 * - the artifact safety check rejected the real `session.v3.jsonl.zstd` path.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ArchiveApiError,
  assertSafeSessionArtifact,
  callApi,
  deleteArchived,
  encodeSessionSegment,
  exportCopyFor,
  headerOfEntry,
  listArchived,
  restoreArchived,
  sessionHasOpenTurn,
  transcriptMessageOf,
} from '../src/host/api.ts'
import { batchQuery, fakeHost, fakeRegistry, headerPersistence, snapshotPersistence } from './helpers.ts'

const temporaryRoots: string[] = []

afterEach(async () => {
  while (temporaryRoots.length > 0) {
    const root = temporaryRoots.pop() as string
    await rm(root, { recursive: true, force: true })
  }
})

describe('headerOfEntry (persistence list shape adapter)', () => {
  it('reads the current snapshot shape', () => {
    expect(headerOfEntry({ header: { id: 's1', version: 1, createdAt: 5 }, revision: 'r' })?.id).toBe('s1')
  })

  it('reads the legacy bare-header shape', () => {
    expect(headerOfEntry({ id: 's1', version: 1, createdAt: 5 })?.id).toBe('s1')
  })

  it('rejects rows without a usable id instead of keying them "undefined"', () => {
    expect(headerOfEntry({ revision: 'r' })).toBeUndefined()
    expect(headerOfEntry({ header: {} })).toBeUndefined()
    expect(headerOfEntry(null)).toBeUndefined()
    expect(headerOfEntry('s1')).toBeUndefined()
  })
})

describe('listArchived', () => {
  it('lists archived chats from the CURRENT snapshot shape', async () => {
    const host = fakeHost({
      registry: fakeRegistry(['s1']),
      services: {
        sessionPersistence: snapshotPersistence([{ id: 's1', cwd: 'C:/work/proj' }]),
        sessionQuery: batchQuery({ s1: 'My title' }),
      },
    })
    const items = await listArchived(host.ctx)
    expect(items).toEqual([{
      sessionId: 's1',
      title: 'My title',
      displayTitle: 'My title',
      createdAt: 1_700_000_000_000,
      cwd: 'C:/work/proj',
      live: false,
    }])
  })

  it('still lists archived chats from the LEGACY header shape', async () => {
    const host = fakeHost({
      registry: fakeRegistry(['s1']),
      services: {
        sessionPersistence: headerPersistence([{ id: 's1' }]),
        sessionQuery: batchQuery({ s1: 'Legacy' }),
      },
    })
    expect((await listArchived(host.ctx)).map(item => item.title)).toEqual(['Legacy'])
  })

  it('falls back to per-session title reads without the batch API', async () => {
    const host = fakeHost({
      registry: fakeRegistry(['s1']),
      services: {
        sessionPersistence: snapshotPersistence([{ id: 's1' }]),
        sessionQuery: { readTitle: async () => ({ title: 'One by one' }) },
      },
    })
    expect((await listArchived(host.ctx)).map(item => item.title)).toEqual(['One by one'])
  })

  it('falls back to the cwd basename, then the id, for an untitled chat', async () => {
    const host = fakeHost({
      registry: fakeRegistry(['s1', 's2']),
      services: {
        sessionPersistence: snapshotPersistence([{ id: 's1', cwd: 'C:/work/proj' }, { id: 's2' }]),
        sessionQuery: batchQuery({}),
      },
    })
    const items = await listArchived(host.ctx)
    expect(items.map(item => item.displayTitle).sort()).toEqual(['proj', 's2'])
  })

  it('prunes ids the archive set holds but persistence cannot resolve', async () => {
    const host = fakeHost({
      registry: fakeRegistry(['gone', 'kept']),
      services: {
        sessionPersistence: snapshotPersistence([{ id: 'kept' }]),
        sessionQuery: batchQuery({ kept: 'Kept' }),
      },
    })
    expect((await listArchived(host.ctx)).map(item => item.sessionId)).toEqual(['kept'])
  })

  it('marks a session with an open turn as running', async () => {
    const host = fakeHost({
      registry: fakeRegistry(['s1']),
      services: {
        sessionPersistence: snapshotPersistence([{ id: 's1' }]),
        sessionQuery: batchQuery({ s1: 'Running' }),
        sessions: {
          get: (id: string) => (id === 's1'
            ? { header: { id, version: 1, createdAt: 1 }, snapshotEvents: () => [{ type: 'turn/start' }] }
            : undefined),
        },
      },
    })
    expect((await listArchived(host.ctx)).map(item => item.live)).toEqual([true])
  })
})

describe('sessionHasOpenTurn', () => {
  const session = (types: string[]) => ({
    header: { id: 's1', version: 1, createdAt: 1 },
    snapshotEvents: () => types.map(type => ({ type })),
  })

  it('reads the turnBoundary projection when present (the harness authority)', () => {
    expect(sessionHasOpenTurn(session(['turn/start']), { openTurnStartSeq: null })).toBe(false)
    expect(sessionHasOpenTurn(session(['turn/end']), { openTurnStartSeq: 7 })).toBe(true)
  })

  it('falls back to the PUBLIC snapshotEvents() log', () => {
    expect(sessionHasOpenTurn(session(['session/end-seed', 'turn/start']))).toBe(true)
    expect(sessionHasOpenTurn(session(['turn/start', 'turn/end']))).toBe(false)
  })

  it('treats a missing or empty log as idle', () => {
    expect(sessionHasOpenTurn({ header: { id: 's1', version: 1, createdAt: 1 } })).toBe(false)
    expect(sessionHasOpenTurn(session([]))).toBe(false)
    expect(sessionHasOpenTurn(undefined)).toBe(false)
  })

  it('does not depend on the non-existent `events` member', () => {
    // The regression: a Session has no `events` property, so reading it made
    // every live chat look idle and disabled the delete guard entirely.
    expect(sessionHasOpenTurn(session(['turn/start']))).toBe(true)
  })
})

describe('assertSafeSessionArtifact', () => {
  const SESSION = 'session-024b3532-73a6-4b2a-8910-9e3790d69c33'

  it('accepts the current generation-addressed artifact', () => {
    const dir = join('C:', 'home', 'sessions', '--proj--', SESSION)
    expect(assertSafeSessionArtifact({ kind: 'jsonl', path: join(dir, 'session.v3.jsonl.zstd') }, SESSION)).toBe(dir)
  })

  it('accepts the plain and legacy-generation artifact names', () => {
    const dir = join('/home/sessions/--proj--', SESSION)
    for (const name of ['session.jsonl', 'session.jsonl.zstd', 'session.v3.jsonl']) {
      expect(assertSafeSessionArtifact({ kind: 'jsonl', path: join(dir, name) }, SESSION)).toBe(dir)
    }
  })

  it('accepts a directory named by an encoded id', () => {
    const id = 'weird/id'
    const dir = join('/home/sessions/--proj--', encodeSessionSegment(id))
    expect(assertSafeSessionArtifact({ kind: 'jsonl', path: join(dir, 'session.v3.jsonl') }, id)).toBe(dir)
  })

  it('refuses a non-canonical basename', () => {
    const dir = join('/home/sessions/--proj--', SESSION)
    for (const name of ['notes.txt', 'session.jsonl.bak', 'session.v0.jsonl', '.jsonl']) {
      expect(() => assertSafeSessionArtifact({ kind: 'jsonl', path: join(dir, name) }, SESSION))
        .toThrowError(ArchiveApiError)
    }
  })

  it('refuses a directory that belongs to another session', () => {
    const path = join('/home/sessions/--proj--', 'someone-else', 'session.v3.jsonl')
    expect(() => assertSafeSessionArtifact({ kind: 'jsonl', path }, SESSION)).toThrowError(/does not belong/)
  })
})

describe('deleteArchived', () => {
  /** Create a realistic on-disk session artifact and return its parts. */
  async function artifact(sessionId: string): Promise<{ root: string; dir: string; file: string }> {
    const root = await mkdtemp(join(tmpdir(), 'dsm-test-'))
    temporaryRoots.push(root)
    const dir = join(root, '--proj--', sessionId)
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'session.v3.jsonl.zstd')
    await writeFile(file, 'stored events')
    return { root, dir, file }
  }

  it('removes the on-disk artifact of an idle archived session', async () => {
    const sessionId = 'session-aaaa'
    const { dir, file } = await artifact(sessionId)
    const host = fakeHost({
      registry: fakeRegistry([sessionId]),
      services: {
        sessionPersistence: snapshotPersistence([{ id: sessionId }], () => ({ kind: 'jsonl', path: file })),
        sessionQuery: batchQuery({}),
      },
    })

    const remaining = await deleteArchived(host.ctx, sessionId)

    expect(existsSync(dir)).toBe(false)
    expect(remaining).toEqual([])
    expect(host.ctx.workspaceRegistry.archivedSessionIds).toEqual([])
  })

  it('keeps the archive entry when the artifact step fails', async () => {
    const sessionId = 'session-bbbb'
    const { file } = await artifact(sessionId)
    const host = fakeHost({
      registry: fakeRegistry([sessionId]),
      services: {
        // A path the safety check must refuse: the archive id survives, so a
        // failed delete can never make the chat look gone.
        sessionPersistence: snapshotPersistence([{ id: sessionId }], () => ({ kind: 'jsonl', path: `${file}.bak` })),
        sessionQuery: batchQuery({}),
      },
    })

    await expect(deleteArchived(host.ctx, sessionId)).rejects.toThrowError(/non-session artifact/)
    expect(host.ctx.workspaceRegistry.archivedSessionIds).toEqual([sessionId])
  })

  it('refuses a session whose agent is RUNNING', async () => {
    const sessionId = 'session-cccc'
    const { dir, file } = await artifact(sessionId)
    const host = fakeHost({
      registry: fakeRegistry([sessionId]),
      services: {
        sessionPersistence: snapshotPersistence([{ id: sessionId }], () => ({ kind: 'jsonl', path: file })),
        sessionQuery: batchQuery({}),
        sessions: {
          get: (id: string) => (id === sessionId
            ? { header: { id, version: 1, createdAt: 1 }, snapshotEvents: () => [{ type: 'turn/start' }] }
            : undefined),
        },
      },
    })

    await expect(deleteArchived(host.ctx, sessionId)).rejects.toMatchObject({ code: 'session-active' })
    // Nothing was touched: the artifact and the archive entry both survive.
    expect(existsSync(dir)).toBe(true)
    expect(host.ctx.workspaceRegistry.archivedSessionIds).toEqual([sessionId])
  })

  it('reports an unavailable backend instead of guessing a path', async () => {
    const sessionId = 'session-dddd'
    const host = fakeHost({
      registry: fakeRegistry([sessionId]),
      services: {
        sessionPersistence: snapshotPersistence([{ id: sessionId }]),
        sessionQuery: batchQuery({}),
      },
    })
    await expect(deleteArchived(host.ctx, sessionId)).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('refuses a session that is not archived', async () => {
    const host = fakeHost({ registry: fakeRegistry([]), services: {} })
    await expect(deleteArchived(host.ctx, 'nope')).rejects.toMatchObject({ code: 'not-archived' })
  })
})

describe('restoreArchived (archive-set write)', () => {
  it('removes the id and re-lists', async () => {
    const registry = fakeRegistry(['s1'])
    const host = fakeHost({
      registry,
      services: { sessionPersistence: snapshotPersistence([{ id: 's1' }]), sessionQuery: batchQuery({ s1: 'T' }) },
    })
    const items = await restoreArchived(host.ctx, 's1')
    expect(registry.archivedSessionIds).toEqual([])
    expect(items).toEqual([])
  })

  it('retries when a concurrent writer discards our committed state', async () => {
    // First write is lost to a stock archiveSession landing right after it.
    const registry = fakeRegistry(['s1'], (_state, attempt) => attempt > 1)
    const host = fakeHost({ registry, services: {} })
    await restoreArchived(host.ctx, 's1')
    expect(registry.archivedSessionIds).toEqual([])
    expect(registry.writes).toHaveLength(2)
  })

  it('fails loudly when the archive set keeps changing', async () => {
    const registry = fakeRegistry(['s1'], () => false)
    const host = fakeHost({ registry, services: {} })
    await expect(restoreArchived(host.ctx, 's1')).rejects.toMatchObject({ code: 'conflict' })
  })

  it('refuses an id that is not archived', async () => {
    const host = fakeHost({ registry: fakeRegistry([]), services: {} })
    await expect(restoreArchived(host.ctx, 'nope')).rejects.toMatchObject({ code: 'not-archived' })
  })
})

describe('transcriptMessageOf', () => {
  const callNames = new Map<string, string>([['call-1', 'read_file']])

  it('maps a user message', () => {
    expect(transcriptMessageOf({ type: 'user/message', seq: 1, time: 10, data: { content: [{ type: 'text', text: 'hi' }] } }, callNames))
      .toEqual({ kind: 'user', seq: 1, time: 10, text: 'hi' })
  })

  it('maps assistant text plus tool calls', () => {
    const row = transcriptMessageOf({
      type: 'assistant/message',
      seq: 2,
      time: 20,
      data: { message: { content: [{ type: 'text', text: 'thinking' }, { type: 'tool-call', id: 'c', name: 'read_file', arguments: '{"p":1}' }] } },
    }, callNames)
    expect(row?.kind).toBe('assistant')
    expect(row?.text).toBe('thinking')
    expect(row?.toolCalls).toEqual([{ name: 'read_file', inputText: '{"p":1}' }])
  })

  it('resolves a tool result name through the tool/call map and flags errors', () => {
    const row = transcriptMessageOf({
      type: 'tool/result',
      seq: 3,
      time: 30,
      data: { message: { content: [{ type: 'tool-result', toolCallId: 'call-1', content: 'boom', isError: true }] } },
    }, callNames)
    expect(row).toMatchObject({ kind: 'tool', toolName: 'read_file', text: 'boom', isError: true })
  })

  it('ignores boundary events', () => {
    expect(transcriptMessageOf({ type: 'turn/start', seq: 0, time: 0, data: {} }, callNames)).toBeUndefined()
  })
})

describe('JSONL export', () => {
  function exportEvents(events: unknown[]) {
    const { ctx } = fakeHost({
      registry: fakeRegistry(['s1']),
      services: { sessionQuery: batchQuery({}, events) },
    })
    return callApi(ctx, 'export', { sessionId: 's1', format: 'jsonl' })
  }

  const first = { type: 'user/message', seq: 1, time: 10, data: { content: 'first\nline' } }

  it('reports an error instead of replacing an unserializable event payload with null', async () => {
    const result = await exportEvents([first, { type: 'tool/result', seq: 2, time: 20, data: { value: 1n } }])
    expect(result).toMatchObject({ ok: false, error: { code: 'export-failed' } })
  })

  it('preserves every serializable event in order, including null payloads', async () => {
    const events = [first, { type: 'turn/end', seq: 2, time: 20, data: null }]
    expect(await exportEvents(events)).toMatchObject({
      ok: true,
      value: { content: events.map(event => JSON.stringify(event)).join('\n') },
    })
  })
})

describe('exportCopyFor', () => {
  it('follows the reported locale', () => {
    expect(exportCopyFor('zh-CN').user).toBe('用户')
    expect(exportCopyFor('en-US').user).toBe('User')
    expect(exportCopyFor(undefined).user).toBe('User')
    expect(exportCopyFor(123).user).toBe('User')
  })
})
