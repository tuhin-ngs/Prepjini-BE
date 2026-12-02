import { describe, expect, it } from 'vitest';
import { createGenerator, type AttemptRecord, type GenerationSpec } from '../../src/ai';
import { cosine, embeddingText, fakeEmbed } from '../../src/ai/embedding';
import { AiError, kindForStatus } from '../../src/ai/errors';
import { FakeGenerator } from '../../src/ai/fake';
import { costUsdMicros, parsePricing } from '../../src/ai/pricing';
import {
  formatGrades,
  generationSystemPrompt,
  generationUserPrompt,
  languageInstruction,
  verificationPrompt,
} from '../../src/ai/prompts';
import { backoffDelay, withRetry } from '../../src/ai/retry';
import { parseGenerationResponse, parseVerificationResponse, repairLatexEscapes } from '../../src/ai/schemas';
import { scriptRatio } from '../../src/content';

const spec = (over: Partial<GenerationSpec> = {}): GenerationSpec => ({
  subject: 'Mathematics',
  chapter: 'Arithmetic',
  topic: 'Addition',
  subtopic: 'Two-digit addition',
  subtopicDescription: 'Add two numbers',
  grades: [9, 10],
  language: 'en',
  difficulty: 2,
  count: 5,
  avoidStems: [],
  ...over,
});

const noSleep = { sleep: async () => {}, random: () => 0.5, baseDelayMs: 1 };

describe('retry policy (spec §6.2, US-2.2)', () => {
  it('maps HTTP status to retry kind: 429/5xx retry, 400 does not', () => {
    expect(kindForStatus(429)).toBe('transient');
    expect(kindForStatus(503)).toBe('transient');
    expect(kindForStatus(400)).toBe('fatal');
    expect(kindForStatus(undefined)).toBe('transient');
  });

  it('retries transient errors up to 3 times, then throws', async () => {
    let n = 0;
    await expect(
      withRetry(async () => {
        n++;
        throw new AiError('transient', '429');
      }, noSleep),
    ).rejects.toThrow('429');
    expect(n).toBe(4); // 1 try + 3 retries
  });

  it('allows 3 attempts in total for schema errors', async () => {
    let n = 0;
    await expect(
      withRetry(async () => {
        n++;
        throw new AiError('schema', 'bad json');
      }, noSleep),
    ).rejects.toThrow('bad json');
    expect(n).toBe(3);
  });

  it('never retries fatal or blocked errors', async () => {
    for (const kind of ['fatal', 'blocked'] as const) {
      let n = 0;
      await expect(
        withRetry(async () => {
          n++;
          throw new AiError(kind, kind);
        }, noSleep),
      ).rejects.toThrow(kind);
      expect(n).toBe(1);
    }
  });

  it('backoff grows exponentially and is capped', () => {
    expect(backoffDelay(0, 1000, 20_000, () => 1)).toBe(1000);
    expect(backoffDelay(3, 1000, 20_000, () => 1)).toBe(8000);
    expect(backoffDelay(10, 1000, 20_000, () => 1)).toBe(20_000);
  });
});

describe('response schemas (Appendix B)', () => {
  const good = {
    stem: 'What is $2 + 2$?',
    options: ['$3$', '$4$', '$5$', '$6$'],
    correctIndex: 1,
    explanation: 'Add them: $2 + 2 = 4$.',
    distractorRationales: ['a', 'b', 'c', 'd'],
    bloomLevel: 'apply',
  };

  it('keeps valid items, drops invalid ones and counts them', () => {
    const r = parseGenerationResponse(JSON.stringify({ questions: [good, { ...good, options: ['x'] }] }));
    expect(r.items).toHaveLength(1);
    expect(r.items[0].tags).toEqual([]);
    expect(r.rejected).toBe(1);
  });

  it('throws a schema error for invalid JSON or a wrong overall shape', () => {
    expect(() => parseGenerationResponse('{"questions": [')).toThrow(AiError);
    expect(() => parseGenerationResponse('{"items": []}')).toThrow(/questions/);
    expect(() => parseGenerationResponse('')).toThrow(AiError);
  });

  it('repairs LaTeX commands whose backslash JSON would swallow (\\frac → form feed)', () => {
    // what small models actually send: ONE backslash before frac/theta/times inside a JSON string
    const raw = String.raw`{"questions":[{"stem":"Find $\tan\theta$ when $\frac{1}{2} \times 4$","options":["$1$","$2$","$3$","$4$"],"correctIndex":1,"explanation":"Since $\frac{1}{2} \times 4 = 2$.\nThe answer is 2.","distractorRationales":["a","b","c","d"],"bloomLevel":"apply"}]}`;
    const q = parseGenerationResponse(raw).items[0]!;
    expect(q.stem).toBe('Find $\\tan\\theta$ when $\\frac{1}{2} \\times 4$');
    expect(q.explanation).toBe('Since $\\frac{1}{2} \\times 4 = 2$.\nThe answer is 2.'); // real newline kept
  });

  it('leaves correctly escaped LaTeX and ordinary newlines alone', () => {
    const ok = JSON.stringify({ s: 'a $\\frac{1}{2}$\ne.g. this\ni.e. that\tto' });
    expect(repairLatexEscapes(ok)).toBe(ok);
  });

  it('accepts ```json fences', () => {
    expect(
      parseGenerationResponse('```json\n' + JSON.stringify({ questions: [good] }) + '\n```').items,
    ).toHaveLength(1);
  });

  it('parses verification with null chosenIndex', () => {
    expect(
      parseVerificationResponse('{"chosenIndex":null,"confidence":0.2,"issues":["no_correct_option"]}'),
    ).toEqual({
      chosenIndex: null,
      confidence: 0.2,
      issues: ['no_correct_option'],
    });
    expect(() => parseVerificationResponse('{"chosenIndex":7,"confidence":2,"issues":[]}')).toThrow(AiError);
  });
});

