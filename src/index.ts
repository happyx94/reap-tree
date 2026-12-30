import { constants } from 'node:os';
import { execFile, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  currentStart,
  descendants,
  groupMembers,
  HelperTimeoutError,
  procWorks,
  sameStart,
  snapshot,
  snapshotSync,
  type ProcessInfo,
  type RawProcess,
  type Snapshot,
} from './processes.js';

import { assertPort, assertProtocol, portOwners, type PortOptions } from './ports.js';

export type { ProcessInfo } from './processes.js';
export { HelperTimeoutError } from './processes.js';
export { PortOwnerError, type PortOptions, type Protocol } from './ports.js';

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
  /**
   * Unix only. Also kill processes in the process group whose id is `pid`, and
   * their children, even if they are no longer below `pid`. Useful when `pid`
   * was spawned with `detached: true` and something in the tree was orphaned.
   * Default false.
   */
  group?: boolean;
}

export interface ListOptions {
  /** Unix only. Also list processes in the process group whose id is `pid`. See KillOptions.group. */
  group?: boolean;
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

let sleepCell: Int32Array | undefined;
/** Block the thread for ms. Atomics.wait works on Node's main thread. */
function sleepSync(ms: number): void {
  sleepCell ??= new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(sleepCell, 0, 0, ms);
}

// The kill and list logic is written once, as generators that yield the steps
// that need I/O. drive() runs them with promises, driveSync() blocks, so
// kill() and killSync() behave the same.
type Op = { op: 'snapshot' } | { op: 'sleep'; ms: number } | { op: 'taskkill'; pid: number };
type Steps<T> = Generator<Op, T, unknown>;

function* snapStep(): Steps<Snapshot> {
  return (yield { op: 'snapshot' }) as Snapshot;
}
function* sleepStep(ms: number): Steps<void> {
  yield { op: 'sleep', ms };
}
function* taskkillStep(pid: number): Steps<boolean> {
  return (yield { op: 'taskkill', pid }) as boolean;
}

function perform(op: Op): Promise<unknown> {
  if (op.op === 'snapshot') return snapshot();
  if (op.op === 'sleep') return sleep(op.ms);
  return taskkill(op.pid);
}

function performSync(op: Op): unknown {
  if (op.op === 'snapshot') return snapshotSync();
  if (op.op === 'sleep') return sleepSync(op.ms);
  return taskkillSync(op.pid);
}

async function drive<T>(steps: Steps<T>): Promise<T> {
  let r = steps.next();
  while (!r.done) {
    let value: unknown;
    try {
      value = await perform(r.value);
    } catch (err) {
      r = steps.throw(err);
      continue;
    }
    r = steps.next(value);
  }
  return r.value;
}

function driveSync<T>(steps: Steps<T>): T {
  let r = steps.next();
  while (!r.done) {
    let value: unknown;
    try {
      value = performSync(r.value);
    } catch (err) {
      r = steps.throw(err);
      continue;
    }
    r = steps.next(value);
  }
  return r.value;
}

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

/**
 * False only when pid is known to no longer be the process first seen with
 * creation time `was`. Linux reads /proc/<pid>/stat right before each signal;
 * elsewhere there is no cheap per pid check and only the rescans compare
 * creation times.
 */
function sameProcess(pid: number, was: number | undefined): boolean {
  if (!IS_LINUX || !was) return true;
  const now = currentStart(pid);
  if (now === undefined) return true;
  return now === was;
}

function isLiveEntry(p: ProcessInfo): boolean {
  return !p.state.startsWith('Z');
}

/**
 * List every descendant of pid, parents before children. Resolves to an empty
 * array if the process does not exist or has no children. With `group`, also
 * lists the process group led by pid (see KillOptions.group).
 */
export async function listTree(pid: number, options: ListOptions = {}): Promise<ProcessInfo[]> {
  return drive(listSteps(pid, options));
}

/**
 * Blocking version of listTree(). Same result, but the thread waits for ps or
 * PowerShell instead of the event loop.
 */
export function listTreeSync(pid: number, options: ListOptions = {}): ProcessInfo[] {
  return driveSync(listSteps(pid, options));
}

function* listSteps(pid: number, options: ListOptions): Steps<ProcessInfo[]> {
  const root = assertPid(pid);
  const scope = new Scope(root, options.group);
  const snap = yield* snapStep();
  scope.observe(snap.list);
  const list = scope.rootPresent ? descendants(snap.list, root) : [];
  const seen = new Set(list.map((p) => p.pid));
  for (const p of scope.extras(snap.list)) {
    if (seen.has(p.pid)) continue;
    seen.add(p.pid);
    list.push(p);
  }
  return list
    .filter((p) => p.pid !== snap.helperPid)
    .map(({ pid, ppid, name, state }) => ({ pid, ppid, name, state }));
}

/**
 * What one kill() or listTree() call may touch besides the plain tree.
 *
 * Whether the root exists is decided once, on the first scan. If it was gone,
 * it is never signalled or walked from later, since its pid may be reused.
 *
 * The group led by the root (Unix, `group: true`) is followed only while it is
 * known to be the same group: the OS doesn't reuse a pid while a group with that
 * id has members. Once a scan finds the group empty, or finds the pid of an
 * absent root in use again, the group is dropped for the rest of the call.
 */
class Scope {
  rootPresent = false;
  private observed = false;
  private group: number | undefined;

