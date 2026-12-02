/**
 * npm run ai:wrong-key -- --in=wrong-key-set.csv [--grades=9;10] [--out=result.csv]
 *
 * US-2.4 acceptance test: "On a seeded test set of 50 questions with 10 deliberately wrong keys,
 * at least 8 wrong keys are flagged." Run it against real Gemini (AI_PROVIDER=gemini) in staging.
 * Input columns (see wrong-key-template.csv): language, stem, option_a…option_d,
 * correct (A–D, the key AS GIVEN, possibly wrong), key_is_wrong (Y/N), grades (optional, "9;10").
 * The verifier only ever sees stem + options (never `correct`). Exit 1 when < 80% are flagged.
 *
 * Flags:
 *   --in=<file>      (required) the test-set CSV. Missing → error "Usage: …", exit 1.
 *   --grades=9;10    default "9;10". Grades used for rows whose own `grades` cell is empty.
 *                    Separate grades with ";" or ",". (Quote it in a shell: ";" ends a command.)
 *   --out=<file>     optional. Also write a details CSV: every input column plus verifier_choice
 *                    (A–D or empty), verifier_issues and status (auto_verified / needs_review).
 *
 * How a row is judged: the verifier solves the question on its own; decideStatus compares its
 * answer with the given key. Different answer, low confidence or a blocking issue
 * → needs_review = "flagged". A verification that errors out is also counted as flagged,
 * because in the real pipeline it would go to human review too.
 * Rows missing language / stem / any option / a valid `correct` letter are skipped with a
 * "row N: skipped" message on stderr (N = line number in the file, header is line 1).
 *
 * Example output:
 *   questions: 50, deliberately wrong keys: 10
 *   wrong keys flagged: 9/10 (target ≥ 80%, e.g. 8 of 10)
 *   correct keys flagged anyway (extra review work): 3
 *   AI calls: 50 · cost $0.0123
 *   PASS: US-2.4
 * "correct keys flagged anyway" does not affect PASS/FAIL; it shows how much extra review the
 * verifier would cause.
 *
 * Exit codes: 0 = PASS (≥ 80% of the wrong keys flagged); 1 = FAIL, no wrong-key rows in the
 * file, missing --in, or an unexpected error.
 *
 * What is saved: nothing in the question bank; optionally the --out CSV. Every AI attempt writes
 * an ai_usage_ledger row (platform tenant). Cost: one paid verify call per valid row (+ retries).
 * A non-gemini provider prints a warning on stderr: the result does not count for US-2.4.
 * Needs: Postgres (settings, ledger) and Redis from .env.
 */
import fs from 'fs';
import { env } from '../../src/config/env';
import { closeQueues } from '../../src/config/queue.config';
import { closeRedis, connectRedis } from '../../src/config/redis';
import { closeDb, initDb } from '../../src/db';
import { LANGUAGES, type Language } from '../../src/shared/enums';
import * as identity from '../../src/modules/identity/service';
import { createMeteredGenerator } from '../../src/modules/generation/ledger';
import { getSettings } from '../../src/modules/generation/settings';
import { decideStatus } from '../../src/modules/generation/verify';
import { indexOfLetter, letterOf, parseArgs, parseCsv, summarizeWrongKeys, toCsv, say } from './lib';

const main = async () => {
  // ---- 1. Read the test set (before connecting anywhere, so a bad path fails fast).
  const args = parseArgs(process.argv.slice(2));
  if (!args.in) throw new Error('Usage: npm run ai:wrong-key -- --in=<csv>');
  const rows = parseCsv(fs.readFileSync(args.in, 'utf8'));
  // ---- 2. Connect and build a metered generator (each attempt → one ai_usage_ledger row).
  await connectRedis();
  await initDb({ sync: false });
  // Needed for verifyMinConfidence (the same threshold the live pipeline uses).
  const s = await getSettings();
  const { generator, totals } = createMeteredGenerator({
    tenantId: await identity.platformTenantId(),
    userId: null,
    jobId: null,
  });
  // US-2.4 is about the production verifier; fake/ollama results are only a dry run.
  if (env.AI_PROVIDER !== 'gemini')
    console.error(`Note: AI_PROVIDER=${env.AI_PROVIDER}; US-2.4 counts only with gemini.`);

  // `results` feeds summarizeWrongKeys; `out` is the optional details CSV.
  const results: { wrongKey: boolean; status: 'auto_verified' | 'needs_review' }[] = [];
  const out: Record<string, unknown>[] = [];
  // ---- 3. Verify each row.
  for (const [i, r] of rows.entries()) {
    const language = r.language as Language;
    // The key as given in the file (may be deliberately wrong). -1 if not A–D.
    const keyIndex = indexOfLetter(r.correct ?? '');
    const options = [r.option_a, r.option_b, r.option_c, r.option_d].map((o) => o ?? '');
    // Skip incomplete rows. i + 2 = spreadsheet line number (i is 0-based, line 1 is the header).
    if (!LANGUAGES.includes(language) || keyIndex < 0 || !r.stem || options.some((o) => !o)) {
      console.error(`row ${i + 2}: skipped (needs language, stem, option_a–d and correct A–D)`);
      continue;
    }
    // Row's own grades, else --grades, else "9;10"; split on ";" or "," and drop empty/0 values.
    const grades = (r.grades || args.grades || '9;10').split(/[;,]/).map(Number).filter(Boolean);
    // Defaults = "verification failed": flagged for review, no choice, issue verification_failed.
    let status: 'auto_verified' | 'needs_review' = 'needs_review';
    let chosen: number | null = null;
    let issues = 'verification_failed';
    try {
      // Only stem + options are sent; the key (`correct`) is never shown to the verifier.
      const { result } = await generator.verify({ stem: r.stem, options, language, grades });
      status = decideStatus(result, keyIndex, s.verifyMinConfidence).status;
      chosen = result.chosenIndex;
      issues = result.issues.join('; ');
    } catch {
      /* counted as flagged: a failed verification also goes to human review */
    }
    // key_is_wrong: anything starting with Y/y (Y, yes) means the key was planted wrong.
    const wrongKey = /^Y/i.test(r.key_is_wrong ?? '');
    results.push({ wrongKey, status });
    out.push({ ...r, verifier_choice: letterOf(chosen), verifier_issues: issues, status });
  }

  // ---- 4. Report (see summarizeWrongKeys in lib.ts for the maths).
  const sum = summarizeWrongKeys(results);
  say(`questions: ${sum.total}, deliberately wrong keys: ${sum.wrongKeys}`);
  say(`wrong keys flagged: ${sum.wrongKeysFlagged}/${sum.wrongKeys} (target ≥ 80%, e.g. 8 of 10)`);
  say(`correct keys flagged anyway (extra review work): ${sum.correctKeysFlagged}`);
  // Cost is stored in micro-USD; divide by 1e6 for dollars.
  say(`AI calls: ${totals.calls} · cost $${(totals.costUsdMicros / 1e6).toFixed(4)}`);
  if (args.out) {
    // Same columns as the input (taken from the first row), plus the three result columns.
    fs.writeFileSync(
      args.out,
      toCsv([...Object.keys(rows[0] ?? {}), 'verifier_choice', 'verifier_issues', 'status'], out),
    );
    say(`details: ${args.out}`);
  }
  say(sum.passes ? 'PASS: US-2.4' : 'FAIL: US-2.4');
  // exitCode (not process.exit) so the .finally() below can still close connections.
  if (!sum.passes) process.exitCode = 1;
};

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  // Always close queue, Redis and DB connections so the process can exit.
  .finally(async () => {
    await closeQueues();
    await closeRedis();
    await closeDb();
  });
