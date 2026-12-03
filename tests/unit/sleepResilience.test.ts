/**
 * Unit tests for surviving laptop sleep during long local AI jobs.
 *
 * What it proves:
 * - createWatchdog (src/ai/ollama.ts): a suspend (clock jumps between ticks) restarts the idle
 *   window instead of aborting; real silence while awake still aborts; the max cap counts awake
 *   time only;
 * - createKeepAwake (src/shared/keepAwake.ts): one helper process for many jobs (reference
 *   counted), stopped when the last job ends; disabled = never spawns.
 *
 * How to run: `npm test` or `npx vitest run tests/unit/sleepResilience.test.ts`. Nothing external.
 */
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWatchdog } from '../../src/ai/ollama';
import { createKeepAwake } from '../../src/shared/keepAwake';

describe('createWatchdog', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T10:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('aborts after idleMs of real silence', () => {
    const onAbort = vi.fn();
    createWatchdog({ idleMs: 60_000, maxMs: 3_600_000, onAbort });
    vi.advanceTimersByTime(59_000);
    expect(onAbort).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3_000);
    expect(onAbort).toHaveBeenCalledWith('idle');
  });

  it('does not count a suspend as silence (restarts the idle window)', () => {
    const onAbort = vi.fn();
    const dog = createWatchdog({ idleMs: 60_000, maxMs: 3_600_000, onAbort });
    vi.advanceTimersByTime(50_000); // 50s awake, no data
    vi.setSystemTime(Date.now() + 5 * 60_000); // laptop sleeps 5 min (no ticks)
    vi.advanceTimersByTime(1_000); // first tick after wake sees the gap
    expect(onAbort).not.toHaveBeenCalled();
    expect(dog.suspendedMs()).toBeGreaterThanOrEqual(5 * 60_000);
    vi.advanceTimersByTime(55_000); // still within the restarted window
    expect(onAbort).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10_000); // now really silent for > 60s awake
    expect(onAbort).toHaveBeenCalledWith('idle');
  });

  it('touch() keeps it alive; the max cap counts awake time only', () => {
    const onAbort = vi.fn();
    const dog = createWatchdog({ idleMs: 60_000, maxMs: 120_000, onAbort });
    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(10_000);
      dog.touch();
    } // 100s awake
    vi.setSystemTime(Date.now() + 10 * 60_000); // sleep 10 min: not counted
    vi.advanceTimersByTime(1_000);
    dog.touch();
    expect(onAbort).not.toHaveBeenCalled();
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(10_000);
      dog.touch();
    } // ~131s awake > 120s
    expect(onAbort).toHaveBeenCalledWith('max');
  });

  it('stop() prevents any abort', () => {
    const onAbort = vi.fn();
    createWatchdog({ idleMs: 1_000, maxMs: 10_000, onAbort }).stop();
    vi.advanceTimersByTime(60_000);
    expect(onAbort).not.toHaveBeenCalled();
  });
});

describe('createKeepAwake', () => {
  /** A fake child process recording stdin.end / kill. */
  const fakeChild = () => {
    const c = new EventEmitter() as EventEmitter & { stdin: { end: () => void }; kill: () => void };
    c.stdin = { end: vi.fn() };
    c.kill = vi.fn();
    return c;
  };

  it('starts one helper for several jobs and stops it after the last one', () => {
    const children: ReturnType<typeof fakeChild>[] = [];
    const spawnFn = vi.fn((_cmd: string, _args: string[]) => {
      const c = fakeChild();
      children.push(c);
      return c as unknown as ChildProcess;
    });
    const ka = createKeepAwake({ enabled: true, spawnFn });
    ka.acquire();
    ka.acquire();
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(spawnFn.mock.calls[0]![0]).toBe('powershell.exe');
    ka.release();
    expect(children[0]!.kill).not.toHaveBeenCalled();
    ka.release();
    expect(children[0]!.stdin.end).toHaveBeenCalled();
    expect(children[0]!.kill).toHaveBeenCalled();
    expect(ka.leases()).toBe(0);
    ka.release(); // extra release is harmless
    expect(ka.leases()).toBe(0);
  });

  it('never spawns when disabled', () => {
    const spawnFn = vi.fn();
    const ka = createKeepAwake({ enabled: false, spawnFn });
    ka.acquire();
    ka.release();
    expect(spawnFn).not.toHaveBeenCalled();
  });
});
