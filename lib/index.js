// src/host/fence.ts
function header(headers, name2) {
  const bag = headers;
  if (typeof bag.get === "function") {
    const value2 = bag.get(name2);
    return typeof value2 === "string" ? value2 : void 0;
  }
  const value = bag[name2];
  return typeof value === "string" ? value : void 0;
}
function parseAuthority(authority) {
  try {
    return new URL(`http://${authority}`);
  } catch {
    return void 0;
  }
}
function isLoopbackHostname(hostname) {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  const parts = hostname.split(".");
  return parts.length === 4 && parts[0] === "127" && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}
function canonicalAuthority(entry, entryUrl) {
  const port = entryUrl.port !== "" ? entryUrl.port : new URL(`https://${entry}`).port;
  return port === "" ? entryUrl.hostname : `${entryUrl.hostname}:${port}`;
}
function isTrustedAuthority(hostUrl, trustedHosts) {
  return trustedHosts.some((entry) => {
    const entryUrl = parseAuthority(entry);
    if (entryUrl === void 0) return false;
    return canonicalAuthority(entry, entryUrl) === entryUrl.hostname ? entryUrl.hostname === hostUrl.hostname : entryUrl.host === hostUrl.host;
  });
}
function isTrustedApiRequest(request, trustedHosts) {
  const host = header(request.headers, "host");
  if (host === void 0 || host === "") return false;
  const hostUrl = parseAuthority(host);
  if (hostUrl === void 0) return false;
  if (!isLoopbackHostname(hostUrl.hostname) && !isTrustedAuthority(hostUrl, trustedHosts)) return false;
  if (header(request.headers, "sec-fetch-site") === "cross-site") return false;
  const origin = header(request.headers, "origin");
  if (origin === void 0) return true;
  try {
    return new URL(origin).host === hostUrl.host;
  } catch {
    return false;
  }
}

