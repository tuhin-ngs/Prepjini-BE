/**
 * Errors raised by AI providers. `kind` drives the retry policy (src/ai/retry.ts):
 * - transient: 429 / 5xx / timeout / connection → retried with backoff
 * - schema:    response is not valid JSON or has the wrong shape → retried (US-2.2)
 * - blocked:   safety block → not retried; the caller marks the item failed
 * - fatal:     400 / bad config → not retried
 * Messages are for logs only; never show raw provider errors to users (spec §6.2).
 */
export type AiErrorKind = 'transient' | 'schema' | 'blocked' | 'fatal';

export class AiError extends Error {
  constructor(
    public readonly kind: AiErrorKind,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'AiError';
  }
}

/** Map an HTTP status to an error kind (spec §6.2: retry 429/5xx, never 400). */
export const kindForStatus = (status: number | undefined): AiErrorKind =>
  status === undefined || status === 408 || status === 429 || status >= 500 ? 'transient' : 'fatal';
