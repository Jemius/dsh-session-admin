/**
 * The /session-manager JSON API: archived-chat listing, transcript reading,
 * restore, export, and permanent deletion. Every method returns the shared
 * wire envelope ({ok:true,value} | {ok:false,error:{code,message}}) and runs
 * inside the caller's route handler, which already applied the trust fence.
 *
 * Deletion contract (the harness has no persistence deletion API, so this
 * plugin performs the documented out-of-band maintenance):
 * - only ARCHIVED sessions are deletable from this surface,
 * - a session whose agent is actually RUNNING (an open, unfinished turn)
 *   refuses; an idle live session is retired from the in-memory store first,
 * - artifact removal happens BEFORE the durable workspace state changes, and
 *   the archive-set removal runs LAST — a failure anywhere earlier leaves the
 *   archive intact, so a broken delete can never resurrect the session,
 * - the workspace accounts, the projection cache row, and the archive-set id
 *   are all pruned so no stale reference survives the delete.
 *
 * HARNESS COMPATIBILITY (0.2.0). Three seams this file reads have moved or
 * were never public, and each is now handled by a shape adapter instead of an
 * assumed property, because a wrong assumption fails SILENTLY:
 * 1. `sessionPersistence.list()` returns `{header, revision}[]` snapshots, not
 *    `SessionHeader[]` — see {@link headerOfEntry}, which accepts both.
 * 2. A live `Session` has no `events` member; turn state comes from the public
 *    `snapshotEvents()` or the `turnBoundary` projection — see
 *    {@link sessionHasOpenTurn}.
 * 3. Session logs are generation-addressed (`session.v3.jsonl.zstd`) inside a
 *    directory named by the ENCODED session id, so the delete safety check
 *    validates the real naming instead of a stale `session.jsonl` inside a
 *    `session-<id>` directory — see {@link assertSafeSessionArtifact}.
 */
import { basename, dirname } from 'node:path'
import { rm } from 'node:fs/promises'
import type {
  ApiResult,
  ArchivedChatItem,
  ExportCopy,
  ExportValue,
  HostContext,
  LiveSessionLike,
  SessionHeaderLike,
  SessionLocationLike,
  SessionPersistenceLike,
  SessionQueryLike,
  SessionStoreInternalsLike,
  SessionStoreLike,
  SurfaceEventLike,
  TitleObservationResultLike,
  TranscriptMessage,
  TranscriptValue,
} from './types.ts'

/** Business error with a wire code. */
export class ArchiveApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

/** Bounds: the viewer renders a bounded transcript, never a whole log. */
const MAX_TRANSCRIPT_EVENTS = 400
const MAX_TEXT_CHARS = 8000
const MAX_TOOL_INPUT_CHARS = 400

/**
 * Retries for the archive-set read-modify-write. The stock `archiveSession`
 * serializes through the registry's own operation queue while this plugin
 * cannot join it, so a concurrent archive can land between our read and our
 * write; verification plus a bounded retry absorbs that window.
 */
const MAX_ARCHIVE_WRITE_ATTEMPTS = 5

/* ── text helpers ──────────────────────────────────────────────────────── */

/** Cap a string for the wire; returns `''` for non-strings. */
function capText(value: unknown, max = MAX_TEXT_CHARS): string {
  if (typeof value !== 'string') return ''
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/** Extract the readable text of one content block (tolerant). */
function blockText(block: unknown): string {
  if (block === null || typeof block !== 'object') return ''
  const record = block as Record<string, unknown>
  const type = record.type
  if ((type === 'text' || type === 'markdown' || type === 'reasoning' || type === 'context') && typeof record.text === 'string') {
    return record.text
  }
  return ''
}

/** Join the readable text of a message's content blocks. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(blockText).filter(text => text !== '').join('\n')
}

/**
 * Tool-call chips of an assistant message. Real block shape:
 * `{ type: 'tool-call', id, name, arguments: string }` (the arguments are a
 * raw JSON string, not an object). Also fills the `callNames` map so the
 * matching tool/result row can show the tool name (tool-result blocks carry
 * no name of their own).
 */
function toolCallsOf(content: unknown, callNames: Map<string, string>): Array<{ name: string; inputText: string }> {
  if (!Array.isArray(content)) return []
  const calls: Array<{ name: string; inputText: string }> = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const record = block as Record<string, unknown>
    if (record.type !== 'tool-call') continue
    const name = typeof record.name === 'string' ? record.name : 'tool'
    if (typeof record.id === 'string' && record.id !== '') callNames.set(record.id, name)
    const argumentsRaw = typeof record.arguments === 'string' ? record.arguments : ''
    calls.push({ name, inputText: capText(argumentsRaw, MAX_TOOL_INPUT_CHARS) })
  }
  return calls
}

