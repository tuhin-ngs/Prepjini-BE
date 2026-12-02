import { env } from '../config/env';
import type { AiPurpose, Language } from '../shared/enums';
import { BaseGenerator, estimateTokens, type RawResult } from './base';
import { fakeEmbed } from './embedding';
import { AiError } from './errors';
import type { RetryOptions } from './retry';
import type { AttemptObserver, GeneratedQuestion, GenerationSpec, VerifyInput } from './types';

/**
 * FakeGenerator: deterministic fixtures for tests, CI and FE work without an API key
 * (AI_PROVIDER=fake). It writes real-looking addition questions in en/hi/sa, and its verifier
 * really solves them from the stem (it never sees the key), so the whole pipeline is exercised.
 * "Chaos" options make it misbehave on purpose so every pipeline branch can be tested.
 */
export interface FakeOptions {
  /** Every n-th generated item gets a WRONG key (the verifier then disagrees). */
  wrongKeyEvery?: number;
  /** The 2nd item of each batch repeats the 1st (exact duplicate). */
  duplicates?: boolean;
  /** Make the correct option the longest one (triggers the batch reshuffle rule). */
  longestCorrect?: boolean;
  /** First n provider calls throw a transient (429-like) error. */
  failTimes?: number;
  /** First n generate calls return invalid JSON (tests the schema retry). */
  invalidJsonTimes?: number;
  /** Extra "thinking" tokens reported on verify (tests cost maths). */
  thinkingTokens?: number;
  /** Start value for the deterministic sequence. */
  seed?: number;
}

// Several wordings per language so fake questions are not near-duplicates of each other.
// Every stem contains "$a + b$": that is what the fake verifier solves.
const STEMS: Record<Language, ((a: number, b: number) => string)[]> = {
  en: [
    (a, b) => `What is the value of $${a} + ${b}$?`,
    (a, b) => `A shop sold ${a} pens in the morning and ${b} in the evening. Work out $${a} + ${b}$.`,
    (a, b) => `Riya has ${a} marbles and wins ${b} more today. How many is that, i.e. $${a} + ${b}$?`,
  ],
  hi: [
    (a, b) => `$${a} + ${b}$ का मान क्या है?`,
    (a, b) => `एक दुकान ने सुबह ${a} और शाम को ${b} पेन बेचे। $${a} + ${b}$ ज्ञात कीजिए।`,
    (a, b) => `रिया के पास ${a} कंचे हैं और उसे ${b} और मिलते हैं। कुल कितने हुए, अर्थात् $${a} + ${b}$?`,
  ],
  sa: [
    (a, b) => `$${a} + ${b}$ इत्यस्य मानं किम् अस्ति?`,
    (a, b) => `आपणे प्रातः ${a} सायं च ${b} लेखन्यः विक्रीताः। $${a} + ${b}$ गणयत।`,
    (a, b) => `रमायाः समीपे ${a} गोलकानि सन्ति, सा ${b} अधिकानि प्राप्नोति। $${a} + ${b}$ कति?`,
  ],
};
const EXPLAIN: Record<Language, (a: number, b: number) => string> = {
  en: (a, b) => `Add the two numbers step by step: $${a} + ${b} = ${a + b}$.`,
  hi: (a, b) => `दोनों संख्याओं को जोड़िए: $${a} + ${b} = ${a + b}$, इसलिए यही सही उत्तर है।`,
  sa: (a, b) => `उभयोः सङ्ख्ययोः योगः क्रियते: $${a} + ${b} = ${a + b}$, अतः एतत् उत्तरम्।`,
};
const WHY: Record<Language, { right: string; wrong: string }> = {
  en: { right: 'Correct: this is the sum.', wrong: 'An off-by-one or carry mistake.' },
  hi: { right: 'सही: यही योगफल है।', wrong: 'हासिल या गिनती की गलती।' },
  sa: { right: 'सम्यक्: अयमेव योगः।', wrong: 'गणने दोषः अस्ति।' },
};

export class FakeGenerator extends BaseGenerator {
  readonly provider = 'fake' as const;
  private seq: number | undefined;
  private calls = 0;
  private generateCalls = 0;
  private items = 0;

  constructor(
    private readonly opts: FakeOptions = {},
    observer?: AttemptObserver,
    retry: RetryOptions = { baseDelayMs: 0 },
  ) {
    super(observer, retry);
    this.seq = opts.seed;
  }

