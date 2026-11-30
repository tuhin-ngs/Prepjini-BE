import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/shared/errors';
import { decodeCursor, encodeCursor, toPage } from '../../src/shared/pagination';

describe('cursor pagination', () => {
  it('round-trips a cursor', () => {
    const c = encodeCursor({ c: '2026-11-30T10:00:00.000Z', i: 'abc' });
    expect(decodeCursor(c)).toEqual({ c: '2026-11-30T10:00:00.000Z', i: 'abc' });
  });

  it('returns null for no cursor and rejects garbage', () => {
    expect(decodeCursor(undefined)).toBeNull();
    expect(() => decodeCursor('%%%not-base64%%%')).toThrow(AppError);
  });

  it('builds nextCursor only when an extra row exists', () => {
    const rows = [1, 2, 3].map((n) => ({ id: String(n) }));
    const full = toPage(
      rows,
      2,
      (r) => r.id,
      (r) => ({ i: r.id }),
    );
    expect(full.items).toEqual(['1', '2']);
    expect(decodeCursor(full.nextCursor!)).toEqual({ i: '2' });

    const last = toPage(
      rows.slice(0, 2),
      2,
      (r) => r.id,
      (r) => ({ i: r.id }),
    );
    expect(last.nextCursor).toBeNull();
  });
});