/** The tool-call id a tool/result message correlates with. */
function toolCallIdOf(data: Record<string, unknown>): string | undefined {
  const content = data.content
  if (!Array.isArray(content)) return undefined
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const record = block as Record<string, unknown>
    if (record.type === 'tool-result' && typeof record.toolCallId === 'string') return record.toolCallId
  }
  return undefined
}

/** Whether a tool/result message reports failure. */
function toolResultIsError(data: Record<string, unknown>): boolean {
  const content = data.content
  if (!Array.isArray(content)) return false
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const record = block as Record<string, unknown>
    if (record.type === 'tool-result' && record.isError === true) return true
  }
  return false
}

/**
 * Tool-result text. Real block shape: `{ type: 'tool-result', toolCallId,
 * content: ContentBlock[] | string, isError }` — descend into the nested
 * content blocks, then fall back to a JSON rendering.
 */
function toolResultText(data: Record<string, unknown>): string {
  const content = data.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      const record = block as Record<string, unknown>
      if (record.type !== 'tool-result') continue
      if (typeof record.content === 'string') return record.content
      if (Array.isArray(record.content)) return contentText(record.content)
      if (record.content !== undefined) {
        try {
          return JSON.stringify(record.content)
        } catch {
          return ''
        }
      }
    }
    const text = contentText(content)
    if (text !== '') return text
  }
  try {
    return JSON.stringify(content)
  } catch {
    return ''
  }
}

/* ── transcript mapping ────────────────────────────────────────────────── */

/** Map one surface event to a transcript row, or undefined for boundaries.
 *  Exported for unit tests.
 *  Event data shapes (dsh-session types): `user/message` carries the
 *  UserMessage directly; `assistant/message` and `tool/result` carry
 *  `{ turn, step, message }`; the log-only `tool/call` event is the
 *  authoritative callId→name source and is handled by the caller. */
export function transcriptMessageOf(
  event: SurfaceEventLike,
  callNames: Map<string, string>,
): TranscriptMessage | undefined {
  const data = event.data ?? {}
  if (event.type === 'user/message') {
    return { kind: 'user', seq: event.seq, time: event.time, text: contentText(data.content) }
  }
  if (event.type === 'assistant/message') {
    const message = (data.message ?? {}) as Record<string, unknown>
    return {
      kind: 'assistant',
      seq: event.seq,
      time: event.time,
      text: contentText(message.content),
      toolCalls: toolCallsOf(message.content, callNames),
    }
  }
  if (event.type === 'tool/result') {
    const message = (data.message ?? data) as Record<string, unknown>
    const callId = toolCallIdOf(message)
    const toolName = callId === undefined ? undefined : callNames.get(callId)
    return {
      kind: 'tool',
      seq: event.seq,
      time: event.time,
      text: capText(toolResultText(message)),
      toolName,
      isError: toolResultIsError(message) || (data.error !== undefined),
    }
  }
  return undefined
}

/** Fold the log-only `tool/call` events into the callId→name map. */
export function collectToolCallNames(event: SurfaceEventLike, callNames: Map<string, string>): void {
  if (event.type !== 'tool/call') return
  const data = event.data ?? {}
  if (typeof data.callId === 'string' && typeof data.name === 'string') {
    callNames.set(data.callId, data.name)
  }
}

