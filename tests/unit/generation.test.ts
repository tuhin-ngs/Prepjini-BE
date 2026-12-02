import { describe, expect, it } from 'vitest';
import type { GeneratedQuestion } from '../../src/ai';
import { keyIndexOf, stripOptionLabel, toBankItem } from '../../src/modules/generation/mapper';
import {
  batchChecks,
  correctIsLongest,
  staticChecks,
  type CheckItem,
} from '../../src/modules/generation/staticChecks';

const bucket = { subtopicId: 'sub-1', language: 'en' as const, difficulty: 2 };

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

  it('a generated item passes the BE static checks', () => {
    expect(staticChecks(toBankItem(gq(), bucket, 'm')).ok).toBe(true);
  });
});

describe('Sanskrit banned phrases (AI-plan §4 item 5)', () => {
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

  it.each(['सर्वे उपर्युक्ताः', 'एतेषु कोऽपि न', 'उपर्युक्तेषु कोऽपि न'])('rejects "%s"', (phrase) => {
    expect(staticChecks(sa(phrase)).errors.map((e) => e.rule)).toContain('banned_phrase');
  });

  it('accepts a normal Sanskrit option', () => {
    expect(staticChecks(sa('इति')).ok).toBe(true);
  });
});

describe('batchChecks: correct option not systematically the longest (spec §6.6)', () => {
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
  const normal = () => toBankItem(gq(), bucket, 'm');

  it('detects the longest correct option', () => {
    expect(correctIsLongest(longCorrect(2))).toBe(true);
    expect(correctIsLongest(normal())).toBe(false);
  });

  it('leaves a batch alone at ≤ 60%', () => {
    const items = [longCorrect(1), longCorrect(2), longCorrect(3), normal(), normal()];
    const r = batchChecks(items, () => 0);
    expect(r.reshuffled).toBe(false);
    expect(r.items).toEqual(items);
  });

  it('reshuffles above 60% and keeps key + rationale with their option', () => {
    const items = [longCorrect(1), longCorrect(2), longCorrect(3), normal()];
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

  it('handles an empty batch', () => {
    expect(batchChecks([])).toEqual({ items: [], reshuffled: false, longestCorrectShare: 0 });
  });
});
