/**
 * Unit tests for the streaming Ollama provider (src/ai/ollama.ts), with a stubbed global fetch.
 *
 * What it proves:
 * - readNdjson joins lines that arrive split across network chunks;
 * - a streamed reply is joined and token counts come from the final `done` line;
 * - the request streams, sets num_ctx + keep_alive, and turns thinking off for generate;
 * - an idle stream (nothing for OLLAMA_IDLE_TIMEOUT_MS) fails with an honest "sent nothing"
 *   message, while a refused connection says "not reachable";
 * - Ollama retries a transient error only once by default.
 *
 * How to run: `npm test` or `npx vitest run tests/unit/ollama.test.ts`. No Ollama needed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../../src/config/env';
import { OllamaGenerator, readNdjson } from '../../src/ai/ollama';

const enc = new TextEncoder();
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };

/** A ReadableStream that emits `parts` and then closes (or stays open forever when `hang`). */
const streamOf = (parts: string[], hang = false) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of parts) c.enqueue(enc.encode(p));
      if (!hang) c.close();
    },
  });

/** NDJSON reply for a verify call, split mid-line on purpose. */
const verifyReply = () => {
  const answer = JSON.stringify({ chosenIndex: 1, confidence: 0.9, issues: [] });
  const half = Math.floor(answer.length / 2);
  const l1 = JSON.stringify({ message: { content: answer.slice(0, half) }, done: false });
  const l2 = JSON.stringify({ message: { content: answer.slice(half) }, done: false });
  const end = JSON.stringify({ done: true, prompt_eval_count: 120, eval_count: 33 });
  const all = `${l1}\n${l2}\n${end}\n`;
  return [all.slice(0, 17), all.slice(17, 60), all.slice(60)];
};

const input = { stem: 'What is 2 + 2?', options: ['3', '4', '5', '6'], language: 'en' as const, grades: [3] };
const noWait = { sleep: async () => {} };
const spec = {
  subject: 'Maths',
  chapter: 'c',
  topic: 't',
  subtopic: 's',
  grades: [3],
  language: 'en' as const,
  difficulty: 1 as const,
  count: 1,
  avoidStems: [],
};

describe('readNdjson', () => {
  it('parses lines split across chunks, including a last line without newline', async () => {
    const seen: unknown[] = [];
    await readNdjson(streamOf(['{"a":', '1}\n{"b"', ':2}\n', '{"c":3}']), (l) => seen.push(l));
    expect(seen).toEqual([{ a: 1 }, { b: 2 }, { c: 3 }]);
  });
});

describe('OllamaGenerator (streaming)', () => {
  const saved = { idle: env.OLLAMA_IDLE_TIMEOUT_MS, max: env.OLLAMA_MAX_REQUEST_MS };
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    mutableEnv.OLLAMA_IDLE_TIMEOUT_MS = saved.idle;
    mutableEnv.OLLAMA_MAX_REQUEST_MS = saved.max;
  });

  it('joins a streamed reply and takes token counts from the final line', async () => {
    fetchMock.mockResolvedValue(new Response(streamOf(verifyReply()), { status: 200 }));
    const g = new OllamaGenerator(undefined, noWait);
    const out = await g.verify(input);
    expect(out.result).toEqual({ chosenIndex: 1, confidence: 0.9, issues: [] });
    expect(out.usage).toMatchObject({ inputTokens: 120, outputTokens: 33, model: env.OLLAMA_VERIFY_MODEL });

    const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    expect(body).toMatchObject({ stream: true, keep_alive: '30m', think: env.OLLAMA_VERIFY_THINK });
    expect(body.options).toMatchObject({ temperature: 0, num_ctx: env.OLLAMA_NUM_CTX });
  });

  it('turns thinking off for generate', async () => {
    fetchMock.mockResolvedValue(new Response(streamOf(['{"done":true}\n']), { status: 200 }));
    const g = new OllamaGenerator(undefined, { ...noWait, transientRetries: 0, schemaAttempts: 1 });
    await g
      .generate({
        subject: 'Maths',
        chapter: 'c',
        topic: 't',
        subtopic: 's',
        grades: [3],
        language: 'en',
        difficulty: 1,
        count: 1,
        avoidStems: [],
      })
      .catch(() => {}); // empty reply fails the schema check; only the request matters here
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    expect(body.think).toBe(false);
    expect(body.options.temperature).toBe(0.7);
  });

  it('caps generate replies at count × OLLAMA_TOKENS_PER_QUESTION + 300, verify uncapped', async () => {
    fetchMock.mockImplementation(async () => new Response(streamOf(['{"done":true}\n']), { status: 200 }));
    const g = new OllamaGenerator(undefined, { ...noWait, transientRetries: 0, schemaAttempts: 1 });
    await g.generate({ ...spec, count: 3 }).catch(() => {});
    await g.verify(input).catch(() => {});
    const gen = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    const ver = JSON.parse(fetchMock.mock.calls[1]![1].body as string);
    expect(gen.options.num_predict).toBe(3 * env.OLLAMA_TOKENS_PER_QUESTION + 300);
    expect(ver.options.num_predict).toBeUndefined();
  });

  it('treats a reply cut off by num_predict as a schema error and retries it', async () => {
    const cut = `${JSON.stringify({ message: { content: '{"items":[' }, done: false })}\n${JSON.stringify({ done: true, done_reason: 'length', eval_count: 2100 })}\n`;
    fetchMock.mockImplementation(async () => new Response(streamOf([cut]), { status: 200 }));
    const g = new OllamaGenerator(undefined, { ...noWait, transientRetries: 0, schemaAttempts: 2 });
    await expect(g.generate(spec)).rejects.toThrow(/cut off at 2100 tokens/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fails with an honest message when the stream goes idle', async () => {
    mutableEnv.OLLAMA_IDLE_TIMEOUT_MS = 50;
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((resolve) => {
          const body = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(enc.encode('{"message":{"content":"{"},"done":false}\n'));
              init.signal?.addEventListener('abort', () =>
                c.error(new DOMException('aborted', 'AbortError')),
              );
            },
          });
          resolve(new Response(body, { status: 200 }));
        }),
    );
    const g = new OllamaGenerator(undefined, { ...noWait, transientRetries: 0 });
    await expect(g.verify(input)).rejects.toThrow(/sent nothing for 0s/);
  });

  it('says "not reachable" only when the connection is refused', async () => {
    fetchMock.mockRejectedValue(
      Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }),
    );
    const g = new OllamaGenerator(undefined, { ...noWait, transientRetries: 0 });
    await expect(g.verify(input)).rejects.toThrow(/not reachable .*ECONNREFUSED/);
  });

  it('retries a transient error only once by default', async () => {
    fetchMock.mockRejectedValue(
      Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }),
    );
    const g = new OllamaGenerator(undefined, noWait);
    await expect(g.verify(input)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
