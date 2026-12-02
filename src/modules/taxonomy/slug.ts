import crypto from 'crypto';

/**
 * ltree labels allow only [A-Za-z0-9_], so a node's `slug` is its name reduced to those
 * characters: "Heights and distances" -> "heights_and_distances". Pure functions.
 */
const MAX_SLUG = 60;

/** "Heights and distances" → "heights_and_distances" (max 60 chars). */
export const slugify = (name: string): string => {
  const slug = name
    .normalize('NFKD') // é -> e + combining accent
    .replace(/\p{M}/gu, '') // drop the accents
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, MAX_SLUG)
    .replace(/_+$/g, '');
  // A name with no Latin letters/digits (e.g. only Devanagari) gets a random label.
  return slug || `n_${crypto.randomBytes(4).toString('hex')}`;
};

/** First free slug among siblings: "algebra", then "algebra_2", "algebra_3", ... */
export const uniqueSlug = (base: string, taken: ReadonlySet<string>): string => {
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) {
    const candidate = `${base.slice(0, MAX_SLUG - String(i).length - 1)}_${i}`;
    if (!taken.has(candidate)) return candidate;
  }
};
