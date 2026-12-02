import crypto from 'crypto';
import { normalize } from '../content';

/**
 * Embedding helpers (spec §6.6 near-duplicate detection, AI-plan §4 item 2).
 *
 * Embeddings turn a question into a vector of numbers; two questions whose vectors point in a
 * similar direction (high cosine similarity) are likely near-duplicates. The generation module
 * builds the text with embeddingText(), asks a provider to embed it, compares vectors with
 * cosine() (or in Postgres via pgvector, using toPgVector()), and flags anything above the
 * DEDUPE_SIMILARITY threshold.
 */

/**
 * What we embed for a question: normalised stem + the 4 normalised options, one per line
 * (AI-plan §4 item 2). The same text always gives the same vector, on every provider.
 * Normalising first (see src/content) means small differences like extra spaces or text case
 * do not change the vector.
 */
export const embeddingText = (stem: string, options: readonly string[]) =>
  [normalize(stem), ...options.map((o) => normalize(o))].join('\n');

/**
 * Deterministic local embedding (FakeGenerator, and the Ollama fallback before
 * `ollama pull embeddinggemma`): hashed character trigrams → unit vector. Identical text gives
 * cosine 1, near-identical text stays high, unrelated text is low; no meaning, just shape.
 *
 * How it works:
 * 1. Lower-case the text and pad it with a space on each side, so the first and last
 *    characters also form full trigrams.
 * 2. Slide a 3-character window over it ("abc" → " ab", "abc", "bc ").
 * 3. MD5-hash each trigram. The first 4 bytes pick a bucket (0..dim-1, e.g. 768 buckets);
 *    the lowest bit of byte 5 picks a sign (+1 or -1). The bucket gets +1 or -1.
 *    The random-looking sign means unrelated trigrams that land in the same bucket tend to
 *    cancel out instead of always piling up, which keeps unrelated texts closer to 0 similarity.
 * 4. Divide by the vector's length so it has length 1 (a "unit vector"). Then the dot product of
 *    two vectors IS their cosine similarity. An empty result uses length 1 to avoid dividing by 0.
 *
 * What the similarity means: how many 3-letter pieces two texts share. It does NOT understand
 * meaning: a paraphrase with different words scores low, and two different questions that share
 * most of their wording score high. Good enough for tests and offline dev, not for real dedupe.
 *
 * @param text Text to embed (usually from embeddingText()).
 * @param dim  Vector length; must match EMBEDDING_DIM (768) so it fits the pgvector column.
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

/**
 * Cosine similarity of two equal-length vectors (0 when either is all zeros).
 *
 * cosine = (a · b) / (|a| · |b|). Result is between -1 and 1: 1 = same direction (identical for
 * our purposes), 0 = unrelated. Computed in one pass: dot product plus both squared lengths.
 * Works for vectors that are not unit length too.
 */
export const cosine = (a: readonly number[], b: readonly number[]) => {
  let dot = 0;
  let na = 0; // squared length of a
  let nb = 0; // squared length of b
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
};

/** pgvector text form: '[0.1,0.2,…]', the text format pgvector accepts for a vector value. */
export const toPgVector = (v: readonly number[]) => `[${v.join(',')}]`;
