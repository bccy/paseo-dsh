/**
 * Forwards native DSH session IDs as `X-Session-Id` on outgoing `dsh-llm-pi-ai`
 * requests so session-aware gateways (such as Magpie recall ledgers and prompt-cache
 * affinity) can bind each conversation and subagent independently.
 *
 * Kept dependency-free so it can be unit-tested without DSH runtime packages.
 *
 * @module dsh-paseo-bridge/session-headers
 */

/** Safe HTTP header token for native DSH session IDs (excludes whitespace/control chars). */
export const SAFE_SESSION_HEADER_VALUE = /^[\x21-\x7e]{1,128}$/;

/** Placeholder session id used only to prewarm the shared process; never forwarded as a conversation id. */
export const PLACEHOLDER_SESSION_ID = '__paseo_shared_process__';

/**
 * Registers the `llm-pi-ai/request-headers` waterfall listener that adds `x-session-id`
 * from `request.sessionId` for primary conversation turns (`!request.purpose`) when present,
 * safe, non-placeholder, and not already set. Auxiliary calls (`compaction`, `session-title`, etc.)
 * are excluded so they are never bound into the main conversation's recall ledger or capture scope.
 */
export function registerSessionHeader(ctx) {
  return ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
    const purpose = typeof request?.purpose === 'string' ? request.purpose.trim() : '';
    const sid = typeof request?.sessionId === 'string' ? request.sessionId.trim() : '';
    if (
      !purpose &&
      sid &&
      sid !== PLACEHOLDER_SESSION_ID &&
      SAFE_SESSION_HEADER_VALUE.test(sid) &&
      headers &&
      typeof headers.has === 'function' &&
      typeof headers.set === 'function' &&
      !headers.has('x-session-id')
    ) {
      headers.set('x-session-id', sid);
    }
    return next();
  });
}
