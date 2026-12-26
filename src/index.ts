import { constants } from 'node:os';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { descendants, snapshot, type ProcessInfo, type RawProcess } from './processes.js';

export type { ProcessInfo } from './processes.js';

export type Signal = NodeJS.Signals | number;

export interface KillOptions {
  /**
   * Milliseconds to wait for the whole tree to exit after signalling. Without it,
   * kill() resolves as soon as the signals are sent.
   */
  timeout?: number;
  /** Send SIGKILL to whatever is still running when the timeout ends. Default true. */
  escalate?: boolean;
  /**
   * Unix only. Stop every process in the tree with SIGSTOP before signalling,
   * so nothing can fork new children mid-kill, then SIGCONT them. Default true
   * for SIGTERM, SIGKILL, SIGINT, SIGQUIT and SIGHUP.
   */
  freeze?: boolean;
}

export interface KillResult {
  /** Every pid that was signalled, children before parents, root last. */
  pids: number[];
  /** Pids that were still alive at the timeout and got SIGKILL. */
  escalated: number[];
}

export interface PidError {
  pid: number;
  error: Error;
}

export class TreeKillError extends Error {
  readonly code: string;
  readonly errors: PidError[];
  readonly pids: number[];
  constructor(message: string, code: string, errors: PidError[], pids: number[]) {
    super(message);
    this.name = 'TreeKillError';
    this.code = code;
    this.errors = errors;
    this.pids = pids;
  }
}

const IS_WIN = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux' || process.platform === 'android';
const MAX_PID = 0xffffffff;
const POLL_MS = 25;
const KILL_GRACE_MS = 2000;

/** Throws a TypeError unless pid is a positive integer process id. */
export function assertPid(pid: unknown): number {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid > MAX_PID) {
    throw new TypeError(`pid must be a positive integer, got ${typeof pid === 'number' ? pid : typeof pid}`);
  }
  return pid;
}

function assertSignal(signal: unknown): Signal {
  if (typeof signal === 'number' && Number.isInteger(signal) && signal >= 0) return signal;
  if (typeof signal === 'string' && Object.prototype.hasOwnProperty.call(constants.signals, signal)) {
    return signal as NodeJS.Signals;
  }
  throw new TypeError(`unknown signal: ${String(signal)}`);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function isZombie(pid: number): boolean {
  if (!IS_LINUX) return false;
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return text.slice(text.lastIndexOf(')') + 2, text.lastIndexOf(')') + 3) === 'Z';
  } catch {
    return false;
  }
}

/** True if a process with this pid exists and is not a zombie. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  return !isZombie(pid);
}

function isLiveEntry(p: ProcessInfo): boolean {
  return !p.state.startsWith('Z');
}

/**
 * List every descendant of pid, parents before children. Resolves to an empty
 * array if the process does not exist or has no children.
 */
export async function listTree(pid: number): Promise<ProcessInfo[]> {
  const root = assertPid(pid);
  const snap = await snapshot();
  if (!snap.list.some((p) => p.pid === root)) return [];
  return descendants(snap.list, root)
    .filter((p) => p.pid !== snap.helperPid)
    .map(({ pid, ppid, name, state }) => ({ pid, ppid, name, state }));
}

/** List all processes visible to the current user. */
export async function listProcesses(): Promise<ProcessInfo[]> {
  const snap = await snapshot();
  return snap.list
    .filter((p) => p.pid !== snap.helperPid)
    .map(({ pid, ppid, name, state }) => ({ pid, ppid, name, state }));
}

/**
 * Children-first order for everything below `roots` that is not in `skip`.
 * `started` holds the creation time each root had when we first saw it, so a
 * root pid that exited and was reused is not mistaken for the original.
 */
function pending(
  list: RawProcess[],
  roots: number[],
  skip: Set<number>,
  helperPid: number | undefined,
  started: Map<number, number | undefined>,
): number[] {
  const seen = new Set<number>();
  const order: number[] = [];
  for (const r of roots) {
    for (const p of descendants(list, r, started.get(r))) {
      if (seen.has(p.pid) || skip.has(p.pid) || p.pid === helperPid || !isLiveEntry(p)) continue;
      seen.add(p.pid);
      order.push(p.pid);
    }
  }
  return order.reverse();
}

