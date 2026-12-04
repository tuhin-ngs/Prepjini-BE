/**
 * Unit tests for the REAL AI providers (Gemini, Ollama), provider selection and small helpers.
 * ai.test.ts covers the shared pipeline with the fake provider; this file covers the adapters
 * that talk to the outside world, so a mistake here would only show up with real (paid) calls.
 *
 * Nothing external is used: the Google SDK is replaced with vi.mock, Ollama's HTTP API with a
 * stubbed fetch, and retries never really sleep.
 *
 * What it proves:
 * - Gemini: credentials/model config errors, request settings (JSON schema, temperature,
 *   thinking budget, embedding size), thinking tokens billed as output, safety blocks not
 *   retried, 429/5xx/network retried, 400 not retried, Vertex AI mode.
 * - Ollama: request shape, token usage, unreachable server retried, missing model (404) is a
 *   clear fatal error, embedding falls back to the fake embedder when the model is missing.
 * - createGenerator picks the provider from config.
 * - verificationJson / failedVerificationJson, toPgVector, estimateTokens.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../../src/config/env';
import { createGenerator, type AttemptRecord, type GenerationSpec } from '../../src/ai';
import { estimateTokens } from '../../src/ai/base';
import { toPgVector } from '../../src/ai/embedding';
import { AiError } from '../../src/ai/errors';
import { GeminiGenerator } from '../../src/ai/gemini';
import { OllamaGenerator } from '../../src/ai/ollama';
import { failedVerificationJson, verificationJson } from '../../src/modules/generation/verify';

// ------------------------------------------------------------------ Google SDK mock
const sdk = vi.hoisted(() => {
  class ApiError extends Error {
    constructor(public status: number) {
      super(`api error ${status}`);
    }
  }
  return {
    ApiError,
    generateContent: vi.fn(),
    embedContent: vi.fn(),
    clientOptions: [] as unknown[],
  };
});

vi.mock('@google/genai', () => ({
  ApiError: sdk.ApiError,
  GoogleGenAI: class {
    models = { generateContent: sdk.generateContent, embedContent: sdk.embedContent };
    constructor(opts: unknown) {
      sdk.clientOptions.push(opts);
    }
  },
}));

// ------------------------------------------------------------------ helpers
/** env is a plain object; tests change a few keys and restore them afterwards. */
const mutableEnv = env as unknown as Record<string, unknown>;
const ENV_KEYS = [
  'GEMINI_API_KEY',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GEMINI_GEN_MODEL',
  'GEMINI_VERIFY_MODEL',
  'GEMINI_EMBED_MODEL',
  'GEMINI_VERIFY_THINKING_BUDGET',
  'OLLAMA_EMBED_MODEL',
  'OLLAMA_VERIFY_THINK',
];
let saved: Record<string, unknown> = {};

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, mutableEnv[k]]));
  Object.assign(mutableEnv, {
    GEMINI_API_KEY: 'test-key',
    GOOGLE_CLOUD_PROJECT: undefined,
    GOOGLE_CLOUD_LOCATION: undefined,
    GEMINI_GEN_MODEL: 'gen-model',
    GEMINI_VERIFY_MODEL: 'verify-model',
    GEMINI_EMBED_MODEL: 'embed-model',
    GEMINI_VERIFY_THINKING_BUDGET: undefined,
  });
  sdk.generateContent.mockReset();
  sdk.embedContent.mockReset();
  sdk.clientOptions.length = 0;
});

afterEach(() => {
  Object.assign(mutableEnv, saved);
  vi.unstubAllGlobals();
});

/** Retries without waiting; 2 transient retries so a test can see "retried, then gave up". */
const noWait = { sleep: async () => {}, random: () => 0.5, baseDelayMs: 1, transientRetries: 2 };

const spec = (over: Partial<GenerationSpec> = {}): GenerationSpec => ({
  subject: 'Maths',
  chapter: 'Trigonometry',
  topic: 'Heights and distances',
  subtopic: 'Angle of elevation',
  subtopicDescription: 'Use tan to find heights.',
  grades: [10],
  language: 'en',
  difficulty: 2,
  count: 1,
  avoidStems: [],
  ...over,
});

/** A valid one-question model reply (Appendix B.1). */
const generationReply = JSON.stringify({
  questions: [
    {
      stem: 'A tower casts a 10 m shadow when the sun is at $45^\\circ$. How tall is the tower?',
      options: ['10 m', '20 m', '5 m', '$10\\sqrt{3}$ m'],
      correctIndex: 0,
      explanation: 'Since $\\tan 45^\\circ = 1$, the height equals the shadow.',
      distractorRationales: ['Correct.', 'Doubled.', 'Halved.', 'Used tan 60°.'],
      bloomLevel: 'apply',
      tags: ['trig'],
    },
  ],
});
const verifyReply = JSON.stringify({ chosenIndex: 0, confidence: 0.9, issues: [] });
const verifyInput = {
  stem: 'What is $1+1$?',
  options: ['2', '3', '4', '5'],
  language: 'en' as const,
  grades: [3],
};

