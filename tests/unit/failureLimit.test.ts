import { describe, expect, it } from 'vitest';
import { failureLimit } from '../../src/shared/failureLimit';

// Unit tests run without Redis (the client is never connected), which is exactly the outage case.
// The lock itself (5 failures → 429 for 15 min) is covered with real Redis in s0.int.test.ts.
describe('failureLimit without Redis (fails open)', () => {
  const limit = failureLimit({ name: 'test', max: 1, windowSec: 60 });

  it('never blocks and never throws when Redis is unavailable', async () => {
    await expect(limit.recordFailure('a@test.local')).resolves.toBeUndefined();
    await expect(limit.recordFailure('a@test.local')).resolves.toBeUndefined();
    await expect(limit.assertAllowed('a@test.local')).resolves.toBeUndefined();
    await expect(limit.reset('a@test.local')).resolves.toBeUndefined();
  });
});