/* ── live-session turn state ───────────────────────────────────────────── */

/** Fold a session's event log into "is a turn still open?" (true = running). */
function foldOpenTurn(events: readonly { type: string }[] | undefined): boolean {
  if (events === undefined || events.length === 0) return false
  for (let index = events.length - 1; index >= 0; index--) {
    const type = events[index].type
    if (type === 'turn/end' || type === 'session/end-seed') return false
    if (type === 'turn/start') return true
  }
  return false
}

/** The `turnBoundary` projection slice, when the mounted composition has it. */
export interface TurnBoundaryLike {
  openTurnStartSeq: number | null
}

/**
 * Whether a live session has an OPEN turn — the only state that means the
 * session is genuinely in use (its agent is executing). A session that was
 * merely opened/archived is idle.
 *
 * Reads, in order of preference:
 * 1. the `turnBoundary` projection (the harness's own authority for this
 *    question; `@deepseek-ai/dsh-agent-loop` mounts it in dsh-base),
 * 2. the session's PUBLIC `snapshotEvents()` log snapshot,
 * 3. a plain `events` member (tolerated for forward compatibility only).
 *
 * A previous revision read `session.events`, which no live `Session` exposes at
 * this harness revision, so the running guard silently never fired.
 *
 * @param session - the live session, when one is loaded.
 * @param boundary - its `turnBoundary` projection state, when available.
 * @returns true when the newest turn boundary is an unmatched `turn/start`.
 */
export function sessionHasOpenTurn(
  session: LiveSessionLike | undefined,
  boundary?: TurnBoundaryLike | undefined,
): boolean {
  if (session === undefined) return false
  if (boundary !== undefined) return boundary.openTurnStartSeq !== null
  if (typeof session.snapshotEvents === 'function') return foldOpenTurn(session.snapshotEvents())
  return foldOpenTurn(session.events)
}

/** The projection state for one live session, when the service is mounted. */
function turnBoundaryOf(ctx: HostContext, session: LiveSessionLike): TurnBoundaryLike | undefined {
  const projections = ctx.get('sessionProjections') as
    | { stateOf?(session: unknown, key: string): unknown }
    | undefined
  if (typeof projections?.stateOf !== 'function') return undefined
  try {
    const state = projections.stateOf(session, 'turnBoundary') as TurnBoundaryLike | undefined
    return state !== undefined && state !== null && typeof state.openTurnStartSeq !== 'undefined' ? state : undefined
  } catch {
    return undefined
  }
}

/* ── persistence + title seams ─────────────────────────────────────────── */

/**
 * Read one `sessionPersistence.list()` row as a header.
 *
 * The harness returns `{ header, revision, sizeBytes }` snapshots; this plugin
 * was written against the older bare-header array. Accepting BOTH keeps the
 * archive view working across that change instead of silently emptying it.
 *
 * @param entry - one listed row, of either shape.
 * @returns the header, or undefined when no usable id is present.
 */
export function headerOfEntry(entry: unknown): SessionHeaderLike | undefined {
  if (entry === null || typeof entry !== 'object') return undefined
  const record = entry as Record<string, unknown>
  const candidate = (record.header ?? record) as Record<string, unknown> | null
  if (candidate === null || typeof candidate !== 'object') return undefined
  return typeof candidate.id === 'string' && candidate.id !== ''
    ? candidate as unknown as SessionHeaderLike
    : undefined
}

/** Load every persisted header by id, tolerating either list() shape. */
async function loadPersistedHeaders(
  ctx: HostContext,
  persistence: SessionPersistenceLike | undefined,
): Promise<Map<string, SessionHeaderLike>> {
  const headers = new Map<string, SessionHeaderLike>()
  if (persistence === undefined) return headers
  try {
    for (const entry of await persistence.list()) {
      const header = headerOfEntry(entry)
      if (header !== undefined) headers.set(header.id, header)
    }
  } catch (error) {
    ctx.logger.warn(`[dsh-session-admin] persistence list failed: ${String(error)}`)
  }
  return headers
}