const collect = () => {
  const attempts: AttemptRecord[] = [];
  return { attempts, observer: (a: AttemptRecord) => void attempts.push(a) };
};

/** Expect a promise to reject with an AiError of this kind. */
const rejectsKind = async (p: Promise<unknown>, kind: AiError['kind']) => {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AiError);
  expect((err as AiError).kind).toBe(kind);
  return err as AiError;
};

// ================================================================== Gemini
describe('GeminiGenerator', () => {
  it('needs credentials: no key and no Vertex project → fatal at construction', () => {
    mutableEnv.GEMINI_API_KEY = undefined;
    expect(() => new GeminiGenerator()).toThrow(AiError);
    expect(() => new GeminiGenerator()).toThrow(/GEMINI_API_KEY/);
  });

  it('names the missing model variable for each purpose', () => {
    const g = new GeminiGenerator();
    mutableEnv.GEMINI_GEN_MODEL = undefined;
    mutableEnv.GEMINI_VERIFY_MODEL = undefined;
    mutableEnv.GEMINI_EMBED_MODEL = undefined;
    expect(() => g.modelFor('generate')).toThrow(/GEMINI_GEN_MODEL/);
    expect(() => g.modelFor('verify')).toThrow(/GEMINI_VERIFY_MODEL/);
    expect(() => g.modelFor('embed')).toThrow(/GEMINI_EMBED_MODEL/);
  });

  it('generate: JSON schema + temperature 0.7; thinking tokens are billed as output', async () => {
    sdk.generateContent.mockResolvedValue({
      text: generationReply,
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 30 },
      candidates: [{ finishReason: 'STOP' }],
    });
    const { attempts, observer } = collect();
    const res = await new GeminiGenerator(observer, noWait).generate(spec());

    expect(res.items).toHaveLength(1);
    expect(res.usage).toMatchObject({ model: 'gen-model', inputTokens: 100, outputTokens: 80 });
    const call = sdk.generateContent.mock.calls[0]![0];
    expect(call.model).toBe('gen-model');
    expect(call.config).toMatchObject({ responseMimeType: 'application/json', temperature: 0.7 });
    expect(call.config.systemInstruction).toBeTruthy();
    expect(call.config.responseJsonSchema).toBeTruthy();
    expect(attempts).toEqual([
      expect.objectContaining({ provider: 'gemini', purpose: 'generate', success: true, outputTokens: 80 }),
    ]);
  });

  it('verify: temperature 0; thinking budget sent only when configured', async () => {
    sdk.generateContent.mockResolvedValue({ text: verifyReply, usageMetadata: {} });
    const g = new GeminiGenerator(undefined, noWait);

    await g.verify(verifyInput);
    let config = sdk.generateContent.mock.calls[0]![0].config;
    expect(config).toMatchObject({ temperature: 0, responseMimeType: 'application/json' });
    expect(config.thinkingConfig).toBeUndefined();

    mutableEnv.GEMINI_VERIFY_THINKING_BUDGET = 0;
    const res = await g.verify(verifyInput);
    config = sdk.generateContent.mock.calls[1]![0].config;
    expect(config.thinkingConfig).toEqual({ thinkingBudget: 0 });
    expect(res.result).toEqual({ chosenIndex: 0, confidence: 0.9, issues: [] });
    expect(res.usage).toMatchObject({ inputTokens: 0, outputTokens: 0 }); // missing counts → 0
  });

  it.each([
    ['a blocked prompt', { promptFeedback: { blockReason: 'SAFETY' } }],
    ['an answer stopped for safety', { candidates: [{ finishReason: 'SAFETY' }] }],
    ['an answer stopped for recitation', { candidates: [{ finishReason: 'RECITATION' }] }],
  ])('%s → blocked, never retried, still metered', async (_name, reply) => {
    sdk.generateContent.mockResolvedValue({ text: generationReply, ...reply });
    const { attempts, observer } = collect();
    await rejectsKind(new GeminiGenerator(observer, noWait).generate(spec()), 'blocked');
    expect(sdk.generateContent).toHaveBeenCalledTimes(1);
    expect(attempts).toEqual([expect.objectContaining({ success: false, outputTokens: 0 })]);
  });

  it('429 / 503 are retried, then the call succeeds', async () => {
    sdk.generateContent
      .mockRejectedValueOnce(new sdk.ApiError(429))
      .mockRejectedValueOnce(new sdk.ApiError(503))
      .mockResolvedValue({ text: generationReply, usageMetadata: {} });
    const res = await new GeminiGenerator(undefined, noWait).generate(spec());
    expect(res.items).toHaveLength(1);
    expect(sdk.generateContent).toHaveBeenCalledTimes(3);
  });

  it('400 is fatal and not retried; the message holds only the status (no provider text)', async () => {
    sdk.generateContent.mockRejectedValue(new sdk.ApiError(400));
    const err = await rejectsKind(new GeminiGenerator(undefined, noWait).generate(spec()), 'fatal');
    expect(err.message).toBe('Gemini error 400');
    expect(sdk.generateContent).toHaveBeenCalledTimes(1);
  });

  it('a network failure is transient: retried, then given up', async () => {
    sdk.generateContent.mockRejectedValue(new TypeError('fetch failed'));
    await rejectsKind(new GeminiGenerator(undefined, noWait).generate(spec()), 'transient');
    expect(sdk.generateContent).toHaveBeenCalledTimes(3); // 1 try + 2 retries (noWait)
  });

  it('embed: SEMANTIC_SIMILARITY, EMBEDDING_DIM numbers, estimated tokens', async () => {
    const dim = env.EMBEDDING_DIM;
    sdk.embedContent.mockResolvedValue({
      embeddings: [{ values: Array(dim).fill(0.1) }, { values: Array(dim).fill(0.2) }],
    });
    const res = await new GeminiGenerator(undefined, noWait).embed(['abcd', 'efghijkl']);
    expect(res.vectors).toHaveLength(2);
    expect(res.vectors[0]).toHaveLength(dim);
    expect(res.usage).toMatchObject({ model: 'embed-model', inputTokens: 3, outputTokens: 0 });
    expect(sdk.embedContent.mock.calls[0]![0].config).toMatchObject({
      taskType: 'SEMANTIC_SIMILARITY',
      outputDimensionality: dim,
    });
  });

  it('embed: a wrong vector size is fatal (it would not fit the pgvector column)', async () => {
    sdk.embedContent.mockResolvedValue({ embeddings: [{ values: [0.1, 0.2] }] });
    await rejectsKind(new GeminiGenerator(undefined, noWait).embed(['x']), 'fatal');
  });

  it('uses the Developer API with a key, Vertex AI (Mumbai by default) without one', async () => {
    sdk.generateContent.mockResolvedValue({ text: verifyReply });
    await new GeminiGenerator(undefined, noWait).verify(verifyInput);
    expect(sdk.clientOptions[0]).toEqual({ apiKey: 'test-key' });

    mutableEnv.GEMINI_API_KEY = undefined;
    mutableEnv.GOOGLE_CLOUD_PROJECT = 'my-project';
    await new GeminiGenerator(undefined, noWait).verify(verifyInput);
    expect(sdk.clientOptions[1]).toEqual({ vertexai: true, project: 'my-project', location: 'asia-south1' });
  });
});

