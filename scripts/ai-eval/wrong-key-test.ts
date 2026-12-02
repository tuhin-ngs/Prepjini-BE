/**
 * npm run ai:wrong-key -- --in=wrong-key-set.csv [--grades=9;10] [--out=result.csv]
 *
 * US-2.4 acceptance test: "On a seeded test set of 50 questions with 10 deliberately wrong keys,
 * at least 8 wrong keys are flagged." Run it against real Gemini (AI_PROVIDER=gemini) in staging.
 * Input columns (see wrong-key-template.csv): language, stem, option_a…option_d,
 * correct (A–D, the key AS GIVEN, possibly wrong), key_is_wrong (Y/N), grades (optional, "9;10").
 * The verifier only ever sees stem + options (never `correct`). Exit 1 when < 80% are flagged.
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
  const args = parseArgs(process.argv.slice(2));
  if (!args.in) throw new Error('Usage: npm run ai:wrong-key -- --in=<csv>');
  const rows = parseCsv(fs.readFileSync(args.in, 'utf8'));
  await connectRedis();
  await initDb({ sync: false });
  const s = await getSettings();
  const { generator, totals } = createMeteredGenerator({
    tenantId: await identity.platformTenantId(),
    userId: null,
    jobId: null,
  });
  if (env.AI_PROVIDER !== 'gemini')
    console.error(`Note: AI_PROVIDER=${env.AI_PROVIDER}; US-2.4 counts only with gemini.`);

  const results: { wrongKey: boolean; status: 'auto_verified' | 'needs_review' }[] = [];
  const out: Record<string, unknown>[] = [];
  for (const [i, r] of rows.entries()) {
    const language = r.language as Language;
    const keyIndex = indexOfLetter(r.correct ?? '');
    const options = [r.option_a, r.option_b, r.option_c, r.option_d].map((o) => o ?? '');
    if (!LANGUAGES.includes(language) || keyIndex < 0 || !r.stem || options.some((o) => !o)) {
      console.error(`row ${i + 2}: skipped (needs language, stem, option_a–d and correct A–D)`);
      continue;
    }
    const grades = (r.grades || args.grades || '9;10').split(/[;,]/).map(Number).filter(Boolean);
    let status: 'auto_verified' | 'needs_review' = 'needs_review';
    let chosen: number | null = null;
    let issues = 'verification_failed';
    try {
      const { result } = await generator.verify({ stem: r.stem, options, language, grades });
      status = decideStatus(result, keyIndex, s.verifyMinConfidence).status;
      chosen = result.chosenIndex;
      issues = result.issues.join('; ');
    } catch {
      /* counted as flagged: a failed verification also goes to human review */
    }
    const wrongKey = /^Y/i.test(r.key_is_wrong ?? '');
    results.push({ wrongKey, status });
    out.push({ ...r, verifier_choice: letterOf(chosen), verifier_issues: issues, status });
  }

  const sum = summarizeWrongKeys(results);
  say(`questions: ${sum.total}, deliberately wrong keys: ${sum.wrongKeys}`);
  say(`wrong keys flagged: ${sum.wrongKeysFlagged}/${sum.wrongKeys} (target ≥ 80%, e.g. 8 of 10)`);
  say(`correct keys flagged anyway (extra review work): ${sum.correctKeysFlagged}`);
  say(`AI calls: ${totals.calls} · cost $${(totals.costUsdMicros / 1e6).toFixed(4)}`);
  if (args.out) {
    fs.writeFileSync(
      args.out,
      toCsv([...Object.keys(rows[0] ?? {}), 'verifier_choice', 'verifier_issues', 'status'], out),
    );
    say(`details: ${args.out}`);
  }
  say(sum.passes ? 'PASS: US-2.4' : 'FAIL: US-2.4');
  if (!sum.passes) process.exitCode = 1;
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
