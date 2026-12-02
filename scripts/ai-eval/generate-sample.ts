/**
 * npm run ai:eval -- [--subtopics=5] [--languages=en,hi,sa] [--difficulties=2] [--count=5] [--out=file.csv]
 *
 * AI evaluation (AI-plan §7, spec §20.1): generate a sample across subjects × languages × grades
 * with the configured AI_PROVIDER, run the same static checks and independent verification as the
 * pipeline, and export a CSV for content admins to score (correct_key Y/N, clarity 1–5,
 * syllabus_fit 1–5). NOTHING is saved to the question bank; every AI call is metered.
 * Also prints the US-2.2 script-check pass rate for hi/sa (target ≥ 95%).
 * Re-run on every model or prompt change; score the CSV, then: npm run ai:eval:summary -- --in=…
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
  const args = parseArgs(process.argv.slice(2));
  const maxSubtopics = intArg(args.subtopics, 5);
  const count = intArg(args.count, 5, 1, 10);
  const languages = (args.languages ?? LANGUAGES.join(',')).split(',') as Language[];
  const difficulties = (args.difficulties ?? '2').split(',').map((d) => intArg(d, 2, 1, 3)) as (1 | 2 | 3)[];
  const out = args.out ?? `ai-eval-${env.AI_PROVIDER}-${new Date().toISOString().slice(0, 10)}.csv`;

  await connectRedis();
  await initDb({ sync: false });
  const s = await getSettings();
  const { generator, totals } = createMeteredGenerator({
    tenantId: await identity.platformTenantId(),
    userId: null,
    jobId: null,
  });

  const subtopics = (await taxonomy.getTree({ includeArchived: false })).nodes
    .filter((n) => n.level === 'subtopic')
    .slice(0, maxSubtopics);
  if (!subtopics.length) throw new Error('No active subtopics: run `npm run seed` or build a syllabus first');
  say(`Provider ${env.AI_PROVIDER}: ${subtopics.length} subtopic(s), ${count} question(s) per bucket`);

  const rows: Record<string, unknown>[] = [];
  for (const node of subtopics) {
    const ctx = await taxonomy.getSubtopicContext(node.id);
    for (const language of languages.filter((l) => ctx.languages.includes(l))) {
      for (const difficulty of difficulties) {
        process.stdout.write(`  ${ctx.pathLabel} · ${language} · d${difficulty} … `);
        const bucket = { subtopicId: node.id, language, difficulty };
        let gen;
        try {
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
          say(`failed (${(err as Error).message})`);
          continue;
        }
        for (const q of gen.items) {
          const item = toBankItem(q, bucket, gen.usage.model);
          const check = staticChecks(item, s.bannedPhrases);
          const keyIndex = keyIndexOf(item);
          let verdict: { chosen: number | null; confidence: number | string; issues: string; status: string };
          try {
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
              status: decideStatus(result, keyIndex, s.verifyMinConfidence).status,
            };
          } catch {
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
            auto_status: check.ok ? verdict.status : 'rejected',
            model: gen.usage.model,
            prompt_version: PROMPT_VERSION,
          });
        }
        say(`${gen.items.length} item(s)${gen.rejected ? `, ${gen.rejected} malformed` : ''}`);
      }
    }
  }

  fs.writeFileSync(out, toCsv(HEADER, rows), 'utf8');
  const n = rows.length;
  const passStatic = rows.filter((r) => r.static_check === 'pass').length;
  const auto = rows.filter((r) => r.auto_status === 'auto_verified').length;
  say(`\nWrote ${n} row(s) to ${out}`);
  say(`static checks pass: ${pct(passStatic, n)} · auto_verified: ${pct(auto, n)}`);
  for (const lang of ['hi', 'sa'] as const) {
    const ok = rows.filter((r) => r.language === lang && r.static_check === 'pass');
    if (ok.length) {
      const pass = ok.filter((r) => r.script_check === 'pass').length;
      say(`US-2.2 script check (${lang}, accepted items): ${pct(pass, ok.length)} (target ≥ 95%)`);
    }
  }
  say(
    `AI calls: ${totals.calls} (${totals.failedCalls} failed) · cost $${(totals.costUsdMicros / 1e6).toFixed(4)}`,
  );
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