  /**
   * Without an explicit seed, start from the bucket (subtopic + language + difficulty), so each
   * bucket gets its own questions; the same bucket always gets the same sequence (deterministic).
   */
  private seedFor(spec: GenerationSpec) {
    if (this.seq !== undefined) return;
    let h = 7;
    for (const ch of `${spec.subtopic}|${spec.language}|${spec.difficulty}`)
      h = (h * 31 + ch.charCodeAt(0)) % 2147483646;
    this.seq = h + 1;
  }

  modelFor(purpose: AiPurpose) {
    return `fake-${purpose}`;
  }

  private maybeFail() {
    this.calls++;
    if (this.calls <= (this.opts.failTimes ?? 0)) throw new AiError('transient', 'Fake 429', 429);
  }

  private next() {
    this.seq = ((this.seq ?? 1) * 48271) % 2147483647;
    return this.seq;
  }

  private makeQuestion(spec: GenerationSpec): GeneratedQuestion {
    this.items++;
    const scale = spec.difficulty === 1 ? 20 : spec.difficulty === 2 ? 200 : 2000;
    const a = (this.next() % scale) + 2;
    const b = (this.next() % scale) + 2;
    const sum = a + b;
    const values = [sum, sum + 1, sum - 1, sum + 10];
    const correctPos = this.items % 4;
    // place the correct value at correctPos, distractors elsewhere
    const ordered = [values[1], values[2], values[3]];
    ordered.splice(correctPos, 0, sum);
    const options = ordered.map((v, i) =>
      this.opts.longestCorrect && i === correctPos && spec.language === 'en' ? `$${v}$ exactly` : `$${v}$`,
    );
    const wrong = this.opts.wrongKeyEvery && this.items % this.opts.wrongKeyEvery === 0;
    const correctIndex = wrong ? (correctPos + 1) % 4 : correctPos;
    const why = WHY[spec.language];
    return {
      stem: STEMS[spec.language][this.items % STEMS[spec.language].length]!(a, b),
      options,
      correctIndex,
      explanation: EXPLAIN[spec.language](a, b),
      distractorRationales: options.map((_, i) => (i === correctIndex ? why.right : why.wrong)),
      bloomLevel: 'apply',
      tags: ['addition'],
    };
  }

  protected async callGenerate(spec: GenerationSpec, system: string, user: string): Promise<RawResult> {
    this.maybeFail();
    this.generateCalls++;
    this.seedFor(spec);
    const usage = {
      model: this.modelFor('generate'),
      inputTokens: estimateTokens(system, user),
      outputTokens: 0,
      latencyMs: 1,
    };
    if (this.generateCalls <= (this.opts.invalidJsonTimes ?? 0)) return { text: '{"questions": [', usage };
    const avoid = new Set(spec.avoidStems);
    const questions: GeneratedQuestion[] = [];
    while (questions.length < spec.count) {
      const q = this.makeQuestion(spec);
      if (!avoid.has(q.stem)) questions.push(q);
    }
    if (this.opts.duplicates && questions.length > 1) questions[1] = { ...questions[0] };
    const text = JSON.stringify({ questions });
    usage.outputTokens = estimateTokens(text);
    return { text, usage };
  }

  /** Solves "$a + b$" from the stem itself (independent of the key, like a real verifier). */
  protected async callVerify(q: VerifyInput, prompt: string): Promise<RawResult> {
    this.maybeFail();
    const m = /\$(\d+) \+ (\d+)\$/.exec(q.stem);
    const sum = m ? Number(m[1]) + Number(m[2]) : NaN;
    const idx = q.options.findIndex((o) => new RegExp(`^\\$${sum}\\$`).test(o.trim()));
    const result =
      idx >= 0
        ? { chosenIndex: idx, confidence: 0.95, issues: [] }
        : { chosenIndex: null, confidence: 0.3, issues: ['no_correct_option'] };
    const text = JSON.stringify(result);
    return {
      text,
      usage: {
        model: this.modelFor('verify'),
        inputTokens: estimateTokens(prompt),
        outputTokens: estimateTokens(text) + (this.opts.thinkingTokens ?? 0),
        latencyMs: 1,
      },
    };
  }

  protected async callEmbed(texts: string[]) {
    this.maybeFail();
    return {
      vectors: texts.map((t) => fakeEmbed(t, env.EMBEDDING_DIM)),
      usage: {
        model: this.modelFor('embed'),
        inputTokens: estimateTokens(...texts),
        outputTokens: 0,
        latencyMs: 1,
      },
    };
  }
}
