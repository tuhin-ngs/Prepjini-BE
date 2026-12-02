/**
 * npm run ai:backfill -- [--limit=500] [--stuck-minutes=30] [--queue] [--dry]
 *
 * Verifies questions that never got a real AI verification (AI-plan §4 S2 item 4):
 * - saved during S1 while enqueueVerification was a stub (`verification.skipped`), or
 * - stuck in `generated` (their queue job was lost).
 * For stub-verified questions the status is NOT changed (setVerification only moves `generated`);
 * the verification JSON and embedding are filled in and content admins decide.
 * Default: runs inline, one by one, with the configured AI_PROVIDER (every call is metered).
 * --queue: only enqueue them for the worker. --dry: list how many would be processed.
 */
import { closeQueues } from '../../src/config/queue.config';
import { closeRedis, connectRedis } from '../../src/config/redis';
import { closeDb, initDb } from '../../src/db';
import { enqueueVerification } from '../../src/modules/generation/service';
import { runVerification } from '../../src/modules/generation/processors/verify';
import * as questionbank from '../../src/modules/questionbank/service';
import { intArg, parseArgs, say } from './lib';

const main = async () => {
  const args = parseArgs(process.argv.slice(2));
  const limit = intArg(args.limit, 500);
  const stuckBefore = new Date(Date.now() - intArg(args['stuck-minutes'], 30, 0) * 60_000);
  await connectRedis();
  await initDb({ sync: false });

  const ids = await questionbank.listUnverified(stuckBefore, limit);
  say(`${ids.length} question(s) need verification`);
  if (args.dry) return;

  const tally: Record<string, number> = {};
  for (const [i, id] of ids.entries()) {
    if (args.queue) {
      await enqueueVerification(id);
      tally.queued = (tally.queued ?? 0) + 1;
    } else {
      const status = await runVerification(id, { lastAttempt: true });
      tally[status] = (tally[status] ?? 0) + 1;
    }
    if ((i + 1) % 25 === 0) say(`  ${i + 1}/${ids.length}`);
  }
  say('done:', tally);
};

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeQueues();
    await closeRedis();
    await closeDb();
  });
