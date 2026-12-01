/**
 * Content helpers for md_katex_v1 question text (spec §7.1, BE-plan §4 S1).
 * Built by the BE dev; used by the question bank and by the AI dev's static checks.
 * Import from here: `import { sanitizeMd, validateKatex, ... } from '../../content'`.
 */
export { splitMath, joinSegments, type Segment, type SplitResult } from './math';
export { sanitizeMd } from './sanitize';
export { validateKatex, type KatexError, type KatexResult } from './katex';
export { normalize } from './normalize';
export { contentHash } from './hash';
export { scriptRatio, devanagariRatio, type ScriptRatio } from './script';
