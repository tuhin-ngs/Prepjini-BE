import crypto from 'crypto';
import { normalize } from '../content';

/**
 * What we embed for a question: normalised stem + the 4 normalised options, one per line
 * (AI-plan §4 item 2). The same text always gives the same vector, on every provider.
 */
export const embeddingText = (stem: string, options: readonly string[]) =>
  [normalize(stem), ...options.map((o) => normalize(o))].join('\n');

/**
 * Deterministic local embedding (FakeGenerator, and the Ollama fallback before
 * `ollama pull embeddinggemma`): hashed character trigrams → unit vector. Identical text gives
 * cosine 1, near-identical text stays high, unrelated text is low; no meaning, just shape.
 */
export const fakeEmbed = (text: string, dim: number): number[] => {
  const v = new Array<number>(dim).fill(0);
  const s = ` ${text.toLowerCase()} `;
  for (let i = 0; i + 3 <= s.length; i++) {
    const h = crypto
      .createHash('md5')
      .update(s.slice(i, i + 3))
      .digest();
    const idx = h.readUInt32LE(0) % dim;
    v[idx] += h[4] & 1 ? 1 : -1;
  }
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
};

/** Cosine similarity of two equal-length vectors (0 when either is all zeros). */
export const cosine = (a: readonly number[], b: readonly number[]) => {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
};

/** pgvector text form: '[0.1,0.2,…]'. */
export const toPgVector = (v: readonly number[]) => `[${v.join(',')}]`;
