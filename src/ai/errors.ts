/**
 * Errors raised by AI providers. Every provider turns its own SDK/network errors into an
 * `AiError`, so the rest of the app only has to handle one error type.
 *
 * `kind` drives the retry policy (src/ai/retry.ts):
 * - transient: 429 / 5xx / timeout / connection → retried with backoff (the next try may work)
 * - schema:    response is not valid JSON or has the wrong shape → retried (US-2.2; models
 *              sometimes produce broken JSON, and a fresh try usually fixes it)
 * - blocked:   safety block → not retried (the same prompt would be blocked again);
 *              the caller marks the item failed
 * - fatal:     400 / bad config → not retried (retrying cannot fix a bad request or a missing key)
 *
 * Messages are for logs only; never show raw provider errors to users (spec §6.2).
 */
export type AiErrorKind = 'transient' | 'schema' | 'blocked' | 'fatal';

/** The single error type thrown by the AI layer. */
export class AiError extends Error {
  /**
   * @param kind    How the retry policy should treat this error (see AiErrorKind above).
   * @param message Log-only description; must not contain secrets or be shown to users.
   * @param status  HTTP status from the provider, when there was one (e.g. 429, 404).
   */
  constructor(
    public readonly kind: AiErrorKind,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'AiError';
  }
}

/**
 * Map an HTTP status to an error kind (spec §6.2: retry 429/5xx, never 400).
 * - undefined (no status, e.g. a network failure) → 'transient'
 * - 408 Request Timeout, 429 Too Many Requests, any 5xx → 'transient'
 * - everything else (400, 401, 403, 404, ...) → 'fatal'
 */
export const kindForStatus = (status: number | undefined): AiErrorKind =>
  status === undefined || status === 408 || status === 429 || status >= 500 ? 'transient' : 'fatal';
