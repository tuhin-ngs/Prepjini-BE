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
 *
 * Flags (all optional):
 *   --limit=N           default 500 (allowed 1–10,000). At most N questions are handled per run,
 *                       oldest first. Run again to continue with the next batch.
 *   --stuck-minutes=N   default 30 (allowed 0–10,000). A `generated` question counts as "stuck"
 *                       only if it was created more than N minutes ago. This avoids grabbing
 *                       questions whose verification job is simply still waiting in the queue.
 *                       (Stub-verified questions are picked up regardless of age.)
 *   --queue             do not call the AI here; just add a verification job per question to the
 *                       BullMQ queue so the running worker does the work (needs a worker running).
 *                       Always queues, even when AI_VERIFY_INLINE=true. A job that could not be
 *                       added (e.g. Redis down) is counted as "queue_failed" and logged.
 *   --dry               only count and print how many questions need verification; change nothing.
 * Rejected and retired questions are never picked up.
 *
 * Example output (inline mode):
 *   42 question(s) need verification
 *     25/42
 *   done: {"auto_verified":30,"needs_review":12}
 * With --queue the tally is {"queued":42} (plus "queue_failed" if some could not be added). A status of "skipped" means the question disappeared
 * or has no correct option, so there was nothing to verify.
 *
 * Exit codes: 0 = finished (individual AI failures do not fail the run: those questions are saved
 * as needs_review with a `verification_failed` issue); 1 = an unexpected error (e.g. DB down).
 *
 * What is saved: each question's verification JSON, its embedding, and (only for `generated`
 * questions) the new status. Every AI attempt (embed + verify, per question) writes an
 * ai_usage_ledger row.
 * Cost: inline mode spends real provider money (≈ 1 embedding + 1 verification call per question,
 * plus retries). Use --dry first to see how many questions that would be.
 * Needs: Postgres and Redis from .env (same as the API).
 */
import { closeQueues } from '../../src/config/queue.config';
import { closeRedis, connectRedis } from '../../src/config/redis';
import { closeDb, initDb } from '../../src/db';
import { addVerificationJob } from '../../src/modules/generation/service';
import { runVerification } from '../../src/modules/generation/processors/verify';
import * as questionbank from '../../src/modules/questionbank/service';
import { intArg, parseArgs, say } from './lib';

const main = async () => {
  const args = parseArgs(process.argv.slice(2));
  const limit = intArg(args.limit, 500);
  // Cut-off time: `generated` questions created before this moment are considered stuck.
  // (min 0 so --stuck-minutes=0 means "any generated question, however new".)
  const stuckBefore = new Date(Date.now() - intArg(args['stuck-minutes'], 30, 0) * 60_000);
  await connectRedis();
  // sync: false → use the existing schema; never create/alter tables from a script.
  await initDb({ sync: false });

  // Oldest first: stub-verified questions + stuck `generated` ones (not rejected/retired).
  const ids = await questionbank.listUnverified(stuckBefore, limit);
  say(`${ids.length} question(s) need verification`);
  if (args.dry) return;

  // Count of outcomes, e.g. { auto_verified: 30, needs_review: 12 } or { queued: 42 }.
  const tally: Record<string, number> = {};
  for (const [i, id] of ids.entries()) {
    if (args.queue) {
      // Hand the work to the background worker (it will meter and save the result itself).
      // addVerificationJob always queues (even with AI_VERIFY_INLINE=true) and throws on failure,
      // so failures are counted separately instead of being reported as "queued".
      try {
        await addVerificationJob(id);
        tally.queued = (tally.queued ?? 0) + 1;
      } catch (err) {
        console.error(`could not queue ${id}: ${(err as Error).message}`);
        tally.queue_failed = (tally.queue_failed ?? 0) + 1;
      }
    } else {
      // Verify right here. lastAttempt: true → if the AI call fails, store a "verification_failed"
      // result (question goes to needs_review) instead of throwing; there is no retry queue here.
      const status = await runVerification(id, { lastAttempt: true });
      tally[status] = (tally[status] ?? 0) + 1;
    }
    // Progress line every 25 questions so long runs show they are alive.
    if ((i + 1) % 25 === 0) say(`  ${i + 1}/${ids.length}`);
  }
  say('done:', tally);
};

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  // Always close queue, Redis and DB connections, otherwise Node keeps running after the work.
  .finally(async () => {
    await closeQueues();
    await closeRedis();
    await closeDb();
  });