/**
 * Fold the latest title of every requested session. Uses the batch
 * `readTitleSnapshots` (one corpus observation for the whole set) when the
 * mounted query engine provides it, and falls back to per-id reads.
 */
async function readTitles(
  ctx: HostContext,
  query: SessionQueryLike | undefined,
  sessionIds: readonly string[],
): Promise<Map<string, string | null>> {
  const titles = new Map<string, string | null>()
  if (query === undefined || sessionIds.length === 0) return titles
  if (typeof query.readTitleSnapshots === 'function') {
    try {
      const results: TitleObservationResultLike[] = await query.readTitleSnapshots(sessionIds)
      for (const result of results) {
        if (result.status === 'fulfilled') {
          titles.set(String(result.sessionId), result.value.title?.title ?? null)
        } else {
          titles.set(String(result.sessionId), null)
          ctx.logger.warn(`[dsh-session-admin] title read failed for ${String(result.sessionId)}: ${String(result.reason)}`)
        }
      }
      return titles
    } catch (error) {
      ctx.logger.warn(`[dsh-session-admin] batch title read failed, falling back to per-session reads: ${String(error)}`)
    }
  }
  for (const id of sessionIds) {
    try {
      titles.set(id, (await query.readTitle(id))?.title ?? null)
    } catch (error) {
      titles.set(id, null)
      ctx.logger.warn(`[dsh-session-admin] title read failed for ${id}: ${String(error)}`)
    }
  }
  return titles
}

/* ── archive listing ───────────────────────────────────────────────────── */

/** Resolve the archived list from the registry's archive set, newest first.
 *  The `live` flag means the agent is genuinely RUNNING (open turn) — a
 *  session merely present in memory is idle and shows no status. */
export async function listArchived(ctx: HostContext): Promise<ArchivedChatItem[]> {
  const archived = ctx.workspaceRegistry.archivedSessionIds.map(id => String(id))
  const sessions = ctx.get('sessions') as SessionStoreLike | undefined
  const persistence = ctx.get('sessionPersistence') as SessionPersistenceLike | undefined
  const query = ctx.get('sessionQuery') as SessionQueryLike | undefined

  const headers = await loadPersistedHeaders(ctx, persistence)
  for (const id of archived) {
    const live = sessions?.get(id)
    if (live !== undefined) headers.set(id, live.header)
  }

  // A deleted (or unknown) id is pruned from the view rather than listed blank.
  const known = archived.filter(id => headers.has(id))
  const titles = await readTitles(ctx, query, known)

  const items: ArchivedChatItem[] = []
  for (const id of known) {
    const header = headers.get(id) as SessionHeaderLike
    const live = sessions?.get(id)
    const title = titles.get(id) ?? null
    const running = live !== undefined && sessionHasOpenTurn(live, turnBoundaryOf(ctx, live))
    const cwd = header.cwd ?? null
    const cwdBase = cwd === null ? '' : (basename(cwd.replace(/[\\/]+$/, '')) || cwd)
    items.push({
      sessionId: id,
      title,
      displayTitle: title ?? (cwdBase !== '' ? cwdBase : id),
      createdAt: header.createdAt,
      cwd,
      live: running,
    })
  }
  items.sort((a, b) => b.createdAt - a.createdAt)
  return items
}

