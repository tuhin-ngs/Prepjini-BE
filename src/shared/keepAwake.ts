import { spawn, type ChildProcess } from 'child_process';
import { keepAwakeEnabled } from '../config/env';
import { logger } from '../config/logger';

/**
 * Keep a Windows dev laptop awake while long AI jobs run (WORKER_KEEP_AWAKE).
 *
 * Why: with Modern Standby, Windows sleeps soon after the screen turns off. Local Ollama jobs
 * take many minutes; a nap freezes Ollama and the worker, BullMQ's job lock expires, and the
 * job gets run twice. While at least one job holds a lease, a hidden PowerShell child calls
 * SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED), which
 * blocks idle sleep and screen-off (on Modern Standby, screen-off itself starts standby).
 * Closing the lid or pressing the power button still sleeps. The request is released when the
 * child exits: on the last release(), when its stdin closes, or when the worker exits.
 * No-op on other platforms, in production and in tests (see keepAwakeEnabled in env.ts).
 */

/** ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED */
const FLAGS = '2147483651'; // 0x80000003 as decimal: PowerShell reads hex literals >= 0x80000000 as negative Int32
const SCRIPT = [
  `$k = Add-Type -Name KA -Namespace PrepjiniKeepAwake -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'`,
  `[void]$k::SetThreadExecutionState(${FLAGS})`,
  // block until the worker closes our stdin (or dies); the state is cleared when we exit
  `[void][Console]::In.ReadToEnd()`,
].join('; ');

type Spawn = (cmd: string, args: string[]) => ChildProcess;

/** Create a keep-awake controller. `spawnFn` / `enabled` are test hooks. */
export const createKeepAwake = (opts: { enabled?: boolean; spawnFn?: Spawn } = {}) => {
  const enabled = opts.enabled ?? keepAwakeEnabled;
  const spawnFn: Spawn =
    opts.spawnFn ??
    ((cmd, args) => spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true }));
  let leases = 0;
  let child: ChildProcess | null = null;

  const start = () => {
    try {
      const c = spawnFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SCRIPT]);
      c.on('error', (err) => {
        logger.warn('[keep-awake] could not start; the laptop may sleep during jobs', { error: err.message });
        if (child === c) child = null;
      });
      c.on('exit', () => {
        if (child === c) child = null;
      });
      child = c;
      logger.info('[keep-awake] on: Windows will not idle-sleep while AI jobs run');
    } catch (err) {
      logger.warn('[keep-awake] could not start', { error: (err as Error).message });
    }
  };

  const stop = () => {
    const c = child;
    child = null;
    if (!c) return;
    c.stdin?.end();
    c.kill();
    logger.info('[keep-awake] off: no AI jobs running');
  };

  return {
    enabled,
    /** Jobs currently holding the system awake. */
    leases: () => leases,
    /** Take a lease (starts the helper on the first one). */
    acquire() {
      if (!enabled) return;
      leases++;
      if (leases === 1 && !child) start();
    },
    /** Return a lease (stops the helper when none are left). */
    release() {
      if (!enabled || leases === 0) return;
      leases--;
      if (leases === 0) stop();
    },
    /** Stop now regardless of leases (worker shutdown). */
    shutdown() {
      leases = 0;
      stop();
    },
  };
};

/** The worker's shared controller. */
export const keepAwake = createKeepAwake();

/** Wrap an async job handler so the system stays awake while it runs. */
export const withKeepAwake =
  <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
  async (...args: A): Promise<R> => {
    keepAwake.acquire();
    try {
      return await fn(...args);
    } finally {
      keepAwake.release();
    }
  };
