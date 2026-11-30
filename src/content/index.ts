/**
 * Content helpers (BE-plan §4 S1, built by the BE dev, used by the AI dev):
 *   sanitizeMd, validateKatex, normalize, contentHash, devanagariRatio
 *
 * Only `normalize` is needed before S1; the rest land with the question bank module.
 */

/** NFC, trim, case-fold and collapse whitespace (spec §5 + §6.6). Used for dedupe and hashing. */
export const normalize = (text: string): string =>
  text.normalize('NFC').trim().toLocaleLowerCase('en').replace(/\s+/g, ' ');
