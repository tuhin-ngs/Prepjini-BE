/**
 * npm run ai:smoke:ollama -- [--count=3] [--language=en]
 *
 * Optional local check of the Ollama dev provider (AI-plan §4 item 4b, §7). Not part of CI.
 * Skips (exit 0) when Ollama is not running. Otherwise: generates a few questions with the local
 * writer model, runs the static checks, verifies each with the local checker model, embeds them,
 * and checks that every call attempt was reported with cost 0. No DB needed; nothing is saved.
 * Small CPU models are slow and make mistakes; this tests the plumbing, not question quality.
 */
import { costUsdMicros, createGenerator, embeddingText, type AttemptRecord } from '../src/ai';
import { env } from '../src/config/env';
import { LANGUAGES, type Language } from '../src/shared/enums';
import { keyIndexOf, toBankItem } from '../src/modules/generation/mapper';
import { staticChecks } from '../src/modules/generation/staticChecks';
import { intArg, parseArgs, say } from './ai-eval/lib';

const main = async () => {
  const args = parseArgs(process.argv.slice(2));
  const count = intArg(args.count, 3, 1, 10);
  const language = (args.language ?? 'en') as Language;
  if (!LANGUAGES.includes(language)) throw new Error(`--language must be one of ${LANGUAGES.join(', ')}`);

  try {
    const res = await fetch(`${env.OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error(String(res.status));
  } catch {
    say(`SKIPPED: Ollama is not running at ${env.OLLAMA_URL}`);
    return;
  }

  const attempts: AttemptRecord[] = [];
  const g = createGenerator({ provider: 'ollama', observer: (a) => void attempts.push(a) });
  say(
    `writer ${env.OLLAMA_GEN_MODEL}, checker ${env.OLLAMA_VERIFY_MODEL}: ${count} ${language} question(s)…`,
  );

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

  const bucket = { subtopicId: '00000000-0000-7000-8000-000000000000', language, difficulty: 2 };
  let passed = 0;
  for (const [i, q] of items.entries()) {
    const item = toBankItem(q, bucket, 'ollama');
    const check = staticChecks(item);
    if (check.ok) passed++;
    t = Date.now();
    const { result } = await g.verify({ stem: q.stem, options: q.options, language, grades: [10] });
    say(
      `  #${i + 1} static ${check.ok ? 'pass' : `FAIL (${check.errors.map((e) => e.rule).join(', ')})`}` +
        ` · key ${keyIndexOf(item)} · checker ${result.chosenIndex} (${result.confidence})` +
        ` · ${((Date.now() - t) / 1000).toFixed(0)} s\n     ${q.stem.slice(0, 110)}`,
    );
    for (const e of check.errors.slice(0, 3)) say(`     ! ${e.rule} ${e.field}: ${e.message.slice(0, 120)}`);
    if (args.verbose) say(JSON.stringify(q, null, 2));
  }
  const { vectors } = await g.embed(items.map((q) => embeddingText(q.stem, q.options)));
  say(`embed: ${vectors.length} × ${vectors[0]?.length ?? 0}`);

  const costs = attempts.map((a) => costUsdMicros(a.model, a.inputTokens, a.outputTokens));
  const byPurpose = attempts.reduce<Record<string, number>>(
    (m, a) => ({ ...m, [a.purpose]: (m[a.purpose] ?? 0) + 1 }),
    {},
  );
  say(`attempts reported: ${JSON.stringify(byPurpose)}, total cost ${costs.reduce((a, b) => a + b, 0)} µUSD`);

  const ok =
    items.length > 0 &&
    passed > 0 &&
    costs.every((c) => c === 0) &&
    attempts.every((a) => a.provider === 'ollama');
  say(ok ? 'PASS' : 'FAIL');
  if (!ok) process.exitCode = 1;
};

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
