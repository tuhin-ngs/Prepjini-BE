/**
 * npm run ai:eval -- [--subtopics=5] [--languages=en,hi,sa] [--difficulties=2] [--count=5] [--out=file.csv]
 *
 * AI evaluation (AI-plan §7, spec §20.1): generate a sample across subjects × languages × grades
 * with the configured AI_PROVIDER, run the same static checks and independent verification as the
 * pipeline, and export a CSV for content admins to score (correct_key Y/N, clarity 1–5,
 * syllabus_fit 1–5). NOTHING is saved to the question bank; every AI call is metered.
 * Also prints the US-2.2 script-check pass rate for hi/sa (target ≥ 95%).
 * Re-run on every model or prompt change; score the CSV, then: npm run ai:eval:summary -- --in=…
 *
 * Flags (all optional):
 *   --subtopics=N      default 5 (1–10,000). Use the first N active subtopics of the taxonomy tree.
 *   --languages=a,b    default all languages (en,hi,sa). Comma list. A subtopic is only tried in the
 *                      languages it is offered in; other languages are silently skipped for it.
 *   --difficulties=a,b default 2. Comma list of difficulties 1–3 (e.g. 1,2,3).
 *   --count=N          default 5 (1–10). Questions asked for per bucket (one generate call each).
 *   --out=file.csv     default ai-eval-<AI_PROVIDER>-<YYYY-MM-DD>.csv in the current folder.
 * A "bucket" = one subtopic × language × difficulty. Number of generate calls = subtopics ×
 * (offered) languages × difficulties; each returned question then gets one verify call.
 * Defaults: 5 × 3 × 1 = up to 15 generate calls and up to 75 verify calls.
 *
 * Example output:
 *   Provider gemini: 5 subtopic(s), 5 question(s) per bucket
 *     Maths › Trigonometry › … · en · d2 … 5 item(s)
 *     Maths › Trigonometry › … · hi · d2 … 4 item(s), 1 malformed
 *   Wrote 72 row(s) to ai-eval-gemini-2026-12-02.csv
 *   static checks pass: 95.8% · auto_verified: 80.6%
 *   US-2.2 script check (hi, accepted items): 100.0% (target ≥ 95%)
 *   AI calls: 90 (0 failed) · cost $0.0412
 * "malformed" = the model returned items with a bad shape that were dropped.
 * A bucket whose generate call fails prints "failed (<reason>)" and the run continues.
 *
 * Exit codes: 0 = the CSV was written (this script does not PASS/FAIL; quality is judged later by
 * ai:eval:summary after humans score the CSV); 1 = unexpected error (e.g. no active subtopics,
 * bad flag value, DB down).
 *
 * What is saved: the CSV file, plus one ai_usage_ledger row per AI call attempt (tenant = platform
 * tenant, no user, no job). Questions are NOT saved to the bank.
 * Cost: real provider money for every generate and verify call (shown at the end). Those ledger
 * rows count towards the daily AI spend like any other call, so keep the flags small on shared
 * environments.
 * Needs: Postgres (taxonomy, settings, ledger) and Redis from .env; a seeded syllabus.
 */
import fs from 'fs';
import { PROMPT_VERSION } from '../../src/ai';
import { env } from '../../src/config/env';
import { closeQueues } from '../../src/config/queue.config';
import { closeRedis, connectRedis } from '../../src/config/redis';
import { closeDb, initDb } from '../../src/db';
import { LANGUAGES, type Language } from '../../src/shared/enums';
import * as identity from '../../src/modules/identity/service';
import { createMeteredGenerator } from '../../src/modules/generation/ledger';
import { keyIndexOf, toBankItem } from '../../src/modules/generation/mapper';
import { getSettings } from '../../src/modules/generation/settings';
import { staticChecks } from '../../src/modules/generation/staticChecks';
import { decideStatus } from '../../src/modules/generation/verify';
import * as taxonomy from '../../src/modules/taxonomy/service';
import { intArg, letterOf, parseArgs, passesScript, pct, toCsv, say } from './lib';

