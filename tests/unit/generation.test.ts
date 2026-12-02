/**
 * Unit tests for the pure parts of the generation module (src/modules/generation):
 * mapper.ts (model answer → question-bank shape) and staticChecks.ts (spec §6.6 quality rules).
 *
 * What it proves (AI-plan §4 items 5 and S2, §7 Testing; spec §6.6):
 * - toBankItem keeps every option together with its correct flag and its rationale, trims the
 *   tag list, and removes "(A)" / "b." style labels models sometimes add.
 * - A normal generated question passes the same static checks teacher-authored questions use.
 * - The Sanskrit "all/none of the above" phrases are rejected.
 * - batchChecks fixes the "correct answer is always the longest option" pattern (a give-away
 *   that lets students guess) by reshuffling options when it happens in more than 60% of a batch.
 *
 * How to run: `npm test` (unit suite) or `npx vitest run tests/unit/generation.test.ts`.
 * Needs nothing external: no DB, no Redis, no AI provider.
 */
import { describe, expect, it } from 'vitest';
import type { GeneratedQuestion } from '../../src/ai';
import { keyIndexOf, stripOptionLabel, toBankItem } from '../../src/modules/generation/mapper';
import {
  batchChecks,
  correctIsLongest,
  staticChecks,
  type CheckItem,
} from '../../src/modules/generation/staticChecks';

/** The bucket (subtopic + language + difficulty) generated items belong to; ids are fake. */
const bucket = { subtopicId: 'sub-1', language: 'en' as const, difficulty: 2 };

/**
 * One valid question in the MODEL's shape (options array + correctIndex + rationales array).
 * Key is option 1 ($19$). It has 6 tags on purpose, to test that only 5 are kept.
 * Pass `over` to change single fields.
 */
const gq = (over: Partial<GeneratedQuestion> = {}): GeneratedQuestion => ({
  stem: 'What is the value of $12 + 7$?',
  options: ['$18$', '$19$', '$20$', '$29$'],
  correctIndex: 1,
  explanation: 'Add them step by step: $12 + 7 = 19$.',
  distractorRationales: ['r0', 'r1', 'r2', 'r3'],
  bloomLevel: 'apply',
  tags: ['a', 'b', 'c', 'd', 'e', 'f'],
  ...over,
});

describe('toBankItem (model shape → bank shape)', () => {
  // Scenario: convert the model's parallel arrays into the bank's option objects.
  // Expect: option i gets rationale i and isCorrect only when i === correctIndex (so the key and
  // the rationales can never be shifted onto the wrong option); keyIndexOf finds the key again
  // (1); the 6 tags are cut to 5; and the bucket fields + model name are copied onto the item.
  it('maps options, key and rationales by index; keeps ≤ 5 tags', () => {
    const item = toBankItem(gq(), bucket, 'gemini-x');
    expect(item.options).toEqual([
      { content: '$18$', isCorrect: false, rationale: 'r0' },
      { content: '$19$', isCorrect: true, rationale: 'r1' },
      { content: '$20$', isCorrect: false, rationale: 'r2' },
      { content: '$29$', isCorrect: false, rationale: 'r3' },
    ]);
    expect(keyIndexOf(item)).toBe(1);
    expect(item.tags).toHaveLength(5);
    expect(item).toMatchObject({ subtopicId: 'sub-1', language: 'en', difficulty: 2, aiModel: 'gemini-x' });
  });

  // Scenario: models sometimes prefix options/rationales with labels: "(A) ", " B) ", "c. ",
  // "D: ". The UI shows its own A–D letters, so these would appear twice ("A. (A) 50 m").
  // Expect: the labels are removed (also from rationales) while maths like `$50\tan 70^\circ$`
  // and a normal word ("Apples") stay as they are. "A cat sat" is untouched because "A"
  // followed by a space (no ")", "." or ":") is a normal English word, not a label.
  it('strips option labels the model added ("(A) …", "b. …"), keeps normal text', () => {
    const item = toBankItem(
      gq({
        options: ['(A) 50 m', ' B) $50\\tan 70^\\circ$ m', 'c. 70 m', 'Apples'],
        distractorRationales: ['(A) given distance', 'B) right', 'x', 'D: wrong'],
      }),
      bucket,
      'm',
    );
    expect(item.options.map((o) => o.content)).toEqual(['50 m', '$50\\tan 70^\\circ$ m', '70 m', 'Apples']);
    expect(item.options.map((o) => o.rationale)).toEqual(['given distance', 'right', 'x', 'wrong']);
    expect(stripOptionLabel('A cat sat')).toBe('A cat sat'); // "A" without ) . : is a word
  });

  // Scenario: a normal generated question, converted to the bank shape.
  // Expect: it passes the same static checks the BE uses for teacher-authored questions
  // (lengths, KaTeX, distinct options, script, banned phrases). If this failed, every AI
  // question would be rejected.
  it('a generated item passes the BE static checks', () => {
    expect(staticChecks(toBankItem(gq(), bucket, 'm')).ok).toBe(true);
  });
});

