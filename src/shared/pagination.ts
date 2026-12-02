import { z } from 'zod';
import { validationFailed } from './errors';

/** Query params shared by every list endpoint: ?limit=50&cursor=... */
export const pageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(500).optional(),
});
export type PageQuery = z.infer<typeof pageQuery>;

/** What every list endpoint returns inside `payload`. */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** Cursors are opaque to the client: base64url(JSON). */
export const encodeCursor = (value: Record<string, unknown>): string =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

/** Parse ?cursor= back to its object (null if absent). Invalid cursor → 400. */
export const decodeCursor = <T extends Record<string, unknown>>(cursor: string | undefined): T | null => {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (parsed && typeof parsed === 'object') return parsed as T;
  } catch {
    /* fall through */
  }
  throw validationFailed('Invalid cursor');
};

/**
 * Build a page from `limit + 1` fetched rows: if the extra row exists there is a next page,
 * and the cursor is built from the last row actually returned.
 */
export const toPage = <Row, Item>(
  rows: Row[],
  limit: number,
  mapItem: (row: Row) => Item,
  cursorOf: (row: Row) => Record<string, unknown>,
): Page<Item> => {
  const hasMore = rows.length > limit;
  const slice = hasMore ? rows.slice(0, limit) : rows;
  return {
    items: slice.map(mapItem),
    nextCursor: hasMore ? encodeCursor(cursorOf(slice[slice.length - 1]!)) : null,
  };
};