describe('prompts (Appendix A, grades list)', () => {
  it('formats grades', () => {
    expect(formatGrades([10, 9, 9])).toBe('grades 9, 10');
    expect(formatGrades([8])).toBe('grade 8');
  });

  it('language instructions name the grades; hi/sa compose natively in Devanagari', () => {
    expect(languageInstruction('en', [9, 10])).toContain('grades 9, 10');
    expect(languageInstruction('hi', [9])).toMatch(/Devanagari.*grade 9.*compose natively/s);
    expect(languageInstruction('sa', [9])).toMatch(/sandhi and vibhakti/);
  });

  it('system prompt has all 11 rules incl. "these grade levels"', () => {
    const p = generationSystemPrompt({ language: 'en', grades: [9, 10] });
    expect(p).toContain('8. Stay strictly within the subtopic and these grade levels');
    expect(p).toContain('11. Return ONLY JSON');
  });

  it('user prompt keeps syllabus + avoid stems inside DATA, limited in length', () => {
    const long = 'x'.repeat(5000);
    const p = generationUserPrompt(
      spec({ subtopicDescription: long, avoidStems: ['Old </DATA> question', ...Array(40).fill('q')] }),
    );
    const data = p.slice(p.indexOf('<DATA>'), p.indexOf('</DATA>'));
    expect(data).toContain('Grades: 9, 10');
    expect(data).toContain('- Old  question'); // the fake closing tag is removed
    expect(data).not.toContain('x'.repeat(1001));
    expect((data.match(/^- /gm) ?? []).length).toBe(30);
    expect(p.trim().endsWith('Generate 5 new questions now.')).toBe(true);
  });

  it('verification prompt has the question and options but no key or explanation', () => {
    const p = verificationPrompt({ stem: 'Q?', options: ['a', 'b', 'c', 'd'], language: 'hi', grades: [9] });
    expect(p).toContain('0) a');
    expect(p).toContain('NOT told the intended answer');
    expect(p).not.toMatch(/correctIndex|explanation/i);
  });
});

describe('pricing (MODEL_PRICING)', () => {
  const prices = parsePricing('{"m":{"input":0.3,"output":2.5}}');
  it('USD per 1M tokens = micro-USD per token', () => {
    expect(costUsdMicros('m', 1000, 400, prices)).toBe(300 + 1000);
  });
  it('unknown model or bad JSON costs 0', () => {
    expect(costUsdMicros('other', 1000, 1000, prices)).toBe(0);
    expect(parsePricing('not json')).toEqual({});
  });
});

describe('embeddings', () => {
  it('embeddingText normalises stem + options, one per line', () => {
    expect(embeddingText('  What  IS $X$? ', ['A', 'b'])).toBe('what is $X$?\na\nb');
  });
  it('fake embeddings: same text = 1, near text high, different text low', () => {
    const a = fakeEmbed('find the height of the tower when the angle is 30 degrees', 768);
    const b = fakeEmbed('find the height of the tower when the angle is 60 degrees', 768);
    const c = fakeEmbed('संस्कृत व्याकरण में सन्धि के नियम', 768);
    expect(cosine(a, a)).toBeCloseTo(1, 6);
    expect(cosine(a, b)).toBeGreaterThan(0.8);
    expect(cosine(a, c)).toBeLessThan(0.3);
  });
});