/** Read one session's current surface as viewer-ready transcript rows. */
export async function readTranscript(ctx: HostContext, sessionId: string): Promise<TranscriptValue> {
  const query = ctx.get('sessionQuery') as SessionQueryLike | undefined
  if (query === undefined) {
    throw new ArchiveApiError('unavailable', 'this deployment does not mount the session query service')
  }
  if (!ctx.workspaceRegistry.archivedSessionIds.some(id => String(id) === sessionId)) {
    throw new ArchiveApiError('not-archived', 'this session is not in the archive')
  }
  const surface = await query.readSurface(sessionId)
  const truncated = surface.events.length > MAX_TRANSCRIPT_EVENTS
  const callNames = new Map<string, string>()
  // Fold the whole log's tool/call events first so names resolve even when
  // the paired call sits outside the bounded viewer window.
  for (const event of surface.events) collectToolCallNames(event, callNames)
  const rows: TranscriptMessage[] = []
  for (const event of surface.events.slice(-MAX_TRANSCRIPT_EVENTS)) {
    const message = transcriptMessageOf(event, callNames)
    if (message !== undefined) rows.push(message)
  }
  let title: string | null = null
  try {
    title = (await query.readTitle(sessionId))?.title ?? null
  } catch {
    title = null
  }
  return {
    sessionId,
    title,
    createdAt: surface.session.createdAt,
    cwd: surface.session.cwd ?? null,
    messages: rows,
    truncated,
  }
}

/* ── archive-set mutation (the only unarchive path) ────────────────────── */

/**
 * Per-registry write chains. The plugin's own archive-set writes are serialized
 * so two concurrent restores cannot lose each other's update; the registry
 * instance is the key so separate compositions never share a chain.
 */
const registryWriteTails = new WeakMap<object, Promise<unknown>>()

/** Serialize one operation behind every earlier write for the same registry. */
function serializeRegistryWrite<T>(registry: object, operation: () => Promise<T>): Promise<T> {
  const tail = registryWriteTails.get(registry) ?? Promise.resolve()
  const run = tail.then(operation, operation)
  registryWriteTails.set(registry, run.then(() => undefined, () => undefined))
  return run
}

/**
 * Remove a session id from the durable archive set — the registry's own state
 * write path, so the domain write fans `host/archived-sessions-changed` to
 * every browser and the session returns to its workspace position.
 *
 * The harness exposes no public `unarchiveSession`, and the stock archive
 * action writes through the registry's internal operation queue that this
 * plugin cannot join, so the read-modify-write is (a) serialized against our
 * own writes and (b) verified after commit, retrying on a lost update.
 */
async function removeFromArchiveSet(ctx: HostContext, sessionId: string): Promise<void> {
  const registry = ctx.workspaceRegistry
  await serializeRegistryWrite(registry, async () => {
    for (let attempt = 0; attempt < MAX_ARCHIVE_WRITE_ATTEMPTS; attempt += 1) {
      const state = registry.requireState()
      const current = state.archivedSessionIds
      if (!current.some(id => String(id) === sessionId)) return
      await registry.setState({
        ...state,
        archivedSessionIds: current.filter(id => String(id) !== sessionId),
      })
      if (!registry.requireState().archivedSessionIds.some(id => String(id) === sessionId)) return
    }
    throw new ArchiveApiError('conflict', 'the archive list kept changing under this operation; please retry')
  })
}

/** Restore one archived session to its original workspace position. */
export async function restoreArchived(ctx: HostContext, sessionId: string): Promise<ArchivedChatItem[]> {
  if (!ctx.workspaceRegistry.archivedSessionIds.some(id => String(id) === sessionId)) {
    throw new ArchiveApiError('not-archived', 'this session is not in the archive')
  }
  await removeFromArchiveSet(ctx, sessionId)
  return listArchived(ctx)
}

/* ── export ────────────────────────────────────────────────────────────── */

/** Export copy for the locale the client reported (defaults to English). */
const EXPORT_COPY: Record<'zh' | 'en', ExportCopy> = {
  zh: {
    user: '用户',
    assistant: '助手',
    toolCall: '调用工具',
    toolResult: '工具结果',
    toolError: '失败',
    noOutput: '（无文本输出）',
  },
  en: {
    user: 'User',
    assistant: 'Assistant',
    toolCall: 'Call tool',
    toolResult: 'Tool result',
    toolError: 'error',
    noOutput: '(no text output)',
  },
}

