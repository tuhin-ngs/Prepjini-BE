import { normalize, scriptRatio, validateKatex } from '../../content';
import type { Language } from '../../shared/enums';

/**
 * Static checks for one question (spec §6.6). Pure functions.
 *
 * OWNER: AI developer (AI-plan §4 S0–S1 item 5). This is the BE's first version so authored
 * questions can be validated in S1; the AI dev extends it (configurable banned phrases from
 * app_settings, batch longest-option rule, ...) WITHOUT changing the signature.
 */
export interface CheckItem {
  language: Language;
  stem: string;
  explanation: string;
  options: { content: string; isCorrect: boolean; rationale?: string | null }[];
}

/** One failed rule (returned to the client as VALIDATION_FAILED details). */
export interface CheckError {
  rule: 'schema' | 'length' | 'katex' | 'distinct_options' | 'script' | 'banned_phrase';
  field: string; // 'stem' | 'explanation' | 'options.2' | 'options.2.rationale'
  message: string;
}

/** ok = no errors. */
export interface CheckResult {
  ok: boolean;
  errors: CheckError[];
}

/** Length limits [min, max] in characters (spec §6.6) and script thresholds. */
export const LIMITS = { stem: [10, 800], option: [1, 300], explanation: [20, 1500] } as const;
export const MIN_DEVANAGARI = 0.6;
export const MIN_LATIN = 0.5;

/**
 * "All/none of the above", "both A and B" and Hindi + Sanskrit equivalents (spec §6.6).
 * Compared after normalize(). At runtime the list from app_settings is passed as the 2nd
 * argument of staticChecks(). The Sanskrit entries await confirmation by the Sanskrit reviewer
 * (AI-plan §11).
 *
 * Why banned: such options stop making sense when the FE shuffles the option order per student
 * ("above" may no longer be above), and they are a known weak MCQ pattern. An option fails if it
 * CONTAINS one of these phrases. This list is also the default `bannedPhrases` setting
 * (settings.ts), which admins can edit.
 */
export const DEFAULT_BANNED_PHRASES = [
  'all of the above',
  'none of the above',
  'both a and b',
  'all of these',
  'none of these',
  'उपरोक्त सभी',
  'इनमें से कोई नहीं',
  'उपर्युक्त सभी',
  'दोनों a और b',
  'उपरोक्त में से कोई नहीं',
  // Sanskrit (added by the AI dev; final list to be confirmed by the Sanskrit reviewer)
  // "all of the above" (masculine and neuter forms), then "none of the above" / "none of these".
  'सर्वे उपर्युक्ताः',
  'सर्वाणि उपर्युक्तानि',
  'उपर्युक्तेषु कोऽपि न',
  'एतेषु कोऽपि न',
  'एतेषु किमपि न',
];

/** Run every single-question rule; returns all failures (not just the first). */
export const staticChecks = (item: CheckItem, bannedPhrases = DEFAULT_BANNED_PHRASES): CheckResult => {
  const errors: CheckError[] = [];
  const add = (rule: CheckError['rule'], field: string, message: string) =>
    errors.push({ rule, field, message });

  // ---- schema: exactly 4 options, exactly 1 correct
  if (item.options.length !== 4) add('schema', 'options', 'A question needs exactly 4 options');
  if (item.options.filter((o) => o.isCorrect).length !== 1)
    add('schema', 'options', 'Exactly one option must be correct');

  // ---- lengths
  const len = (field: string, text: string, [min, max]: readonly [number, number]) => {
    const n = [...text.trim()].length;
    if (n < min || n > max) add('length', field, `Must be ${min}–${max} characters (now ${n})`);
  };
  len('stem', item.stem, LIMITS.stem);
  len('explanation', item.explanation, LIMITS.explanation);
  item.options.forEach((o, i) => len(`options.${i}`, o.content, LIMITS.option));

  // ---- maths renders everywhere
  const katex = (field: string, text: string | null | undefined) => {
    if (!text) return;
    for (const e of validateKatex(text).errors) add('katex', field, e.message);
  };
  katex('stem', item.stem);
  katex('explanation', item.explanation);
  item.options.forEach((o, i) => {
    katex(`options.${i}`, o.content);
    katex(`options.${i}.rationale`, o.rationale);
  });

  // ---- options distinct after normalisation
  const seen = new Map<string, number>();
  item.options.forEach((o, i) => {
    const key = normalize(o.content);
    const first = seen.get(key);
    if (first !== undefined) add('distinct_options', `options.${i}`, `Same as option ${first + 1}`);
    else seen.set(key, i);
  });

  // ---- script: hi/sa mostly Devanagari, en mostly Latin (maths excluded)
  const prose = [item.stem, ...item.options.map((o) => o.content)].join(' ');
  const ratio = scriptRatio(prose);
  if (ratio.devanagari + ratio.latin > 0) {
    if ((item.language === 'hi' || item.language === 'sa') && ratio.devanagari < MIN_DEVANAGARI) {
      add(
        'script',
        'stem',
        `Hindi/Sanskrit questions must be written in Devanagari (now ${pct(ratio.devanagari)})`,
      );
    }
    if (item.language === 'en' && ratio.latin < MIN_LATIN) {
      add('script', 'stem', `English questions must be written in Latin script (now ${pct(ratio.latin)})`);
    }
  }

  // ---- banned phrases in options
  const banned = bannedPhrases.map((p) => normalize(p));
  item.options.forEach((o, i) => {
    const text = normalize(o.content);
    const hit = banned.find((p) => text.includes(p));
    if (hit) add('banned_phrase', `options.${i}`, `Options like "${hit}" are not allowed`);
  });

  return { ok: errors.length === 0, errors };
};