/**
 * CSV columns, in order. Everything up to prompt_version is filled by this script; the last four
 * are left empty for the content admin. ai:eval:summary later reads `auto_status`, `correct_key`,
 * `clarity` and `syllabus_fit` by these exact names, so do not rename them.
 * - key / verifier_choice: letters A–D (the generator's key vs. the verifier's own answer).
 * - static_check: 'pass' or a list like "length:stem; script:options.1".
 * - script_check: 'pass'/'fail' for the US-2.2 script rule (see passesScript in lib.ts).
 * - auto_status: what the pipeline would have decided: auto_verified, needs_review, or
 *   rejected (static checks failed, so it would never reach the bank).
 */
const HEADER = [
  'subject',
  'path',
  'grades',
  'language',
  'difficulty',
  'stem',
  'option_a',
  'option_b',
  'option_c',
  'option_d',
  'key',
  'explanation',
  'rationale_a',
  'rationale_b',
  'rationale_c',
  'rationale_d',
  'bloom_level',
  'static_check',
  'script_check',
  'verifier_choice',
  'verifier_confidence',
  'verifier_issues',
  'auto_status',
  'model',
  'prompt_version',
  // filled in by the content admin
  'correct_key',
  'clarity',
  'syllabus_fit',
  'reviewer_notes',
];

