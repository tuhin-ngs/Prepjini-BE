import { joinSegments, splitMath, type Segment } from './math';

/**
 * Strip raw HTML from md_katex_v1 text (spec §7.1: "Raw HTML is never allowed and is stripped
 * on save"). Applied to stems, options and explanations on every save, and to AI output.
 *
 * - Outside maths and inline code: removes HTML comments, <script>/<style> blocks with their
 *   content, and every other tag (keeping the text between tags).
 * - Maths and inline code are untouched, so `$a<b$` and `$x > y$` survive.
 * - Markdown (bold, lists, tables, links, images) is left as is; the renderer decides.
 * - NFC + trim. Idempotent: sanitizeMd(sanitizeMd(x)) === sanitizeMd(x).
 */
const COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const SCRIPT_OR_STYLE = /<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
const TAG = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g;

const stripHtml = (text: string): string => {
  let out = text;
  // repeat until stable, so nested leftovers like "<scr<script></script>ipt>" cannot reassemble
  for (let prev = ''; prev !== out;) {
    prev = out;
    out = out.replace(COMMENT, '').replace(SCRIPT_OR_STYLE, '').replace(TAG, '');
  }
  return out;
};

/** Strip HTML outside maths/code, then NFC + trim. Use on every stem/option/explanation before saving. */
export const sanitizeMd = (input: string): string => {
  const { segments } = splitMath(input.normalize('NFC'));
  const cleaned: Segment[] = segments.map((s) =>
    s.type === 'text' ? { ...s, value: stripHtml(s.value) } : s,
  );
  return joinSegments(cleaned).trim();
};