/**
 * Select the export copy for one reported locale.
 * @param locale - the client's active locale id, e.g. `zh-CN` or `en`.
 * @returns the copy table to render headings with.
 */
export function exportCopyFor(locale: unknown): ExportCopy {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('zh') ? EXPORT_COPY.zh : EXPORT_COPY.en
}

/**
 * Build one export artifact for a session.
 * - `jsonl`: every raw log event, one JSON object per line (the durable event
 *   stream minus its storage encoding) — the COMPLETE log.
 * - `markdown`: a human-readable transcript of the current model surface
 *   (post-compaction), which is what the viewer shows.
 */
export async function exportSession(
  ctx: HostContext,
  sessionId: string,
  format: 'markdown' | 'jsonl',
  locale?: unknown,
): Promise<ExportValue> {
  const query = ctx.get('sessionQuery') as SessionQueryLike | undefined
  if (query === undefined) {
    throw new ArchiveApiError('unavailable', 'this deployment does not mount the session query service')
  }
  if (!ctx.workspaceRegistry.archivedSessionIds.some(id => String(id) === sessionId)) {
    throw new ArchiveApiError('not-archived', 'this session is not in the archive')
  }
  let title: string | null = null
  try {
    title = (await query.readTitle(sessionId))?.title ?? null
  } catch {
    title = null
  }

  if (format === 'jsonl') {
    const log = await query.readSession(sessionId)
    const lines: string[] = []
    for (const event of log.events) {
      try {
        lines.push(JSON.stringify(event))
      } catch {
        throw new ArchiveApiError('export-failed', 'a session event could not be serialized without loss')
      }
    }
    return {
      filename: `${sessionId}.jsonl`,
      contentType: 'application/x-ndjson',
      content: lines.join('\n'),
    }
  }

  const copy = exportCopyFor(locale)
  const surface = await query.readSurface(sessionId)
  const callNames = new Map<string, string>()
  for (const event of surface.events) collectToolCallNames(event, callNames)
  const date = new Date(surface.session.createdAt)
  const pad = (value: number): string => String(value).padStart(2, '0')
  const lines: string[] = []
  lines.push(`# ${title ?? sessionId}`)
  lines.push('')
  lines.push(`- Session: \`${sessionId}\``)
  lines.push(`- Created: ${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`)
  if (surface.session.cwd !== undefined) lines.push(`- Cwd: \`${surface.session.cwd}\``)
  lines.push('')
  for (const event of surface.events) {
    const message = transcriptMessageOf(event, callNames)
    if (message === undefined) continue
    if (message.kind === 'user') {
      lines.push(`## ${copy.user}`)
      lines.push(message.text)
    } else if (message.kind === 'assistant') {
      lines.push(`## ${copy.assistant}`)
      if (message.text !== '') lines.push(message.text)
      for (const call of message.toolCalls ?? []) {
        lines.push(`> ${copy.toolCall}: **${call.name}** ${call.inputText !== '' ? `\`${call.inputText}\`` : ''}`)
      }
    } else {
      lines.push(`## ${copy.toolResult}${message.toolName !== undefined ? ` · ${message.toolName}` : ''}${message.isError === true ? ` · ${copy.toolError}` : ''}`)
      lines.push(message.text === '' ? `_${copy.noOutput}_` : message.text)
    }
    lines.push('')
  }
  return {
    filename: `${title ?? sessionId}.md`,
    contentType: 'text/markdown; charset=utf-8',
    content: lines.join('\n'),
  }
}

/* ── permanent deletion ────────────────────────────────────────────────── */

/**
 * Canonical session-log basenames across every format generation and
 * compression mode: `session.jsonl`, `session.jsonl.zstd`, `session.v3.jsonl`,
 * `session.v3.jsonl.zstd` (mirror of `session-format/src/filename.ts:5` plus
 * the jsonl compression suffix).
 */
const CANONICAL_LOG_BASENAME = /^session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.zstd)?$/