// ================================================================== Ollama
/** A fetch stub that answers each call with the next queued response. */
const fetchQueue = (...replies: (Response | Error)[]) => {
  const fn = vi.fn(async () => {
    const next = replies.length > 1 ? replies.shift()! : replies[0]!;
    if (next instanceof Error) throw next;
    return next.clone();
  });
  vi.stubGlobal('fetch', fn);
  return fn;
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('OllamaGenerator', () => {
  it('generate: POST /api/chat with the schema, no streaming, temperature 0.7; usage from Ollama counts', async () => {
    const fetchFn = fetchQueue(
      json({ message: { content: generationReply }, prompt_eval_count: 40, eval_count: 60 }),
    );
    const res = await new OllamaGenerator(undefined, noWait).generate(spec());

    expect(res.items).toHaveLength(1);
    expect(res.usage).toMatchObject({ model: env.OLLAMA_GEN_MODEL, inputTokens: 40, outputTokens: 60 });
    const [url, init] = fetchFn.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe(`${env.OLLAMA_URL}/api/chat`);
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ model: env.OLLAMA_GEN_MODEL, stream: false, options: { temperature: 0.7 } });
    expect(body.format).toBeTruthy();
    expect(body.think).toBeUndefined();
  });

  it('verify: temperature 0 and the think switch from config', async () => {
    mutableEnv.OLLAMA_VERIFY_THINK = true;
    const fetchFn = fetchQueue(json({ message: { content: verifyReply } }));
    const res = await new OllamaGenerator(undefined, noWait).verify(verifyInput);
    expect(res.result.chosenIndex).toBe(0);
    const body = JSON.parse(String((fetchFn.mock.calls[0]! as unknown as [string, RequestInit])[1].body));
    expect(body).toMatchObject({ model: env.OLLAMA_VERIFY_MODEL, options: { temperature: 0 }, think: true });
  });

  it('server not running → transient, retried, then given up', async () => {
    const fetchFn = fetchQueue(new TypeError('connect ECONNREFUSED'));
    const err = await rejectsKind(new OllamaGenerator(undefined, noWait).generate(spec()), 'transient');
    expect(err.message).toMatch(/not reachable/);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it('model not pulled (404) → fatal with an "ollama pull" hint, not retried', async () => {
    const fetchFn = fetchQueue(new Response('model "gemma3:4b" not found', { status: 404 }));
    const err = await rejectsKind(new OllamaGenerator(undefined, noWait).generate(spec()), 'fatal');
    expect(err.message).toMatch(/ollama pull/);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('500 → transient (retried)', async () => {
    const fetchFn = fetchQueue(new Response('boom', { status: 500 }));
    await rejectsKind(new OllamaGenerator(undefined, noWait).generate(spec()), 'transient');
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it('embed model missing (404) → falls back to fake embeddings and stops calling Ollama', async () => {
    mutableEnv.OLLAMA_EMBED_MODEL = 'embeddinggemma';
    const fetchFn = fetchQueue(new Response('not found', { status: 404 }));
    const g = new OllamaGenerator(undefined, noWait);

    const first = await g.embed(['a question', 'another']);
    expect(first.vectors).toHaveLength(2);
    expect(first.vectors[0]).toHaveLength(env.EMBEDDING_DIM);
    expect(g.modelFor('embed')).toMatch(/fake-embed/);

    await g.embed(['third']);
    expect(fetchFn).toHaveBeenCalledTimes(1); // only the first 404, then the fallback
  });

  it('no embed model configured → fake embeddings without any HTTP call', async () => {
    mutableEnv.OLLAMA_EMBED_MODEL = '';
    const fetchFn = fetchQueue(json({}));
    const res = await new OllamaGenerator(undefined, noWait).embed(['x']);
    expect(res.vectors[0]).toHaveLength(env.EMBEDDING_DIM);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('embed model present → real vectors from /api/embed', async () => {
    mutableEnv.OLLAMA_EMBED_MODEL = 'embeddinggemma';
    const vec = Array(env.EMBEDDING_DIM).fill(0.5);
    const fetchFn = fetchQueue(json({ embeddings: [vec], prompt_eval_count: 7 }));
    const res = await new OllamaGenerator(undefined, noWait).embed(['x']);
    expect(res.vectors).toEqual([vec]);
    expect(res.usage).toMatchObject({ model: 'embeddinggemma', inputTokens: 7 });
    expect((fetchFn.mock.calls[0]! as unknown as [string])[0]).toBe(`${env.OLLAMA_URL}/api/embed`);
  });
});

// ================================================================== provider selection + helpers
describe('createGenerator (AI_PROVIDER)', () => {
  it('returns the requested provider', () => {
    expect(createGenerator({ provider: 'fake' }).provider).toBe('fake');
    expect(createGenerator({ provider: 'ollama' }).provider).toBe('ollama');
    expect(createGenerator({ provider: 'gemini' }).provider).toBe('gemini');
  });

  it('gemini without credentials fails at once (not on the first job)', () => {
    mutableEnv.GEMINI_API_KEY = undefined;
    expect(() => createGenerator({ provider: 'gemini' })).toThrow(AiError);
  });
});

describe('verification JSON (stored in questions.verification)', () => {
  it('verificationJson records the model, prompt version, both answers and the issues', () => {
    const v = verificationJson(
      { chosenIndex: 2, confidence: 0.8, issues: ['ambiguous'] },
      1,
      'm',
      'v1',
      false,
    );
    expect(v).toMatchObject({
      model: 'm',
      promptVersion: 'v1',
      chosenIndex: 2,
      keyIndex: 1,
      match: false,
      confidence: 0.8,
      issues: ['ambiguous'],
    });
    expect(new Date(v.checkedAt).toISOString()).toBe(v.checkedAt);
  });

  it('failedVerificationJson marks a verification that could not run', () => {
    expect(failedVerificationJson(0, 'm', 'v1')).toMatchObject({
      chosenIndex: null,
      keyIndex: 0,
      match: false,
      confidence: 0,
      issues: ['verification_failed'],
    });
  });
});

describe('small AI helpers', () => {
  it('toPgVector writes pgvector text form', () => {
    expect(toPgVector([0.1, -2, 3])).toBe('[0.1,-2,3]');
  });

  it('estimateTokens ≈ 4 characters per token, rounded up', () => {
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcd', 'e')).toBe(2);
    expect(estimateTokens()).toBe(0);
  });
});