// "All of the above" style options are banned (spec §6.6); this covers the Sanskrit versions
// added by the AI developer (AI-plan §4 item 5).
describe('Sanskrit banned phrases (AI-plan §4 item 5)', () => {
  /**
   * A valid Sanskrit question ("In 'Rama goes to the forest', who is the doer?", key = रामः)
   * whose 4th option is `option`, so each test only changes that one option.
   */
  const sa = (option: string): CheckItem => ({
    language: 'sa',
    stem: 'रामः वनं गच्छति इति वाक्ये कर्ता कः?',
    explanation: 'वाक्ये रामः इति पदं कर्ता अस्ति, अतः तदेव उत्तरम्।',
    options: [
      { content: 'रामः', isCorrect: true },
      { content: 'वनम्', isCorrect: false },
      { content: 'गच्छति', isCorrect: false },
      { content: option, isCorrect: false },
    ],
  });

  // One test per phrase: "all of the above", "none of these", "none of the above" in Sanskrit.
  // Expect: each one produces a 'banned_phrase' error.
  it.each(['सर्वे उपर्युक्ताः', 'एतेषु कोऽपि न', 'उपर्युक्तेषु कोऽपि न'])('rejects "%s"', (phrase) => {
    expect(staticChecks(sa(phrase)).errors.map((e) => e.rule)).toContain('banned_phrase');
  });

  // Control case: an ordinary Sanskrit word as the 4th option → no errors at all, so the
  // banned-phrase rule does not create false alarms on normal Sanskrit text.
  it('accepts a normal Sanskrit option', () => {
    expect(staticChecks(sa('इति')).ok).toBe(true);
  });
});

// Spec §6.6: if the correct option is the longest one too often, students learn to "pick the
// longest". batchChecks measures the share in a batch and reshuffles above 60%.
describe('batchChecks: correct option not systematically the longest (spec §6.6)', () => {
  /**
   * A bank item whose correct option (index 1, "$i$ is the exact answer") is clearly the longest.
   * Its rationale is 'RIGHT' so we can later check the rationale moved WITH the correct option.
   * `i` only makes each item slightly different.
   */
  const longCorrect = (i: number) =>
    toBankItem(
      gq({
        options: ['$1$', `$${i}$ is the exact answer`, '$3$', '$4$'],
        correctIndex: 1,
        distractorRationales: ['w0', 'RIGHT', 'w2', 'w3'],
      }),
      bucket,
      'm',
    );
  /** A bank item where all options have similar length (correct is NOT the longest). */
  const normal = () => toBankItem(gq(), bucket, 'm');

  // Expect: correctIsLongest is true for the long-answer item and false for the normal one.
  it('detects the longest correct option', () => {
    expect(correctIsLongest(longCorrect(2))).toBe(true);
    expect(correctIsLongest(normal())).toBe(false);
  });

  // Scenario: 3 of 5 items have the longest correct option = exactly 60%.
  // Expect: the limit is "above 60%", so nothing is reshuffled and the items come back unchanged.
  // (random always returns 0, but it is not used because no reshuffle happens.)
  it('leaves a batch alone at ≤ 60%', () => {
    const items = [longCorrect(1), longCorrect(2), longCorrect(3), normal(), normal()];
    const r = batchChecks(items, () => 0);
    expect(r.reshuffled).toBe(false);
    expect(r.items).toEqual(items);
  });

  // Scenario: 3 of 4 items = 75% → above the 60% limit → every item's options are reshuffled.
  // Steps: a seeded pseudo-random generator (Park–Miller: s = s × 16807 mod 2^31−1) makes the
  // shuffle repeatable, so the test never flakes.
  // Expect, for every item:
  //  - the same set of options (sorted by text, compared with the original): nothing lost/added,
  //    and each option still has its own isCorrect flag and rationale;
  //  - for the 3 long-answer items, the correct option still carries rationale 'RIGHT';
  //  - at least one item's key position actually changed (the shuffle did something);
  //  - the input array was not modified (the original key is still at index 1).
  it('reshuffles above 60% and keeps key + rationale with their option', () => {
    const items = [longCorrect(1), longCorrect(2), longCorrect(3), normal()];
    // Seed for the repeatable random number generator below.
    let s = 7;
    const random = () => (s = (s * 16807) % 2147483647) / 2147483647;
    const r = batchChecks(items, random);
    expect(r.reshuffled).toBe(true);
    expect(r.longestCorrectShare).toBe(0.75);
    for (const [i, it] of r.items.entries()) {
      expect([...it.options].sort((a, b) => a.content.localeCompare(b.content))).toEqual(
        [...items[i].options].sort((a, b) => a.content.localeCompare(b.content)),
      );
      const correct = it.options.find((o) => o.isCorrect)!;
      if (i < 3) expect(correct.rationale).toBe('RIGHT');
    }
    expect(r.items.some((it, i) => keyIndexOf(it) !== keyIndexOf(items[i]))).toBe(true);
    expect(keyIndexOf(items[0])).toBe(1); // input not mutated
  });

  // Edge case: an empty batch (e.g. every item failed static checks) must not divide by zero.
  // Expect: no items, no reshuffle, share 0.
  it('handles an empty batch', () => {
    expect(batchChecks([])).toEqual({ items: [], reshuffled: false, longestCorrectShare: 0 });
  });
});
