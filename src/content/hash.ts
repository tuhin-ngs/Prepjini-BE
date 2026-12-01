import crypto from 'crypto';
import { normalize } from './normalize';

const SEP = '\u0000';

/**
 * questions.content_hash (spec §5.3): sha256 hex of the normalised stem + the normalised
 * options SORTED, so the same question with shuffled options hashes the same.
 * The explanation and the language are not part of the hash.
 */
export const contentHash = (stem: string, options: readonly string[]): string => {
  const opts = options.map(normalize).sort();
  return crypto
    .createHash('sha256')
    .update([normalize(stem), ...opts].join(SEP), 'utf8')
    .digest('hex');
};
