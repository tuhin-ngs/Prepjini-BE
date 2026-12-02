/**
 * npm run ai:eval:summary -- --in=ai-eval-….csv
 *
 * Reads an eval CSV after content admins filled in correct_key (Y/N), clarity and syllabus_fit
 * (1–5), and reports the launch target: ≥ 95% correct keys among auto_verified items (AI-plan §7).
 * Exit code 1 when the target is missed, so it can gate a model/prompt change.
 */
import fs from 'fs';
import { parseArgs, parseCsv, pct, summarizeScores, say } from './lib';

const args = parseArgs(process.argv.slice(2));
if (!args.in) {
  console.error('Usage: npm run ai:eval:summary -- --in=<scored csv>');
  process.exit(2);
}
const s = summarizeScores(parseCsv(fs.readFileSync(args.in, 'utf8')));
say(`rows: ${s.rows}, scored: ${s.scored}`);
say(
  `auto_verified with a correct key: ${s.autoVerifiedCorrect}/${s.autoVerified} = ${pct(s.autoVerifiedCorrect, s.autoVerified)} (target ≥ 95%)`,
);
say(
  `avg clarity: ${s.avgClarity?.toFixed(2) ?? 'n/a'} · avg syllabus fit: ${s.avgSyllabusFit?.toFixed(2) ?? 'n/a'}`,
);
say(s.meetsLaunchTarget ? 'PASS: launch target met' : 'FAIL: launch target not met');
process.exit(s.meetsLaunchTarget ? 0 : 1);