  constructor(
    readonly root: number,
    group: boolean | undefined,
  ) {
    this.group = group && !IS_WIN ? root : undefined;
  }

  observe(list: RawProcess[]): void {
    if (!this.observed) {
      this.observed = true;
      const row = list.find((p) => p.pid === this.root);
      this.rootPresent = row ? isLiveEntry(row) : isAlive(this.root);
      if (this.group !== undefined && !list.some((p) => p.pgid !== undefined)) {
        throw new TreeKillError(
          'group: true needs process group ids, and this system did not report any',
          'ENOTSUP',
          [],
          [],
        );
      }
    } else if (!this.rootPresent && list.some((p) => p.pid === this.root)) {
      this.group = undefined;
    }
    if (this.group !== undefined && !list.some((p) => p.pgid === this.group)) this.group = undefined;
  }

  /** No process list at all (Windows taskkill fallback): treat the root as present. */
  assumeRoot(): void {
    this.observed = true;
    this.rootPresent = true;
  }

  /**
   * Group members and their children, minus the root itself and minus this
   * process and its own children, which are never ours to kill through a group.
   */
  extras(list: RawProcess[]): RawProcess[] {
    if (this.group === undefined) return [];
    const mine = new Set([process.pid, ...descendants(list, process.pid).map((p) => p.pid)]);
    return groupMembers(list, this.group).filter((p) => p.pid !== this.root && !mine.has(p.pid));
  }
}

/** List all processes visible to the current user. */
export async function listProcesses(): Promise<ProcessInfo[]> {
  return publicList(await snapshot());
}

/** Blocking version of listProcesses(). */
export function listProcessesSync(): ProcessInfo[] {
  return publicList(snapshotSync());
}

function publicList(snap: Snapshot): ProcessInfo[] {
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
  extras: RawProcess[] = [],
): number[] {
  const seen = new Set<number>();
  const order: number[] = [];
  const add = (p: RawProcess) => {
    if (seen.has(p.pid) || skip.has(p.pid) || p.pid === helperPid || !isLiveEntry(p)) return;
    seen.add(p.pid);
    order.push(p.pid);
  };
  for (const r of roots) for (const p of descendants(list, r, started.get(r))) add(p);
  for (const p of extras) add(p);
  return order.reverse();
}

const FREEZE_BY_DEFAULT = new Set(['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGQUIT', 'SIGHUP']);
const NEVER_FREEZE = new Set(['SIGSTOP', 'SIGTSTP', 'SIGTTIN', 'SIGTTOU', 'SIGCONT', '0']);

function signalName(n: number): string {
  if (n === 0) return '0';
  for (const [name, value] of Object.entries(constants.signals)) if (value === n) return name;
  return String(n);
}

function resume(pid: number, stopped: Set<number>, started: Map<number, number | undefined>): void {
  if (!stopped.has(pid) || pid === process.pid || !sameProcess(pid, started.get(pid))) return;
  try {
    process.kill(pid, 'SIGCONT');
  } catch {
    // gone already
  }
}

/**
 * Stop the tree top down with SIGSTOP so nothing in it can fork, rescanning
 * until no new process shows up. Returns the tree children first, or null if
 * there is nothing to kill.
 */
function* freezeTree(
  scope: Scope,
  started: Map<number, number | undefined>,
  remember: (list: RawProcess[], pids: number[]) => void,
): Steps<{ order: number[]; stopped: Set<number> } | null> {
  const root = scope.root;
  const stopped = new Set<number>();
  let tree: number[] = [];
  try {
    for (let round = 0; round < 8; round++) {
      const snap = yield* snapStep();
      scope.observe(snap.list);
      const extras = scope.extras(snap.list);
      if (round === 0 && !scope.rootPresent && extras.length === 0) return null;
      const below = scope.rootPresent ? descendants(snap.list, root) : [];
      const seen = new Set<number>([root]);
      tree = scope.rootPresent ? [root] : [];
      for (const p of [...below, ...extras]) {
        if (seen.has(p.pid) || p.pid === snap.helperPid || !isLiveEntry(p)) continue;
        seen.add(p.pid);
        tree.push(p.pid);
      }
      remember(snap.list, tree);
      const fresh = tree.filter((p) => !stopped.has(p));
      if (fresh.length === 0) break;
      for (const p of fresh) {
        stopped.add(p);
        // never stop ourselves, that would hang the caller
        if (p === process.pid) continue;
        // exited and reused since the scan; later rounds won't pick it up again
        if (!sameProcess(p, started.get(p))) continue;
        try {
          process.kill(p, 'SIGSTOP');
        } catch {
          // gone or not ours; the real signal reports permission errors
        }
      }
    }
  } catch (err) {
    // The process list helper hung (suspected with macOS ps while part of the
    // tree is stopped). If a tree is already known and stopped, kill that much;
    // the caller resumes it afterwards.
    if (err instanceof HelperTimeoutError && tree.length > 0) return { order: tree.reverse(), stopped };
    for (const p of stopped) resume(p, stopped, started);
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

function taskkillSync(pid: number): boolean {
  try {
    execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    return true;
  } catch (err) {
    if ((err as { status?: unknown }).status === 128) return false;
    throw err;
  }
}

/**
 * Kill pid and every process below it. Children are signalled before their
 * parents. The tree is scanned again after signalling to catch processes that
 * were spawned in the meantime.
 *
 * Resolves with an empty result if pid no longer exists (and, with `group`,
 * nothing is left in its process group).
 */
export function kill(pid: number, options?: KillOptions): Promise<KillResult>;
export function kill(pid: number, signal?: Signal, options?: KillOptions): Promise<KillResult>;
export async function kill(
  pid: number,
  signalOrOptions?: Signal | KillOptions,
  maybeOptions?: KillOptions,
): Promise<KillResult> {
  return drive(killSteps(false, pid, signalOrOptions, maybeOptions));
}

/**
 * Blocking version of kill(), for places that can't wait for a promise, such
 * as a process.on('exit') handler. Same arguments, same result, throws where
 * kill() rejects. With `timeout` the thread is blocked for up to that long
 * (plus up to 2 s after SIGKILL), so keep it short in exit handlers.
 */
export function killSync(pid: number, options?: KillOptions): KillResult;
export function killSync(pid: number, signal?: Signal, options?: KillOptions): KillResult;
export function killSync(
  pid: number,
  signalOrOptions?: Signal | KillOptions,
  maybeOptions?: KillOptions,
): KillResult {
  return driveSync(killSteps(true, pid, signalOrOptions, maybeOptions));
}

function* killSteps(
  sync: boolean,
  pid: number,
  signalOrOptions?: Signal | KillOptions,
  maybeOptions?: KillOptions,
): Steps<KillResult> {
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
  const scope = new Scope(root, options.group);
  if (timeout !== undefined && !(typeof timeout === 'number' && timeout >= 0 && Number.isFinite(timeout))) {
    throw new TypeError(`timeout must be a non-negative number, got ${String(timeout)}`);
  }

  const signaled: number[] = [];
  const done = new Set<number>();
  // Creation time of each pid when first seen, to spot pid reuse.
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
    // The pid exited and now belongs to another process: same as gone. Start
    // times are kept per pid for the whole call, so if a pid wraps around and is
    // reused inside the tree during one kill(), that new process is missed too.
    if (!sameProcess(p, started.get(p))) return false;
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
    let frozen: { order: number[]; stopped: Set<number> } | null | undefined;
    try {
      frozen = yield* freezeTree(scope, started, remember);
    } catch (err) {
      // The helper hung before any tree was known. freezeTree has resumed what
      // it stopped; try once more without freezing.
      if (!(err instanceof HelperTimeoutError)) throw err;
    }
    if (frozen === null) return { pids: [], escalated: [] };
    if (frozen) {
      try {
        for (const p of frozen.order) if (send(p, signal)) signaled.push(p);
      } finally {
        // Resume everything that was stopped, also processes that dropped out of
        // the tree between freeze rounds.
        for (const p of frozen.stopped) resume(p, frozen.stopped, started);
      }
      first = false;
    }
  }

  // Scan again to catch processes spawned while we were signalling. Windows
  // keeps the parent id of orphans, so one rescan finds those too.
  const rounds = IS_WIN ? 2 : 5;
  for (let round = 0; round < rounds; round++) {
    let snap: Snapshot;
    try {
      snap = yield* snapStep();
    } catch (err) {
      if (!first) break;
      if (!IS_WIN) throw err;
      // No process list (PowerShell missing or blocked). Let taskkill walk the tree.
      scope.assumeRoot();
      if (yield* taskkillStep(root)) signaled.push(root);
      done.add(root);
      break;
    }
    scope.observe(snap.list);
    const extras = scope.extras(snap.list);
    if (first && !scope.rootPresent && extras.length === 0) return { pids: [], escalated: [] };
    remember(snap.list, [root]);
    const roots = scope.rootPresent ? [root, ...done] : [...done];
    const order = pending(snap.list, roots, done, snap.helperPid, started, extras);
    if (first && scope.rootPresent) order.push(root);
    first = false;
    remember(snap.list, order);
    if (order.length === 0) break;
    for (const p of order) if (send(p, signal)) signaled.push(p);
  }

  if (timeout !== undefined) {
    // Linux tells zombies apart through /proc; without it, scan like macOS
    const zombieScan = { on: sync && !IS_WIN && (!IS_LINUX || !procWorks()) };
    const escalated = yield* waitOrEscalate(
      scope,
      signaled,
      timeout,
      escalate,
      send,
      errors,
      started,
      remember,
      zombieScan,
    );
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

/**
 * Wait until every pid has exited or ms have passed. Returns the ones still
 * running.
 *
 * `zombieScan` is for the sync API on macOS and BSD: our own children that
 * exited stay zombies until the event loop reaps them, which can't happen while
 * the thread is blocked, and only Linux can tell a zombie apart cheaply. So
 * every 10th poll, and once more at the end, the process list is read and
 * zombies count as gone. A helper that times out turns the scan off for the
 * rest of the wait, so one stuck ps can't stretch it again and again.
 */
function* waitFor(
  pids: number[],
  ms: number,
  started: Map<number, number | undefined>,
  zombieScan: { on: boolean } = { on: false },
): Steps<number[]> {
  const deadline = Date.now() + ms;
  const running = (pid: number) => isAlive(pid) && sameProcess(pid, started.get(pid));
  const scan = function* (list: number[]): Steps<number[]> {
    let snap: Snapshot;
    try {
      snap = yield* snapStep();
    } catch (err) {
      if (err instanceof HelperTimeoutError) zombieScan.on = false;
      return list;
    }
    return list.filter((pid) => {
      const row = snap.list.find((p) => p.pid === pid);
      return row !== undefined && isLiveEntry(row) && sameStart(started.get(pid), row);
    });
  };
  let alive = pids.filter(running);
  let polls = 0;
  while (alive.length > 0 && Date.now() < deadline) {
    yield* sleepStep(Math.min(POLL_MS, Math.max(1, deadline - Date.now())));
    alive = alive.filter(running);
    if (zombieScan.on && alive.length > 0 && ++polls % 10 === 0) alive = yield* scan(alive);
  }
  if (zombieScan.on && alive.length > 0) alive = yield* scan(alive);
  return alive;
}

function* waitOrEscalate(
  scope: Scope,
  signaled: number[],
  timeout: number,
  escalate: boolean,
  send: (p: number, sig: Signal) => boolean,
  errors: PidError[],
  started: Map<number, number | undefined>,
  remember: (list: RawProcess[], pids: number[]) => void,
  zombieScan: { on: boolean },
): Steps<number[]> {
  const root = scope.root;
  let alive = yield* waitFor(signaled, timeout, started, zombieScan);
  if (alive.length === 0) return [];
  if (!escalate) {
    throw new TreeKillError(`processes still running after ${timeout} ms: ${alive.join(', ')}`, 'ETIMEDOUT', [], alive);
  }
  // Pick up anything spawned during the wait, then SIGKILL children first.
  let extra: number[] = [];
  try {
    const snap = yield* snapStep();
    // Drop pids that exited during the wait and now belong to a newer process.
    alive = alive.filter((pid) => {
      const was = started.get(pid);
      if (!was) return true;
      return sameStart(was, snap.list.find((p) => p.pid === pid));
    });
    scope.observe(snap.list);
    const roots = scope.rootPresent ? [root, ...alive] : alive;
    extra = pending(snap.list, roots, new Set(), snap.helperPid, started, scope.extras(snap.list)).filter(
      (p) => !alive.includes(p),
    );
    remember(snap.list, extra);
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
      yield* taskkillStep(root);
    } catch (err) {
      errors.push({ pid: root, error: err as Error });
    }
  }
  alive = yield* waitFor(escalated, KILL_GRACE_MS, started, zombieScan);
  if (alive.length > 0) {
    throw new TreeKillError(`processes survived SIGKILL: ${alive.join(', ')}`, 'ETIMEDOUT', [], alive);
  }
  return escalated;
}

export interface KillPortResult {
  /** The processes that held the port. Their trees were killed. */
  owners: number[];
  /** Every pid that was signalled, each owner's tree children first. */
  pids: number[];
  /** Pids that were still alive at the timeout and got SIGKILL. */
  escalated: number[];
}

/**
 * Pids that listen on a local TCP port (or, with `protocol: 'udp'`, are bound
 * to a UDP port), lowest first. Empty if the port is free. Rejects with a
 * `PortOwnerError` (code EACCES) if the port is taken by a process this user
 * can't see.
 */
export async function pidsOnPort(port: number, options: PortOptions | null = {}): Promise<number[]> {
  const p = assertPort(port);
  return portOwners(p, assertProtocol((options ?? {}).protocol));
}

/**
 * Kill whatever holds a local port, with everything it started. Each owner's
 * tree goes through kill() with the same signal and options. Resolves with
 * empty arrays if the port is free. Owners that are the calling process or
 * one of its parents are skipped, since their trees contain the caller.
 */
export function killPort(port: number, options?: KillOptions & PortOptions): Promise<KillPortResult>;
export function killPort(port: number, signal?: Signal, options?: KillOptions & PortOptions): Promise<KillPortResult>;
export async function killPort(
  port: number,
  signalOrOptions?: Signal | (KillOptions & PortOptions),
  maybeOptions?: KillOptions & PortOptions,
): Promise<KillPortResult> {
  const p = assertPort(port);
  let signal: Signal = 'SIGTERM';
  let options: KillOptions & PortOptions;
  if (typeof signalOrOptions === 'object' && signalOrOptions !== null) {
    options = signalOrOptions;
  } else {
    if (signalOrOptions !== undefined) signal = assertSignal(signalOrOptions);
    options = maybeOptions ?? {};
  }
  const protocol = assertProtocol(options.protocol);
  const { protocol: _ignored, ...killOptions } = options;
  if (
    killOptions.timeout !== undefined &&
    !(typeof killOptions.timeout === 'number' && killOptions.timeout >= 0 && Number.isFinite(killOptions.timeout))
  ) {
    throw new TypeError(`timeout must be a non-negative number, got ${String(killOptions.timeout)}`);
  }
  let owners = await portOwners(p, protocol);
  if (owners.length > 0) {
    // Never take down the caller: skip it and its parents, whose trees contain it.
    const mine = new Set([process.pid]);
    try {
      const { list } = await snapshot();
      const byPid = new Map(list.map((r) => [r.pid, r]));
      for (let cur = byPid.get(process.pid); cur && cur.ppid > 0 && !mine.has(cur.ppid); cur = byPid.get(cur.ppid)) {
        mine.add(cur.ppid);
      }
    } catch {
      // without a process list only the caller itself is known
      if (process.ppid > 0) mine.add(process.ppid);
    }
    owners = owners.filter((pid) => !mine.has(pid));
  }
  const pids: number[] = [];
  const escalated: number[] = [];
  const errors: PidError[] = [];
  let firstError: unknown;
  // in parallel, so several owners share one timeout
  const results = await Promise.allSettled(owners.map((owner) => kill(owner, signal, killOptions)));
  for (const r of results) {
    if (r.status === 'fulfilled') {
      for (const x of r.value.pids) if (!pids.includes(x)) pids.push(x);
      for (const x of r.value.escalated) if (!escalated.includes(x)) escalated.push(x);
    } else {
      const err = r.reason;
      if (err instanceof TreeKillError) {
        errors.push(...err.errors);
        for (const x of err.pids) if (!pids.includes(x)) pids.push(x);
      }
      firstError ??= err;
    }
  }
  if (firstError !== undefined) {
    if (!(firstError instanceof TreeKillError)) throw firstError;
    if (errors.length === 0) throw firstError;
    throw failure(errors, pids);
  }
  return { owners, pids, escalated };
}

export default kill;
