/**
 * npm run ai:eval:summary -- --in=ai-eval-….csv
 *
 * Reads an eval CSV after content admins filled in correct_key (Y/N), clarity and syllabus_fit
 * (1–5), and reports the launch target: ≥ 95% correct keys among auto_verified items (AI-plan §7).
 * Exit code 1 when the target is missed, so it can gate a model/prompt change.
 *
 * Where this fits (the evaluation loop):
 *   1. npm run ai:eval            → writes ai-eval-<provider>-<date>.csv (questions + verdicts)
 *   2. content admins open it in Excel/Sheets and fill correct_key, clarity, syllabus_fit
 *   3. npm run ai:eval:summary -- --in=<that file>   ← this script
 *
 * Flags:
 *   --in=<file>   (required) path to the scored CSV. No default; missing → usage message, exit 2.
 *
 * Example output:
 *   rows: 150, scored: 150
 *   auto_verified with a correct key: 96/100 = 96.0% (target ≥ 95%)
 *   avg clarity: 4.30 · avg syllabus fit: 4.55
 *   PASS: launch target met
 * "n/a" means there was nothing to average/divide (e.g. no auto_verified rows or no scores yet).
 *
 * Exit codes:
 *   0 = PASS (at least one auto_verified row and ≥ 95% of them have correct_key = Y)
 *   1 = FAIL (target missed, or no auto_verified rows were scored)
 *   2 = wrong usage (--in missing)
 *
 * Saves nothing, needs no DB/Redis and makes no AI calls (free to run). It only reads the file.
 * The maths lives in summarizeScores (scripts/ai-eval/lib.ts) and is unit-tested.
 */
import fs from 'fs';
import { parseArgs, parseCsv, pct, summarizeScores, say } from './lib';

const args = parseArgs(process.argv.slice(2));
// No input file → explain usage and stop with exit code 2 (different from a FAIL, which is 1).
if (!args.in) {
  console.error('Usage: npm run ai:eval:summary -- --in=<scored csv>');
  process.exit(2);
}
// Read the CSV (BOM / CRLF / quoted cells are handled by parseCsv) and compute the numbers.
const s = summarizeScores(parseCsv(fs.readFileSync(args.in, 'utf8')));
// "scored" = rows where a reviewer actually wrote Y or N in correct_key.
say(`rows: ${s.rows}, scored: ${s.scored}`);
say(
  `auto_verified with a correct key: ${s.autoVerifiedCorrect}/${s.autoVerified} = ${pct(s.autoVerifiedCorrect, s.autoVerified)} (target ≥ 95%)`,
);
// Averages of the 1–5 scores; shown for information, they do not affect PASS/FAIL.
say(
  `avg clarity: ${s.avgClarity?.toFixed(2) ?? 'n/a'} · avg syllabus fit: ${s.avgSyllabusFit?.toFixed(2) ?? 'n/a'}`,
);
say(s.meetsLaunchTarget ? 'PASS: launch target met' : 'FAIL: launch target not met');
// Non-zero exit lets CI or a release checklist block a model/prompt change that lowers quality.
process.exit(s.meetsLaunchTarget ? 0 : 1);