const FREEZE_BY_DEFAULT = new Set(['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGQUIT', 'SIGHUP']);
const NEVER_FREEZE = new Set(['SIGSTOP', 'SIGTSTP', 'SIGTTIN', 'SIGTTOU', 'SIGCONT', '0']);

function signalName(n: number): string {
  if (n === 0) return '0';
  for (const [name, value] of Object.entries(constants.signals)) if (value === n) return name;
  return String(n);
}

function resume(pid: number, stopped: Set<number>): void {
  if (!stopped.has(pid) || pid === process.pid) return;
  try {
    process.kill(pid, 'SIGCONT');
  } catch {
    // gone already
  }
}

/**
 * Stop the tree top down with SIGSTOP so nothing in it can fork, rescanning
 * until no new process shows up. Returns the tree children first, or null if
 * the root does not exist.
 */
async function freezeTree(root: number): Promise<{ order: number[]; stopped: Set<number> } | null> {
  const stopped = new Set<number>();
  let tree: number[] = [];
  try {
    for (let round = 0; round < 8; round++) {
      const snap = await snapshot();
      if (round === 0 && !snap.list.some((p) => p.pid === root) && !isAlive(root)) return null;
      tree = [
        root,
        ...descendants(snap.list, root)
          .filter((p) => p.pid !== snap.helperPid && isLiveEntry(p))
          .map((p) => p.pid),
      ];
      const fresh = tree.filter((p) => !stopped.has(p));
      if (fresh.length === 0) break;
      for (const p of fresh) {
        stopped.add(p);
        // never stop ourselves, that would hang the caller
        if (p === process.pid) continue;
        try {
          process.kill(p, 'SIGSTOP');
        } catch {
          // gone or not ours; the real signal reports permission errors
        }
      }
    }
  } catch (err) {
    for (const p of stopped) resume(p, stopped);
    throw err;
  }
  return { order: tree.reverse(), stopped };
}

function taskkill(pid: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, (err) => {
      if (!err) return resolve(true);
      // 128: process not found
      if ((err as { code?: unknown }).code === 128) return resolve(false);
      reject(err);
    });
  });
}

/**
 * Kill pid and every process below it. Children are signalled before their
 * parents. The tree is scanned again after signalling to catch processes that
 * were spawned in the meantime.
 *
 * Resolves with an empty result if pid no longer exists.
 */
export function kill(pid: number, options?: KillOptions): Promise<KillResult>;
export function kill(pid: number, signal?: Signal, options?: KillOptions): Promise<KillResult>;
export async function kill(
  pid: number,
  signalOrOptions?: Signal | KillOptions,
  maybeOptions?: KillOptions,
): Promise<KillResult> {
  const root = assertPid(pid);
  let signal: Signal = 'SIGTERM';
  let options: KillOptions = {};
  if (typeof signalOrOptions === 'object' && signalOrOptions !== null) {
    options = signalOrOptions;
  } else {
    if (signalOrOptions !== undefined) signal = assertSignal(signalOrOptions);
    options = maybeOptions ?? {};
  }
  const { timeout, escalate = true } = options;
  if (timeout !== undefined && !(typeof timeout === 'number' && timeout >= 0 && Number.isFinite(timeout))) {
    throw new TypeError(`timeout must be a non-negative number, got ${String(timeout)}`);
  }

  const signaled: number[] = [];
  const done = new Set<number>();
  // Creation time of each pid when first seen (Windows only), to spot pid reuse.
  const started = new Map<number, number | undefined>();
  const remember = (list: RawProcess[], pids: number[]) => {
    for (const pid of pids) {
      if (started.has(pid)) continue;
      started.set(pid, list.find((p) => p.pid === pid)?.started);
    }
  };
  const errors: PidError[] = [];

  const send = (p: number, sig: Signal): boolean => {
    done.add(p);
    try {
      process.kill(p, sig);
      return true;
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code !== 'ESRCH') errors.push({ pid: p, error: e });
      return false;
    }
  };

  const sigName = typeof signal === 'number' ? signalName(signal) : signal;
  const freeze =
    !IS_WIN && !NEVER_FREEZE.has(sigName) && (options.freeze ?? FREEZE_BY_DEFAULT.has(sigName));

  let first = true;
  if (freeze) {
    const frozen = await freezeTree(root);
    if (frozen === null) return { pids: [], escalated: [] };
    try {
      for (const p of frozen.order) if (send(p, signal)) signaled.push(p);
    } finally {
      for (const p of frozen.order) resume(p, frozen.stopped);
    }
    first = false;
  }

  // Scan again to catch processes spawned while we were signalling. Windows
  // keeps the parent id of orphans, so one rescan finds those too.
  const rounds = IS_WIN ? 2 : 5;
  for (let round = 0; round < rounds; round++) {
    let snap: Awaited<ReturnType<typeof snapshot>>;
    try {
      snap = await snapshot();
    } catch (err) {
      if (!first) break;
      if (!IS_WIN) throw err;
      // No process list (PowerShell missing or blocked). Let taskkill walk the tree.
      if (await taskkill(root)) signaled.push(root);
      done.add(root);
      break;
    }
    if (first) {
      const present = snap.list.some((p) => p.pid === root);
      if (!present && !isAlive(root)) return { pids: [], escalated: [] };
    }
    remember(snap.list, [root]);
    const order = pending(snap.list, [root, ...done], done, snap.helperPid, started);
    if (first) order.push(root);
    first = false;
    remember(snap.list, order);
    if (order.length === 0) break;
    for (const p of order) if (send(p, signal)) signaled.push(p);
  }

  if (timeout !== undefined) {
    const escalated = await waitOrEscalate(root, signaled, timeout, escalate, send, errors, started);
    if (errors.length > 0) throw failure(errors, signaled);
    return { pids: signaled, escalated };
  }
  if (errors.length > 0) throw failure(errors, signaled);
  return { pids: signaled, escalated: [] };
}