const main = async () => {
  // ---- 1. Read flags (bad values throw before any AI call is made).
  const args = parseArgs(process.argv.slice(2));
  const maxSubtopics = intArg(args.subtopics, 5);
  const count = intArg(args.count, 5, 1, 10);
  // Not validated against LANGUAGES: an unknown code simply matches no subtopic and is skipped.
  const languages = (args.languages ?? LANGUAGES.join(',')).split(',') as Language[];
  const difficulties = (args.difficulties ?? '2').split(',').map((d) => intArg(d, 2, 1, 3)) as (1 | 2 | 3)[];
  const out = args.out ?? `ai-eval-${env.AI_PROVIDER}-${new Date().toISOString().slice(0, 10)}.csv`;

  // ---- 2. Connect and build a metered generator (every attempt → one ai_usage_ledger row).
  await connectRedis();
  await initDb({ sync: false });
  // Admin AI settings: banned phrases (static checks) and the verifier's minimum confidence.
  const s = await getSettings();
  const { generator, totals } = createMeteredGenerator({
    tenantId: await identity.platformTenantId(),
    userId: null,
    jobId: null,
  });

  // ---- 3. Pick the first N active (not archived) subtopics from the syllabus tree.
  const subtopics = (await taxonomy.getTree({ includeArchived: false })).nodes
    .filter((n) => n.level === 'subtopic')
    .slice(0, maxSubtopics);
  if (!subtopics.length) throw new Error('No active subtopics: run `npm run seed` or build a syllabus first');
  say(`Provider ${env.AI_PROVIDER}: ${subtopics.length} subtopic(s), ${count} question(s) per bucket`);

  // ---- 4. For each bucket: generate → static checks → independent verification → one CSV row.
  const rows: Record<string, unknown>[] = [];
  for (const node of subtopics) {
    // Subject/chapter/topic names, grades, boards, exams and offered languages of this subtopic.
    const ctx = await taxonomy.getSubtopicContext(node.id);
    for (const language of languages.filter((l) => ctx.languages.includes(l))) {
      for (const difficulty of difficulties) {
        // No newline: the result ("5 item(s)" or "failed …") is printed on the same line.
        process.stdout.write(`  ${ctx.pathLabel} · ${language} · d${difficulty} … `);
        const bucket = { subtopicId: node.id, language, difficulty };
        let gen;
        try {
          // Same generation spec the real pipeline sends (avoidStems empty: no bank to avoid).
          gen = await generator.generate({
            subject: ctx.subject,
            chapter: ctx.chapter,
            topic: ctx.topic,
            subtopic: ctx.subtopic,
            subtopicDescription: ctx.description,
            grades: ctx.grades,
            board: ctx.boards.join(', ') || null,
            exam: ctx.exams.join(', ') || null,
            language,
            difficulty,
            count,
            avoidStems: [],
          });
        } catch (err) {
          // One bad bucket (timeout, safety block, …) should not stop the whole evaluation.
          say(`failed (${(err as Error).message})`);
          continue;
        }
        for (const q of gen.items) {
          // Convert to the bank's shape so the exact same static checks can run on it.
          const item = toBankItem(q, bucket, gen.usage.model);
          const check = staticChecks(item, s.bannedPhrases);
          const keyIndex = keyIndexOf(item);
          // The verifier's verdict for this question (or a "failed" placeholder).
          let verdict: { chosen: number | null; confidence: number | string; issues: string; status: string };
          try {
            // The verifier gets stem + options only (never the key) and solves it independently.
            const { result } = await generator.verify({
              stem: q.stem,
              options: q.options,
              language,
              grades: ctx.grades,
            });
            verdict = {
              chosen: result.chosenIndex,
              confidence: result.confidence,
              issues: result.issues.join('; '),
              // auto_verified only if the verifier picked the key, confidently, with no blocking issue.
              status: decideStatus(result, keyIndex, s.verifyMinConfidence).status,
            };
          } catch {
            // Same rule as the pipeline: a failed verification sends the question to human review.
            verdict = { chosen: null, confidence: '', issues: 'verification_failed', status: 'needs_review' };
          }
          rows.push({
            subject: ctx.subject,
            path: ctx.pathLabel,
            grades: ctx.grades.join(';'),
            language,
            difficulty,
            stem: q.stem,
            option_a: q.options[0],
            option_b: q.options[1],
            option_c: q.options[2],
            option_d: q.options[3],
            key: letterOf(keyIndex),
            explanation: q.explanation,
            rationale_a: q.distractorRationales[0],
            rationale_b: q.distractorRationales[1],
            rationale_c: q.distractorRationales[2],
            rationale_d: q.distractorRationales[3],
            bloom_level: q.bloomLevel,
            static_check: check.ok ? 'pass' : check.errors.map((e) => `${e.rule}:${e.field}`).join('; '),
            script_check: passesScript(language, q.stem, q.options) ? 'pass' : 'fail',
            verifier_choice: letterOf(verdict.chosen),
            verifier_confidence: verdict.confidence,
            verifier_issues: verdict.issues,
            // A static-check failure wins: the pipeline would reject it before verification matters.
            auto_status: check.ok ? verdict.status : 'rejected',
            model: gen.usage.model,
            prompt_version: PROMPT_VERSION,
          });
        }
        say(`${gen.items.length} item(s)${gen.rejected ? `, ${gen.rejected} malformed` : ''}`);
      }
    }
  }

  // ---- 5. Write the CSV (UTF-8 with BOM so Excel shows Devanagari) and print the summary.
  fs.writeFileSync(out, toCsv(HEADER, rows), 'utf8');
  const n = rows.length;
  const passStatic = rows.filter((r) => r.static_check === 'pass').length;
  const auto = rows.filter((r) => r.auto_status === 'auto_verified').length;
  say(`\nWrote ${n} row(s) to ${out}`);
  say(`static checks pass: ${pct(passStatic, n)} · auto_verified: ${pct(auto, n)}`);
  // US-2.2: of the hi/sa items that passed static checks, how many are really in Devanagari?
  // (Printed only for languages that have at least one accepted item.)
  for (const lang of ['hi', 'sa'] as const) {
    const ok = rows.filter((r) => r.language === lang && r.static_check === 'pass');
    if (ok.length) {
      const pass = ok.filter((r) => r.script_check === 'pass').length;
      say(`US-2.2 script check (${lang}, accepted items): ${pct(pass, ok.length)} (target ≥ 95%)`);
    }
  }
  // Ledger totals for this run; cost is stored in micro-USD, so divide by 1e6 for dollars.
  say(
    `AI calls: ${totals.calls} (${totals.failedCalls} failed) · cost $${(totals.costUsdMicros / 1e6).toFixed(4)}`,
  );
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