/**
 * Encode a session id as the single path segment the jsonl backend uses for a
 * session directory (mirror of `session-persistence-jsonl/src/format.ts:198`).
 * Safe code units stay literal; every other unit becomes `~XXXX`.
 */
export function encodeSessionSegment(raw: string): string {
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    const char = String.fromCharCode(code)
    if (char !== '~' && /^[A-Za-z0-9._-]$/.test(char)) out += char
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/**
 * Validate one resolved artifact path before removing anything.
 *
 * The harness stores each session as `<root>/<project>/<encoded-id>/<log>` with
 * a GENERATION-ADDRESSED log name (`session.v3.jsonl.zstd`), so a check written
 * against `session.jsonl` inside a `session-<id>` directory rejects every real
 * session — which is how the previous revision turned permanent delete into a
 * guaranteed `unsafe-path` failure.
 *
 * @param location - the backend's own resolution for this session.
 * @param sessionId - the session the path must belong to.
 * @returns the session directory that may be removed.
 * @throws {ArchiveApiError} when the path is not a canonical session artifact.
 */
export function assertSafeSessionArtifact(location: SessionLocationLike, sessionId: string): string {
  const file = basename(location.path)
  const dir = dirname(location.path)
  const dirName = basename(dir)
  if (!CANONICAL_LOG_BASENAME.test(file)) {
    throw new ArchiveApiError('unsafe-path', `refusing to delete a non-session artifact (${file})`)
  }
  if (dirName !== sessionId && dirName !== encodeSessionSegment(sessionId)) {
    throw new ArchiveApiError('unsafe-path', 'the resolved session directory does not belong to this session')
  }
  if (dir === dirname(dir)) {
    throw new ArchiveApiError('unsafe-path', 'the resolved artifact path has no session directory')
  }
  return dir
}

/**
 * Retire an IDLE live session from the in-memory store, so deleting its
 * artifact cannot be undone by a later flush from the leftover object.
 * `session/disposed` lets the persistence coordinator drain and release its
 * per-id state. A failure only warns: the artifact removal below still runs.
 */
async function detachIdleLiveSession(ctx: HostContext, sessions: unknown, sessionId: string): Promise<void> {
  try {
    const internals = sessions as SessionStoreInternalsLike
    const entry = internals.store?.get(sessionId)
    if (entry === undefined) return
    if ((entry as { id?: unknown }).id !== sessionId) return
    // The entry's own public capability first; the store's private method only
    // as a fallback, since a future harness may hide it behind `#`-privacy.
    const detach = (entry as { detach?: () => void }).detach
    if (typeof detach === 'function') {
      detach()
      return
    }
    if (typeof internals.detachEntered === 'function') {
      internals.detachEntered(entry)
      return
    }
    ctx.logger.warn(`[dsh-session-admin] no detach path for idle live session ${sessionId}; deleting its artifact only`)
  } catch (error) {
    ctx.logger.warn(`[dsh-session-admin] failed to detach idle live session ${sessionId}: ${String(error)}`)
  }
}

/**
 * Permanently delete one archived session:
 *  1. refuse a session whose agent is RUNNING; retire an idle live session,
 *  2. remove the durable artifact (fail loud — nothing else changed yet),
 *  3. prune the workspace accounts (best-effort; missing headers self-heal),
 *  4. prune the projection-cache row (best-effort hygiene),
 *  5. remove the archive-set id LAST (only a fully successful delete does).
 */
export async function deleteArchived(ctx: HostContext, sessionId: string): Promise<ArchivedChatItem[]> {
  if (!ctx.workspaceRegistry.archivedSessionIds.some(id => String(id) === sessionId)) {
    throw new ArchiveApiError('not-archived', 'only archived chats can be permanently deleted')
  }
  const sessions = ctx.get('sessions') as SessionStoreLike | undefined
  const live = sessions?.get(sessionId)
  if (live !== undefined) {
    if (sessionHasOpenTurn(live, turnBoundaryOf(ctx, live))) {
      throw new ArchiveApiError('session-active', 'this session is currently running — wait for it to finish before deleting')
    }
    await detachIdleLiveSession(ctx, sessions, sessionId)
    // Let the persistence coordinator's session/disposed final drain settle
    // before removing the artifact it just flushed (idle sessions have no
    // pending events, so this is a short no-op pause).
    await new Promise(resolve => setTimeout(resolve, 60))
  }

  const persistence = ctx.get('sessionPersistence') as SessionPersistenceLike | undefined
  const meta = (await loadPersistedHeaders(ctx, persistence)).get(sessionId)
  if (meta !== undefined) {
    if (typeof persistence?.locate !== 'function') {
      throw new ArchiveApiError(
        'unavailable',
        'this session backend exposes no per-session artifact path; permanent deletion is unavailable',
      )
    }
    const location = persistence.locate(meta)
    if (location === undefined) {
      throw new ArchiveApiError('unsupported-backend', 'the active session backend exposes no per-session artifact to delete')
    }
    if (location.kind === 'jsonl') {
      await rm(assertSafeSessionArtifact(location, sessionId), { recursive: true, force: true })
    } else {
      throw new ArchiveApiError('unsupported-backend', `deleting ${location.kind} artifacts is not supported`)
    }
  }
  // Not persisted (e.g. a zero-event blank session): nothing on disk to remove.

  // Workspace accounting: detach the session from every workspace account
  // (the registry's sanctioned write path). Best-effort: a failure only
  // warns — the `sessionIds` projection already filters missing headers.
  try {
    for (const workspace of ctx.workspaceRegistry.list()) {
      if (workspace.sessionIds.some(id => String(id) === sessionId)) {
        await workspace.detachSession(sessionId)
      }
    }
  } catch (error) {
    ctx.logger.warn(`[dsh-session-admin] workspace account cleanup failed for ${sessionId}: ${String(error)}`)
  }

  // Projection-cache row cleanup (the platform has no prune path; rows are
  // never authoritative, so this is pure hygiene).
  try {
    const cacheDomain = ctx.get('storageDomain')?.get('session_projcache')
    const cacheTable = cacheDomain?.table('sessions')
    if (cacheTable !== undefined) await cacheTable.delete(sessionId)
  } catch (error) {
    ctx.logger.warn(`[dsh-session-admin] projection cache cleanup failed for ${sessionId}: ${String(error)}`)
  }

  // Archive-set removal LAST: every fallible step above has succeeded.
  await removeFromArchiveSet(ctx, sessionId)
  return listArchived(ctx)
}

/* ── dispatch ──────────────────────────────────────────────────────────── */

/** Read one required string field from a request payload. */
function requireSessionId(payload: Record<string, unknown>): string {
  const sessionId = payload.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new ArchiveApiError('bad-request', 'sessionId is required')
  }
  return sessionId
}

/** Route one method call through the API table. */
export async function callApi(ctx: HostContext, method: string, payload: Record<string, unknown>): Promise<ApiResult<unknown>> {
  try {
    if (method === 'list') {
      return { ok: true, value: { items: await listArchived(ctx) } }
    }
    if (method === 'read') {
      return { ok: true, value: await readTranscript(ctx, requireSessionId(payload)) }
    }
    if (method === 'restore') {
      return { ok: true, value: { items: await restoreArchived(ctx, requireSessionId(payload)) } }
    }
    if (method === 'export') {
      const sessionId = requireSessionId(payload)
      const format = payload.format === 'jsonl' ? 'jsonl' : 'markdown'
      return { ok: true, value: await exportSession(ctx, sessionId, format, payload.locale) }
    }
    if (method === 'delete') {
      return { ok: true, value: { items: await deleteArchived(ctx, requireSessionId(payload)) } }
    }
    throw new ArchiveApiError('not-found', `unknown session-manager API method "${method}"`)
  } catch (error) {
    if (error instanceof ArchiveApiError) {
      return { ok: false, error: { code: error.code, message: error.message } }
    }
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, error: { code: 'internal', message } }
  }
}
