/**
 * Host half of dsh-session-admin: the fenced /session-manager/api JSON routes
 * (list / read / restore / export / delete) over the shared workspace archive
 * set. Payload types are structural mirrors declared in `src/host/types.ts` and
 * intentionally not re-exported here.
 */
export declare const name = 'dsh-session-admin'
/** Host services required at activation (webServer, workspaceRegistry). */
export declare const inject: string[]
/** Maximum accepted JSON request body size, in bytes (413 above it). */
export declare const MAX_BODY_BYTES: number
/** Read and parse a bounded JSON request body. */
export declare function readJsonBody(req: unknown): Promise<
  { ok: true; value: Record<string, unknown> } | { ok: false; reason: 'too-large' | 'malformed' }
>
/** Map one business error code onto its HTTP status. */
export declare function statusForCode(code: string): number
/** Mount the fenced API routes (disposed with the fiber). */
export declare function apply(ctx: unknown): void
