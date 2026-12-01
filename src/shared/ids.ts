import { v7 as uuidv7 } from 'uuid';

/**
 * New primary-key id: UUID v7 (RFC 9562). It starts with a millisecond timestamp, so new rows
 * land at the end of the primary-key B-tree (insert speed close to an auto-increment id) while
 * staying unguessable in URLs.
 *
 * Generated in Node so the id is known before the INSERT (useful for batches, audit, jobs).
 * The DB default `pj_uuidv7()` (bootstrap.sql) covers rows inserted with raw SQL / pgAdmin.
 */
export const newId = (): string => uuidv7();
