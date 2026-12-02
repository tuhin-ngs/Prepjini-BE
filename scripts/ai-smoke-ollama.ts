/**
 * npm run ai:smoke:ollama -- [--count=3] [--language=en]
 *
 * Optional local check of the Ollama dev provider (AI-plan §4 item 4b, §7). Not part of CI.
 * Skips (exit 0) when Ollama is not running. Otherwise: generates a few questions with the local
 * writer model, runs the static checks, verifies each with the local checker model, embeds them,
 * and checks that every call attempt was reported with cost 0. No DB needed; nothing is saved.
 * Small CPU models are slow and make mistakes; this tests the plumbing, not question quality.
 *
 * Flags (all optional):
 *   --count=N        default 3 (1–10). How many questions to ask the writer model for.
 *   --language=xx    default en. One of the app languages (en, hi, sa); anything else → error.
 *   --verbose        default off. Also print each generated question as pretty JSON.
 * Models and URL come from .env: OLLAMA_URL (default http://localhost:11434), OLLAMA_GEN_MODEL
 * (writer), OLLAMA_VERIFY_MODEL (checker); embeddings use OLLAMA_EMBED_MODEL. Pull them first
 * with `ollama pull <model>`.
 *
 * Example output:
 *   writer gemma3:4b, checker qwen3:4b: 3 en question(s)…
 *   generate: 3 valid, 0 malformed (42 s)
 *     #1 static pass · key 1 · checker 1 (0.9) · 8 s
 *        From the top of a 60 m tower, the angle of elevation …
 *   embed: 3 × 768
 *   attempts reported: {"generate":1,"verify":3,"embed":1}, total cost 0 µUSD
 *   PASS
 * "key" and "checker" are option indexes (0 = A); they may disagree with small models, that's OK.
 *
 * PASS needs ALL of: at least 1 valid question, at least 1 passed the static checks, every
 * reported attempt cost 0, and every attempt was reported with provider 'ollama'.
 * Exit codes: 0 = PASS or SKIPPED (Ollama not reachable within 3 s); 1 = FAIL or an error (e.g. a
 * model is not pulled, or a call times out).
 * Cost: free (local models). Saves nothing; needs no Postgres or Redis.
 */
import { costUsdMicros, createGenerator, embeddingText, type AttemptRecord } from '../src/ai';
import { env } from '../src/config/env';
import { LANGUAGES, type Language } from '../src/shared/enums';
import { keyIndexOf, toBankItem } from '../src/modules/generation/mapper';
import { staticChecks } from '../src/modules/generation/staticChecks';
import { intArg, parseArgs, say } from './ai-eval/lib';

const main = async () => {
  // ---- 1. Flags.
  const args = parseArgs(process.argv.slice(2));
  const count = intArg(args.count, 3, 1, 10);
  const language = (args.language ?? 'en') as Language;
  if (!LANGUAGES.includes(language)) throw new Error(`--language must be one of ${LANGUAGES.join(', ')}`);

  // ---- 2. Is Ollama running? GET /api/tags (lists local models) with a 3 s timeout.
  // Not running is not an error: this check is optional, so print SKIPPED and exit 0.
  try {
    const res = await fetch(`${env.OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error(String(res.status));
  } catch {
    say(`SKIPPED: Ollama is not running at ${env.OLLAMA_URL}`);
    return;
  }

  // ---- 3. Ollama generator. The observer collects every call attempt in memory (instead of
  // writing ledger rows to a DB), so we can check below that metering reports them all.
  const attempts: AttemptRecord[] = [];
  const g = createGenerator({ provider: 'ollama', observer: (a) => void attempts.push(a) });
  say(
    `writer ${env.OLLAMA_GEN_MODEL}, checker ${env.OLLAMA_VERIFY_MODEL}: ${count} ${language} question(s)…`,
  );

  // ---- 4. Generate with a fixed, simple maths spec. `t` is a start time for the "(N s)" timings.
  let t = Date.now();
  const { items, rejected } = await g.generate({
    subject: 'Mathematics',
    chapter: 'Trigonometry',
    topic: 'Heights and distances',
    subtopic: 'Angle of elevation',
    subtopicDescription: 'Find heights and distances using the angle of elevation and tan ratios',
    grades: [10],
    language,
    difficulty: 2,
    count,
    avoidStems: [],
  });
  say(`generate: ${items.length} valid, ${rejected} malformed (${((Date.now() - t) / 1000).toFixed(0)} s)`);

  // ---- 5. Static checks + verification per question. The subtopic id is a dummy UUID because
  // nothing is saved; toBankItem just needs a bucket to build the item.
  const bucket = { subtopicId: '00000000-0000-7000-8000-000000000000', language, difficulty: 2 };
  // How many questions passed the static checks (PASS needs at least one).
  let passed = 0;
  for (const [i, q] of items.entries()) {
    const item = toBankItem(q, bucket, 'ollama');
    // No banned-phrase list passed → the built-in default list is used (no DB settings here).
    const check = staticChecks(item);
    if (check.ok) passed++;
    t = Date.now();
    const { result } = await g.verify({ stem: q.stem, options: q.options, language, grades: [10] });
    // One line per question: static result · key index · checker's choice (confidence) · time,
    // then the first 110 characters of the stem.
    say(
      `  #${i + 1} static ${check.ok ? 'pass' : `FAIL (${check.errors.map((e) => e.rule).join(', ')})`}` +
        ` · key ${keyIndexOf(item)} · checker ${result.chosenIndex} (${result.confidence})` +
        ` · ${((Date.now() - t) / 1000).toFixed(0)} s\n     ${q.stem.slice(0, 110)}`,
    );
    // Show up to 3 static-check errors to help debug the prompt or model.
    for (const e of check.errors.slice(0, 3)) say(`     ! ${e.rule} ${e.field}: ${e.message.slice(0, 120)}`);
    if (args.verbose) say(JSON.stringify(q, null, 2));
  }
  // ---- 6. Embed all questions in one call (same text format the dedupe step uses).
  const { vectors } = await g.embed(items.map((q) => embeddingText(q.stem, q.options)));
  say(`embed: ${vectors.length} × ${vectors[0]?.length ?? 0}`);

  // ---- 7. Metering check: price every reported attempt (local models must cost 0) and count
  // the attempts per purpose (generate / verify / embed).
  const costs = attempts.map((a) => costUsdMicros(a.model, a.inputTokens, a.outputTokens));
  const byPurpose = attempts.reduce<Record<string, number>>(
    (m, a) => ({ ...m, [a.purpose]: (m[a.purpose] ?? 0) + 1 }),
    {},
  );
  say(`attempts reported: ${JSON.stringify(byPurpose)}, total cost ${costs.reduce((a, b) => a + b, 0)} µUSD`);

  // ---- 8. Verdict (see "PASS needs ALL of" in the header).
  const ok =
    items.length > 0 &&
    passed > 0 &&
    costs.every((c) => c === 0) &&
    attempts.every((a) => a.provider === 'ollama');
  say(ok ? 'PASS' : 'FAIL');
  if (!ok) process.exitCode = 1;
};

// No DB/Redis connections to close here, so no .finally() is needed.
main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