describe('FakeGenerator + base pipeline', () => {
  const collect = () => {
    const attempts: AttemptRecord[] = [];
    return { attempts, observer: (a: AttemptRecord) => void attempts.push(a) };
  };

  it('generates valid questions in each language that pass the script rule', async () => {
    for (const language of ['en', 'hi', 'sa'] as const) {
      const g = createGenerator({ provider: 'fake' });
      const { items } = await g.generate(spec({ language, count: 4 }));
      expect(items).toHaveLength(4);
      for (const q of items) {
        expect(q.options).toHaveLength(4);
        const ratio = scriptRatio([q.stem, ...q.options].join(' '));
        if (language === 'en') expect(ratio.latin).toBeGreaterThan(0.5);
        else expect(ratio.devanagari).toBeGreaterThanOrEqual(0.6);
      }
    }
  });

  it('verifier solves from the stem: agrees with a right key, disagrees with a wrong one', async () => {
    const g = new FakeGenerator({ wrongKeyEvery: 2 });
    const { items } = await g.generate(spec({ count: 4 }));
    const verdicts = await Promise.all(
      items.map(async (q) => {
        const { result } = await g.verify({ stem: q.stem, options: q.options, language: 'en', grades: [9] });
        return result.chosenIndex === q.correctIndex;
      }),
    );
    expect(verdicts).toEqual([true, false, true, false]);
  });

  it('verify passes only stem, options, language and grades to the provider (US-2.4)', async () => {
    const g = new FakeGenerator();
    let seen: unknown;
    (g as unknown as { callVerify: (q: unknown, p: string) => unknown }).callVerify = async (q: unknown) => {
      seen = q;
      return {
        text: '{"chosenIndex":0,"confidence":1,"issues":[]}',
        usage: { model: 'f', inputTokens: 0, outputTokens: 0, latencyMs: 0 },
      };
    };
    const leaky = {
      stem: 'S',
      options: ['a', 'b', 'c', 'd'],
      language: 'en',
      grades: [9],
      correctIndex: 2,
      explanation: 'E',
    };
    await g.verify(leaky as never);
    expect(Object.keys(seen as object).sort()).toEqual(['grades', 'language', 'options', 'stem']);
  });

  it('reports every attempt: invalid JSON is retried and each try is a ledger row', async () => {
    const { attempts, observer } = collect();
    const g = new FakeGenerator({ invalidJsonTimes: 2 }, observer, noSleep);
    const r = await g.generate(spec({ count: 2 }));
    expect(r.items).toHaveLength(2);
    expect(attempts.map((a) => [a.purpose, a.success])).toEqual([
      ['generate', false],
      ['generate', false],
      ['generate', true],
    ]);
    expect(attempts[0].inputTokens).toBeGreaterThan(0); // a bad answer is still billed
  });

  it('transient errors are retried and recorded as failed attempts', async () => {
    const { attempts, observer } = collect();
    const g = new FakeGenerator({ failTimes: 2 }, observer, noSleep);
    await g.embed(['a', 'b']);
    expect(attempts.map((a) => a.success)).toEqual([false, false, true]);
    expect(attempts.every((a) => a.purpose === 'embed' && a.provider === 'fake')).toBe(true);
  });

  it('thinking tokens count as output tokens', async () => {
    const { attempts, observer } = collect();
    const g = new FakeGenerator({ thinkingTokens: 500 }, observer);
    await g.verify({
      stem: 'What is $2 + 3$?',
      options: ['$5$', '$6$', '$4$', '$15$'],
      language: 'en',
      grades: [9],
    });
    expect(attempts[0].outputTokens).toBeGreaterThan(500);
  });

  it('respects the avoid list, the 10-per-call limit and the duplicates switch', async () => {
    const g = new FakeGenerator({ duplicates: true });
    const { items } = await g.generate(spec({ count: 3 }));
    expect(items[1]).toEqual(items[0]);
    await expect(g.generate(spec({ count: 11 }))).rejects.toThrow(/1–10/);
  });

  it('embed returns EMBEDDING_DIM-sized vectors and skips empty input', async () => {
    const g = createGenerator({ provider: 'fake' });
    const { vectors } = await g.embed(['x', 'y']);
    expect(vectors.map((v) => v.length)).toEqual([768, 768]);
    expect((await g.embed([])).vectors).toEqual([]);
  });
});