function failure(errors: PidError[], pids: number[]): TreeKillError {
  const first = errors[0]!;
  const code = (first.error as NodeJS.ErrnoException).code ?? 'EUNKNOWN';
  const list = errors.map((e) => e.pid).join(', ');
  return new TreeKillError(`could not signal pid ${list}: ${first.error.message}`, code, errors, pids);
}

async function waitFor(pids: number[], ms: number): Promise<number[]> {
  const deadline = Date.now() + ms;
  let alive = pids.filter(isAlive);
  while (alive.length > 0 && Date.now() < deadline) {
    await sleep(Math.min(POLL_MS, Math.max(1, deadline - Date.now())));
    alive = alive.filter(isAlive);
  }
  return alive;
}

async function waitOrEscalate(
  root: number,
  signaled: number[],
  timeout: number,
  escalate: boolean,
  send: (p: number, sig: Signal) => boolean,
  errors: PidError[],
  started: Map<number, number | undefined>,
): Promise<number[]> {
  let alive = await waitFor(signaled, timeout);
  if (alive.length === 0) return [];
  if (!escalate) {
    throw new TreeKillError(`processes still running after ${timeout} ms: ${alive.join(', ')}`, 'ETIMEDOUT', [], alive);
  }
  // Pick up anything spawned during the wait, then SIGKILL children first.
  let extra: number[] = [];
  try {
    const snap = await snapshot();
    // Drop pids that exited during the wait and now belong to a newer process.
    alive = alive.filter((pid) => {
      const was = started.get(pid);
      if (!was) return true;
      const now = snap.list.find((p) => p.pid === pid);
      return now !== undefined && now.started === was;
    });
    extra = pending(snap.list, [root, ...alive], new Set(), snap.helperPid, started).filter((p) => !alive.includes(p));
  } catch {
    // Keep going with what we know. Without a snapshot the pid reuse check above
    // is skipped, which is accepted: this only happens if PowerShell fails mid-kill.
  }
  const targets = [...extra, ...alive.filter((p) => p !== root), ...alive.filter((p) => p === root)];
  const escalated: number[] = [];
  for (const p of targets) {
    if (send(p, 'SIGKILL')) {
      escalated.push(p);
      if (!signaled.includes(p)) signaled.push(p);
    }
  }
  if (IS_WIN && alive.includes(root) && isAlive(root)) {
    try {
      await taskkill(root);
    } catch (err) {
      errors.push({ pid: root, error: err as Error });
    }
  }
  alive = await waitFor(escalated, KILL_GRACE_MS);
  if (alive.length > 0) {
    throw new TreeKillError(`processes survived SIGKILL: ${alive.join(', ')}`, 'ETIMEDOUT', [], alive);
  }
  return escalated;
}

export default kill;