// src/host/api.ts
import { basename, dirname } from "node:path";
import { rm } from "node:fs/promises";
var ArchiveApiError = class extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
  code;
};
var MAX_TRANSCRIPT_EVENTS = 400;
var MAX_TEXT_CHARS = 8e3;
var MAX_TOOL_INPUT_CHARS = 400;
var MAX_ARCHIVE_WRITE_ATTEMPTS = 5;
function capText(value, max = MAX_TEXT_CHARS) {
  if (typeof value !== "string") return "";
  return value.length > max ? `${value.slice(0, max)}\u2026` : value;
}
function blockText(block) {
  if (block === null || typeof block !== "object") return "";
  const record = block;
  const type = record.type;
  if ((type === "text" || type === "markdown" || type === "reasoning" || type === "context") && typeof record.text === "string") {
    return record.text;
  }
  return "";
}
function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(blockText).filter((text) => text !== "").join("\n");
}
function toolCallsOf(content, callNames) {
  if (!Array.isArray(content)) return [];
  const calls = [];
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const record = block;
    if (record.type !== "tool-call") continue;
    const name2 = typeof record.name === "string" ? record.name : "tool";
    if (typeof record.id === "string" && record.id !== "") callNames.set(record.id, name2);
    const argumentsRaw = typeof record.arguments === "string" ? record.arguments : "";
    calls.push({ name: name2, inputText: capText(argumentsRaw, MAX_TOOL_INPUT_CHARS) });
  }
  return calls;
}
function toolCallIdOf(data) {
  const content = data.content;
  if (!Array.isArray(content)) return void 0;
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const record = block;
    if (record.type === "tool-result" && typeof record.toolCallId === "string") return record.toolCallId;
  }
  return void 0;
}
function toolResultIsError(data) {
  const content = data.content;
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const record = block;
    if (record.type === "tool-result" && record.isError === true) return true;
  }
  return false;
}
function toolResultText(data) {
  const content = data.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block === null || typeof block !== "object") continue;
      const record = block;
      if (record.type !== "tool-result") continue;
      if (typeof record.content === "string") return record.content;
      if (Array.isArray(record.content)) return contentText(record.content);
      if (record.content !== void 0) {
        try {
          return JSON.stringify(record.content);
        } catch {
          return "";
        }
      }
    }
    const text = contentText(content);
    if (text !== "") return text;
  }
  try {
    return JSON.stringify(content);
  } catch {
    return "";
  }
}
function transcriptMessageOf(event, callNames) {
  const data = event.data ?? {};
  if (event.type === "user/message") {
    return { kind: "user", seq: event.seq, time: event.time, text: contentText(data.content) };
  }
  if (event.type === "assistant/message") {
    const message = data.message ?? {};
    return {
      kind: "assistant",
      seq: event.seq,
      time: event.time,
      text: contentText(message.content),
      toolCalls: toolCallsOf(message.content, callNames)
    };
  }
  if (event.type === "tool/result") {
    const message = data.message ?? data;
    const callId = toolCallIdOf(message);
    const toolName = callId === void 0 ? void 0 : callNames.get(callId);
    return {
      kind: "tool",
      seq: event.seq,
      time: event.time,
      text: capText(toolResultText(message)),
      toolName,
      isError: toolResultIsError(message) || data.error !== void 0
    };
  }
  return void 0;
}
function collectToolCallNames(event, callNames) {
  if (event.type !== "tool/call") return;
  const data = event.data ?? {};
  if (typeof data.callId === "string" && typeof data.name === "string") {
    callNames.set(data.callId, data.name);
  }
}
function foldOpenTurn(events) {
  if (events === void 0 || events.length === 0) return false;
  for (let index = events.length - 1; index >= 0; index--) {
    const type = events[index].type;
    if (type === "turn/end" || type === "session/end-seed") return false;
    if (type === "turn/start") return true;
  }
  return false;
}
function sessionHasOpenTurn(session, boundary) {
  if (session === void 0) return false;
  if (boundary !== void 0) return boundary.openTurnStartSeq !== null;
  if (typeof session.snapshotEvents === "function") return foldOpenTurn(session.snapshotEvents());
  return foldOpenTurn(session.events);
}
function turnBoundaryOf(ctx, session) {
  const projections = ctx.get("sessionProjections");
  if (typeof projections?.stateOf !== "function") return void 0;
  try {
    const state = projections.stateOf(session, "turnBoundary");
    return state !== void 0 && state !== null && typeof state.openTurnStartSeq !== "undefined" ? state : void 0;
  } catch {
    return void 0;
  }
}
function headerOfEntry(entry) {
  if (entry === null || typeof entry !== "object") return void 0;
  const record = entry;
  const candidate = record.header ?? record;
  if (candidate === null || typeof candidate !== "object") return void 0;
  return typeof candidate.id === "string" && candidate.id !== "" ? candidate : void 0;
}
async function loadPersistedHeaders(ctx, persistence) {
  const headers = /* @__PURE__ */ new Map();
  if (persistence === void 0) return headers;
  try {
    for (const entry of await persistence.list()) {
      const header2 = headerOfEntry(entry);
      if (header2 !== void 0) headers.set(header2.id, header2);
    }
  } catch (error) {
    ctx.logger.warn(`[dsh-session-admin] persistence list failed: ${String(error)}`);
  }
  return headers;
}
async function readTitles(ctx, query, sessionIds) {
  const titles = /* @__PURE__ */ new Map();
  if (query === void 0 || sessionIds.length === 0) return titles;
  if (typeof query.readTitleSnapshots === "function") {
    try {
      const results = await query.readTitleSnapshots(sessionIds);
      for (const result of results) {
        if (result.status === "fulfilled") {
          titles.set(String(result.sessionId), result.value.title?.title ?? null);
        } else {
          titles.set(String(result.sessionId), null);
          ctx.logger.warn(`[dsh-session-admin] title read failed for ${String(result.sessionId)}: ${String(result.reason)}`);
        }
      }
      return titles;
    } catch (error) {
      ctx.logger.warn(`[dsh-session-admin] batch title read failed, falling back to per-session reads: ${String(error)}`);
    }
  }
  for (const id of sessionIds) {
    try {
      titles.set(id, (await query.readTitle(id))?.title ?? null);
    } catch (error) {
      titles.set(id, null);
      ctx.logger.warn(`[dsh-session-admin] title read failed for ${id}: ${String(error)}`);
    }
  }
  return titles;
}
async function listArchived(ctx) {
  const archived = ctx.workspaceRegistry.archivedSessionIds.map((id) => String(id));
  const sessions = ctx.get("sessions");
  const persistence = ctx.get("sessionPersistence");
  const query = ctx.get("sessionQuery");
  const headers = await loadPersistedHeaders(ctx, persistence);
  for (const id of archived) {
    const live = sessions?.get(id);
    if (live !== void 0) headers.set(id, live.header);
  }
  const known = archived.filter((id) => headers.has(id));
  const titles = await readTitles(ctx, query, known);
  const items = [];
  for (const id of known) {
    const header2 = headers.get(id);
    const live = sessions?.get(id);
    const title = titles.get(id) ?? null;
    const running = live !== void 0 && sessionHasOpenTurn(live, turnBoundaryOf(ctx, live));
    const cwd = header2.cwd ?? null;
    const cwdBase = cwd === null ? "" : basename(cwd.replace(/[\\/]+$/, "")) || cwd;
    items.push({
      sessionId: id,
      title,
      displayTitle: title ?? (cwdBase !== "" ? cwdBase : id),
      createdAt: header2.createdAt,
      cwd,
      live: running
    });
  }
  items.sort((a, b) => b.createdAt - a.createdAt);
  return items;
}
async function readTranscript(ctx, sessionId) {
  const query = ctx.get("sessionQuery");
  if (query === void 0) {
    throw new ArchiveApiError("unavailable", "this deployment does not mount the session query service");
  }
  if (!ctx.workspaceRegistry.archivedSessionIds.some((id) => String(id) === sessionId)) {
    throw new ArchiveApiError("not-archived", "this session is not in the archive");
  }
  const surface = await query.readSurface(sessionId);
  const truncated = surface.events.length > MAX_TRANSCRIPT_EVENTS;
  const callNames = /* @__PURE__ */ new Map();
  for (const event of surface.events) collectToolCallNames(event, callNames);
  const rows = [];
  for (const event of surface.events.slice(-MAX_TRANSCRIPT_EVENTS)) {
    const message = transcriptMessageOf(event, callNames);
    if (message !== void 0) rows.push(message);
  }
  let title = null;
  try {
    title = (await query.readTitle(sessionId))?.title ?? null;
  } catch {
    title = null;
  }
  return {
    sessionId,
    title,
    createdAt: surface.session.createdAt,
    cwd: surface.session.cwd ?? null,
    messages: rows,
    truncated
  };
}
var registryWriteTails = /* @__PURE__ */ new WeakMap();
function serializeRegistryWrite(registry, operation) {
  const tail = registryWriteTails.get(registry) ?? Promise.resolve();
  const run = tail.then(operation, operation);
  registryWriteTails.set(registry, run.then(() => void 0, () => void 0));
  return run;
}
async function removeFromArchiveSet(ctx, sessionId) {
  const registry = ctx.workspaceRegistry;
  await serializeRegistryWrite(registry, async () => {
    for (let attempt = 0; attempt < MAX_ARCHIVE_WRITE_ATTEMPTS; attempt += 1) {
      const state = registry.requireState();
      const current = state.archivedSessionIds;
      if (!current.some((id) => String(id) === sessionId)) return;
      await registry.setState({
        ...state,
        archivedSessionIds: current.filter((id) => String(id) !== sessionId)
      });
      if (!registry.requireState().archivedSessionIds.some((id) => String(id) === sessionId)) return;
    }
    throw new ArchiveApiError("conflict", "the archive list kept changing under this operation; please retry");
  });
}
async function restoreArchived(ctx, sessionId) {
  if (!ctx.workspaceRegistry.archivedSessionIds.some((id) => String(id) === sessionId)) {
    throw new ArchiveApiError("not-archived", "this session is not in the archive");
  }
  await removeFromArchiveSet(ctx, sessionId);
  return listArchived(ctx);
}
var EXPORT_COPY = {
  zh: {
    user: "\u7528\u6237",
    assistant: "\u52A9\u624B",
    toolCall: "\u8C03\u7528\u5DE5\u5177",
    toolResult: "\u5DE5\u5177\u7ED3\u679C",
    toolError: "\u5931\u8D25",
    noOutput: "\uFF08\u65E0\u6587\u672C\u8F93\u51FA\uFF09"
  },
  en: {
    user: "User",
    assistant: "Assistant",
    toolCall: "Call tool",
    toolResult: "Tool result",
    toolError: "error",
    noOutput: "(no text output)"
  }
};
function exportCopyFor(locale) {
  return typeof locale === "string" && locale.toLowerCase().startsWith("zh") ? EXPORT_COPY.zh : EXPORT_COPY.en;
}
async function exportSession(ctx, sessionId, format, locale) {
  const query = ctx.get("sessionQuery");
  if (query === void 0) {
    throw new ArchiveApiError("unavailable", "this deployment does not mount the session query service");
  }
  if (!ctx.workspaceRegistry.archivedSessionIds.some((id) => String(id) === sessionId)) {
    throw new ArchiveApiError("not-archived", "this session is not in the archive");
  }
  let title = null;
  try {
    title = (await query.readTitle(sessionId))?.title ?? null;
  } catch {
    title = null;
  }
  if (format === "jsonl") {
    const log = await query.readSession(sessionId);
    const lines2 = [];
    for (const event of log.events) {
      try {
        lines2.push(JSON.stringify(event));
      } catch {
        throw new ArchiveApiError("export-failed", "a session event could not be serialized without loss");
      }
    }
    return {
      filename: `${sessionId}.jsonl`,
      contentType: "application/x-ndjson",
      content: lines2.join("\n")
    };
  }
  const copy = exportCopyFor(locale);
  const surface = await query.readSurface(sessionId);
  const callNames = /* @__PURE__ */ new Map();
  for (const event of surface.events) collectToolCallNames(event, callNames);
  const date = new Date(surface.session.createdAt);
  const pad = (value) => String(value).padStart(2, "0");
  const lines = [];
  lines.push(`# ${title ?? sessionId}`);
  lines.push("");
  lines.push(`- Session: \`${sessionId}\``);
  lines.push(`- Created: ${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`);
  if (surface.session.cwd !== void 0) lines.push(`- Cwd: \`${surface.session.cwd}\``);
  lines.push("");
  for (const event of surface.events) {
    const message = transcriptMessageOf(event, callNames);
    if (message === void 0) continue;
    if (message.kind === "user") {
      lines.push(`## ${copy.user}`);
      lines.push(message.text);
    } else if (message.kind === "assistant") {
      lines.push(`## ${copy.assistant}`);
      if (message.text !== "") lines.push(message.text);
      for (const call of message.toolCalls ?? []) {
        lines.push(`> ${copy.toolCall}: **${call.name}** ${call.inputText !== "" ? `\`${call.inputText}\`` : ""}`);
      }
    } else {
      lines.push(`## ${copy.toolResult}${message.toolName !== void 0 ? ` \xB7 ${message.toolName}` : ""}${message.isError === true ? ` \xB7 ${copy.toolError}` : ""}`);
      lines.push(message.text === "" ? `_${copy.noOutput}_` : message.text);
    }
    lines.push("");
  }
  return {
    filename: `${title ?? sessionId}.md`,
    contentType: "text/markdown; charset=utf-8",
    content: lines.join("\n")
  };
}
var CANONICAL_LOG_BASENAME = /^session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.zstd)?$/;
function encodeSessionSegment(raw) {
  if (raw === ".") return "~002E";
  if (raw === "..") return "~002E~002E";
  let out = "";
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    const char = String.fromCharCode(code);
    if (char !== "~" && /^[A-Za-z0-9._-]$/.test(char)) out += char;
    else out += `~${code.toString(16).toUpperCase().padStart(4, "0")}`;
  }
  return out;
}
function assertSafeSessionArtifact(location, sessionId) {
  const file = basename(location.path);
  const dir = dirname(location.path);
  const dirName = basename(dir);
  if (!CANONICAL_LOG_BASENAME.test(file)) {
    throw new ArchiveApiError("unsafe-path", `refusing to delete a non-session artifact (${file})`);
  }
  if (dirName !== sessionId && dirName !== encodeSessionSegment(sessionId)) {
    throw new ArchiveApiError("unsafe-path", "the resolved session directory does not belong to this session");
  }
  if (dir === dirname(dir)) {
    throw new ArchiveApiError("unsafe-path", "the resolved artifact path has no session directory");
  }
  return dir;
}
async function detachIdleLiveSession(ctx, sessions, sessionId) {
  try {
    const internals = sessions;
    const entry = internals.store?.get(sessionId);
    if (entry === void 0) return;
    if (entry.id !== sessionId) return;
    const detach = entry.detach;
    if (typeof detach === "function") {
      detach();
      return;
    }
    if (typeof internals.detachEntered === "function") {
      internals.detachEntered(entry);
      return;
    }
    ctx.logger.warn(`[dsh-session-admin] no detach path for idle live session ${sessionId}; deleting its artifact only`);
  } catch (error) {
    ctx.logger.warn(`[dsh-session-admin] failed to detach idle live session ${sessionId}: ${String(error)}`);
  }
}
async function deleteArchived(ctx, sessionId) {
  if (!ctx.workspaceRegistry.archivedSessionIds.some((id) => String(id) === sessionId)) {
    throw new ArchiveApiError("not-archived", "only archived chats can be permanently deleted");
  }
  const sessions = ctx.get("sessions");
  const live = sessions?.get(sessionId);
  if (live !== void 0) {
    if (sessionHasOpenTurn(live, turnBoundaryOf(ctx, live))) {
      throw new ArchiveApiError("session-active", "this session is currently running \u2014 wait for it to finish before deleting");
    }
    await detachIdleLiveSession(ctx, sessions, sessionId);
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  const persistence = ctx.get("sessionPersistence");
  const meta = (await loadPersistedHeaders(ctx, persistence)).get(sessionId);
  if (meta !== void 0) {
    if (typeof persistence?.locate !== "function") {
      throw new ArchiveApiError(
        "unavailable",
        "this session backend exposes no per-session artifact path; permanent deletion is unavailable"
      );
    }
    const location = persistence.locate(meta);
    if (location === void 0) {
      throw new ArchiveApiError("unsupported-backend", "the active session backend exposes no per-session artifact to delete");
    }
    if (location.kind === "jsonl") {
      await rm(assertSafeSessionArtifact(location, sessionId), { recursive: true, force: true });
    } else {
      throw new ArchiveApiError("unsupported-backend", `deleting ${location.kind} artifacts is not supported`);
    }
  }
  try {
    for (const workspace of ctx.workspaceRegistry.list()) {
      if (workspace.sessionIds.some((id) => String(id) === sessionId)) {
        await workspace.detachSession(sessionId);
      }
    }
  } catch (error) {
    ctx.logger.warn(`[dsh-session-admin] workspace account cleanup failed for ${sessionId}: ${String(error)}`);
  }
  try {
    const cacheDomain = ctx.get("storageDomain")?.get("session_projcache");
    const cacheTable = cacheDomain?.table("sessions");
    if (cacheTable !== void 0) await cacheTable.delete(sessionId);
  } catch (error) {
    ctx.logger.warn(`[dsh-session-admin] projection cache cleanup failed for ${sessionId}: ${String(error)}`);
  }
  await removeFromArchiveSet(ctx, sessionId);
  return listArchived(ctx);
}
function requireSessionId(payload) {
  const sessionId = payload.sessionId;
  if (typeof sessionId !== "string" || sessionId === "") {
    throw new ArchiveApiError("bad-request", "sessionId is required");
  }
  return sessionId;
}
async function callApi(ctx, method, payload) {
  try {
    if (method === "list") {
      return { ok: true, value: { items: await listArchived(ctx) } };
    }
    if (method === "read") {
      return { ok: true, value: await readTranscript(ctx, requireSessionId(payload)) };
    }
    if (method === "restore") {
      return { ok: true, value: { items: await restoreArchived(ctx, requireSessionId(payload)) } };
    }
    if (method === "export") {
      const sessionId = requireSessionId(payload);
      const format = payload.format === "jsonl" ? "jsonl" : "markdown";
      return { ok: true, value: await exportSession(ctx, sessionId, format, payload.locale) };
    }
    if (method === "delete") {
      return { ok: true, value: { items: await deleteArchived(ctx, requireSessionId(payload)) } };
    }
    throw new ArchiveApiError("not-found", `unknown session-manager API method "${method}"`);
  } catch (error) {
    if (error instanceof ArchiveApiError) {
      return { ok: false, error: { code: error.code, message: error.message } };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: { code: "internal", message } };
  }
}

// src/host/index.ts
var name = "dsh-session-admin";
var inject = ["webServer", "workspaceRegistry"];
var MAX_BODY_BYTES = 1 << 20;
async function readJsonBody(req) {
  const declared = req.headers["content-length"];
  const declaredLength = typeof declared === "string" ? Number(declared) : Number.NaN;
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) return { ok: false, reason: "too-large" };
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_BODY_BYTES) return { ok: false, reason: "too-large" };
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return { ok: true, value: {} };
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? { ok: true, value: parsed } : { ok: false, reason: "malformed" };
  } catch {
    return { ok: false, reason: "malformed" };
  }
}
function statusForCode(code) {
  if (code === "not-found") return 404;
  if (code === "forbidden") return 403;
  if (code === "session-active" || code === "conflict" || code === "not-archived") return 409;
  if (code === "unavailable" || code === "unsupported-backend") return 501;
  return 400;
}
function writeJson(res, status, body) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    // Session data is per-user and per-moment: never cached by any layer.
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  res.end(JSON.stringify(body));
}
function writeError(res, status, code, message) {
  writeJson(res, status, { ok: false, error: { code, message } });
}
function apply(ctx) {
  const webRuntime = ctx.get("webRuntime");
  const trustedHosts = webRuntime?.trustedHosts ?? [];
  const fence = (req) => isTrustedApiRequest(req, trustedHosts);
  ctx.effect(() => ctx.webServer.register({
    kind: "prefix",
    path: "/session-manager/api",
    handler: async (req, res) => {
      if (!fence(req)) {
        writeError(res, 403, "forbidden", "forbidden");
        return;
      }
      if (req.method !== "POST") {
        writeError(res, 405, "method-error", "method not allowed");
        return;
      }
      const pathname = new URL(req.url ?? "/", "http://dsh.internal").pathname;
      const prefix = "/session-manager/api/";
      const method = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : void 0;
      if (method === void 0 || method === "" || method.includes("/")) {
        writeError(res, 404, "not-found", "unknown session-manager API method");
        return;
      }
      const body = await readJsonBody(req);
      if (!body.ok) {
        if (body.reason === "too-large") {
          writeError(res, 413, "too-large", `request body exceeds ${MAX_BODY_BYTES} bytes`);
        } else {
          writeError(res, 400, "bad-request", "request body must be a JSON object");
        }
        return;
      }
      const result = await callApi(ctx, method, body.value);
      if (result.ok) {
        writeJson(res, 200, result);
        return;
      }
      writeError(res, statusForCode(result.error.code), result.error.code, result.error.message);
    }
  }), "dsh-session-admin: /session-manager/api routes");
}
export {
  MAX_BODY_BYTES,
  apply,
  inject,
  name,
  readJsonBody,
  statusForCode
};