const pct = (x: number) => `${Math.round(x * 100)}%`;

// ---------------------------------------------------------------------------------------------
// Batch rule (spec §6.6): the correct answer must not systematically be the longest option.
// ---------------------------------------------------------------------------------------------
// Why: AI models tend to write the right answer as the longest, most careful option. Students
// learn this pattern and can then guess the answer without knowing the topic. This rule looks at
// a whole batch (not one question) and fixes the pattern automatically. Added by the AI dev
// (AI-plan §4 S0–S1 item 5); processors/generate.ts calls batchChecks() after staticChecks().

/**
 * Share of a batch above which the correct option being the longest counts as "systematic".
 * 0.6 = 60%, the threshold given in the spec. If option lengths had nothing to do with the key,
 * the key would be the strictly longest of 4 options at most about 25% of the time, so above 60%
 * is clearly a pattern, not chance.
 */
export const LONGEST_CORRECT_MAX_SHARE = 0.6;

/**
 * true when the correct option is strictly longer than every other option.
 * Length = number of characters after normalize(), counted with [...s] so each Unicode code point
 * counts once (not each UTF-16 unit). A tie with another option → false.
 * Returns false when no option is marked correct.
 */
export const correctIsLongest = (item: Pick<CheckItem, 'options'>) => {
  const correct = item.options.find((o) => o.isCorrect);
  if (!correct) return false;
  const len = (s: string) => [...normalize(s)].length;
  return item.options.every((o) => o === correct || len(o.content) < len(correct.content));
};

/**
 * Fisher–Yates with an injectable random source (deterministic in tests).
 * Returns a shuffled COPY of `xs`; the input array is not changed.
 *
 * How Fisher–Yates works: walk from the last position down to the second. At position i, pick a
 * random position j between 0 and i (inclusive) and swap the two. Every possible order comes out
 * with the same probability (a fair shuffle), which simpler tricks such as
 * `sort(() => Math.random() - 0.5)` do not guarantee.
 *
 * @param xs     Items to shuffle.
 * @param random Function returning a number in [0, 1), like Math.random. Tests pass a seeded one.
 */
const shuffled = <T>(xs: readonly T[], random: () => number) => {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

/**
 * Batch-level check. If more than 60% of the items have the correct option as the longest one,
 * reshuffle the canonical option positions of every item (auto-fix, not a rejection).
 * Each option moves together with its `isCorrect` flag and `rationale`, so key and rationales
 * stay aligned. Returns new item objects; the input is not mutated.
 *
 * @param items  The batch of bank-shaped items (any type with `options`; other fields are kept).
 * @param random Random source for the shuffle (default Math.random; tests pass a fixed one).
 * @returns
 * - `items`: the items (reshuffled or not), in the same order as the input;
 * - `reshuffled`: true if the options were shuffled;
 * - `longestCorrectShare`: the measured share (0–1) BEFORE any shuffle, for logging.
 *
 * Steps:
 * 1. Empty batch → nothing to do.
 * 2. share = (items where the key is the longest option) / (all items).
 * 3. share ≤ 60% → no pattern; return a copy unchanged.
 * 4. share > 60% → shuffle the options of EVERY item (not only the offending ones), so the key's
 *    position becomes random again. Because whole option objects are moved, `isCorrect` (the key)
 *    and `rationale` travel with their `content`: the right answer stays right and each
 *    rationale still explains its own option. Note: shuffling changes positions, not lengths, so
 *    it removes the "key is always in the same place" signal; the FE also shuffles per student.
 */
export const batchChecks = <T extends Pick<CheckItem, 'options'>>(
  items: readonly T[],
  random: () => number = Math.random,
): { items: T[]; reshuffled: boolean; longestCorrectShare: number } => {
  // 1. empty batch
  if (items.length === 0) return { items: [], reshuffled: false, longestCorrectShare: 0 };
  // 2. measure the pattern
  const share = items.filter(correctIsLongest).length / items.length;
  // 3. not systematic → keep as is
  if (share <= LONGEST_CORRECT_MAX_SHARE)
    return { items: [...items], reshuffled: false, longestCorrectShare: share };
  // 4. systematic → reshuffle every item's options (each option keeps its isCorrect + rationale)
  return {
    items: items.map((it) => ({ ...it, options: shuffled(it.options, random) })),
    reshuffled: true,
    longestCorrectShare: share,
  };
};
