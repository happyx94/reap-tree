import { execFile, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';

export interface ProcessInfo {
  pid: number;
  ppid: number;
  /** Executable name as reported by the OS (comm on Unix, image name on Windows). */
  name: string;
  /** Process state on Unix (for example "S", "R", "Z"). Empty on Windows. */
  state: string;
}

/**
 * Internal row. `started` is the creation time, used to spot reused pids and
 * stale parent ids. Its unit depends on the platform and it is only compared
 * with other values from the same machine: Windows microseconds since 1970,
 * Linux clock ticks since boot (/proc), macOS and BSD milliseconds since 1970
 * with 1 s resolution (ps lstart). `pgid` is the process group id on Unix, when
 * the OS reports it.
 */
export interface RawProcess extends ProcessInfo {
  started?: number;
  /**
   * `started` is wall clock time (ps lstart), which can step back. Such times
   * are only compared for equality, never for order.
   */
  wallClock?: boolean;
  pgid?: number;
}

export interface Snapshot {
  list: RawProcess[];
  /** pid of the helper process we spawned to build the list, if any. */
  helperPid?: number;
}

const MAX_BUFFER = 64 * 1024 * 1024;

/**
 * How long a helper (ps, PowerShell) may take before we give up on it. macOS ps
 * asks the kernel about every process, and we suspect that call may block for
 * good when a process was stopped at a bad moment (for example by our own
 * freeze, in the middle of an exec). Without a limit kill() would wait forever
 * with the tree still frozen.
 */
let psTimeoutMs = 20_000;

/** Internal, for tests: change the ps time limit. Not exported from the package. */
export function _setPsTimeout(ms: number): void {
  psTimeoutMs = ms;
}

/** Internal, for tests: forget which ps column set worked. */
export function _resetPsColumns(): void {
  psAttempt = 0;
}
const POWERSHELL_TIMEOUT_MS = 60_000;

/**
 * A helper (ps, PowerShell, taskkill) did not finish in time. Code ETIMEDOUT,
 * like TreeKillError's timeout; check the class to tell them apart.
 */
export class HelperTimeoutError extends Error {
  readonly code = 'ETIMEDOUT';
  constructor(file: string, ms: number) {
    super(`${file} did not finish within ${ms} ms`);
    this.name = 'HelperTimeoutError';
  }
}

export function run(
  file: string,
  args: string[],
  timeoutMs: number,
  env: Record<string, string> = {},
): Promise<{ stdout: string; pid?: number }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const child = execFile(
      file,
      args,
      {
        maxBuffer: MAX_BUFFER,
        windowsHide: true,
        env: { ...process.env, LC_ALL: 'C', LANG: 'C', ...env },
      },
      (err, stdout) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve({ stdout: String(stdout), pid: child.pid });
      },
    );
    // Not execFile's own timeout: that one still waits for the helper to exit,
    // and a helper stuck in the kernel may not exit even on SIGKILL.
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // gone already
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      reject(new HelperTimeoutError(file, timeoutMs));
    }, timeoutMs);
    child.stdin?.end();
  });
}

/**
 * Blocking version of run(), for the sync API. spawnSync's own timeout is used:
 * it sends SIGKILL but still waits for the helper to exit, so a helper stuck in
 * the kernel can block past the limit. That is the price of no event loop.
 */
export function runSync(
  file: string,
  args: string[],
  timeoutMs: number,
  env: Record<string, string> = {},
): { stdout: string; pid?: number } {
  const r = spawnSync(file, args, {
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, LC_ALL: 'C', LANG: 'C', ...env },
  });
  if (r.error) {
    if ((r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') throw new HelperTimeoutError(file, timeoutMs);
    throw r.error;
  }
  // busybox ps exits 1 on options it doesn't know; the caller tries the next set
  if (r.status !== 0) {
    throw Object.assign(new Error(`${file} exited with ${r.status ?? r.signal}`), {
      status: r.status,
      signal: r.signal,
    });
  }
  return { stdout: String(r.stdout), pid: r.pid };
}

const TASKKILL_TIMEOUT_MS = 30_000;
type TaskkillCommand = { file: string; args: (pid: number) => string[]; timeoutMs: number };
const DEFAULT_TASKKILL: TaskkillCommand = {
  file: 'taskkill.exe',
  args: (pid) => ['/PID', String(pid), '/T', '/F'],
  timeoutMs: TASKKILL_TIMEOUT_MS,
};
let taskkillCmd: TaskkillCommand = DEFAULT_TASKKILL;

/**
 * Internal, for tests: run another command in place of taskkill. No argument
 * restores it. Not exported from the package.
 */
export function _setTaskkill(cmd?: { file: string; args: (pid: number) => string[]; timeoutMs?: number }): void {
  taskkillCmd = cmd ? { ...cmd, timeoutMs: cmd.timeoutMs ?? TASKKILL_TIMEOUT_MS } : DEFAULT_TASKKILL;
}

/**
 * `taskkill /T /F` on Windows. Resolves false when the process was not found
 * (exit code 128). Has the same kind of time limit as the process list helpers:
 * rejects with HelperTimeoutError after 30 s instead of waiting forever. The
 * /T walk may be cut off partway then, so part of the tree can be gone.
 */
export async function taskkill(pid: number): Promise<boolean> {
  try {
    await run(taskkillCmd.file, taskkillCmd.args(pid), taskkillCmd.timeoutMs);
    return true;
  } catch (err) {
    if ((err as { code?: unknown }).code === 128) return false;
    throw err;
  }
}

/** Blocking version of taskkill(). The limit is best effort, as with runSync(). */
export function taskkillSync(pid: number): boolean {
  try {
    runSync(taskkillCmd.file, taskkillCmd.args(pid), taskkillCmd.timeoutMs);
    return true;
  } catch (err) {
    if ((err as { status?: unknown }).status === 128) return false;
    throw err;
  }
}

/** Parse the content of /proc/<pid>/stat. The comm field may contain spaces and parens. */
export function parseProcStat(text: string): RawProcess | undefined {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close < open) return undefined;
  const pid = Number(text.slice(0, open).trim());
  const rest = text.slice(close + 2).split(' ');
  const state = rest[0] ?? '';
  const ppid = Number(rest[1]);
  const pgid = Number(rest[2]);
  // field 22, starttime: clock ticks after boot
  const started = Number(rest[19]);
  if (!Number.isInteger(pid) || !Number.isInteger(ppid)) return undefined;
  const info: RawProcess = { pid, ppid, name: text.slice(open + 1, close), state };
  if (Number.isInteger(pgid) && pgid > 0) info.pgid = pgid;
  if (Number.isSafeInteger(started) && started > 0) info.started = started;
  return info;
}

function readProcStart(pid: number): number | null | undefined {
  let text: string;
  try {
    text = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ESRCH' ? null : undefined;
  }
  return parseProcStat(text)?.started;
}

let startReader: (pid: number) => number | null | undefined = readProcStart;

/** Internal, for tests: replace the /proc start time reader. Pass nothing to restore it. */
export function _setStartReader(fn?: (pid: number) => number | null | undefined): void {
  startReader = fn ?? readProcStart;
}

/**
 * Linux only: the start time /proc reports for pid right now. null if the pid
 * is gone, undefined if it can't be told. Same unit as `started` from /proc.
 */
export function currentStart(pid: number): number | null | undefined {
  return startReader(pid);
}

interface ProcSelfReaders {
  /** readlink of /proc/self */
  link: () => string;
  /** content of /proc/self/status */
  status: () => string;
  /** entry names in /proc */
  entries: () => string[];
}

const defaultReaders: ProcSelfReaders = {
  link: () => readlinkSync('/proc/self'),
  status: () => readFileSync('/proc/self/status', 'utf8'),
  entries: () => readdirSync('/proc'),
};

let readers: ProcSelfReaders = defaultReaders;

/** Internal, for tests: replace some of the /proc/self readers. Pass nothing to restore them. */
export function _setProcSelfReaders(fns?: Partial<ProcSelfReaders>): void {
  readers = { ...defaultReaders, ...fns };
  foreignCache = undefined;
}

function foreignProcError(seen: string): Error {
  return Object.assign(
    new Error(
      `/proc belongs to another pid namespace (${seen}), so process ids read from it are wrong here. Mount a /proc for this namespace, for example with unshare --mount-proc or mount -t proc proc /proc inside it.`,
    ),
    { code: 'ENOTSUP' },
  );
}

/** The reason /proc belongs to another pid namespace, or undefined if it is ours or can't be told. */
function foreignProc(): string | undefined {
  let link: string;
  try {
    link = readers.link();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    // /proc/self is missing both when /proc is not mounted and when this
    // process has no pid in the namespace /proc belongs to.
    try {
      if (readers.entries().some((e) => /^\d+$/.test(e))) return 'it does not list this process';
    } catch {
      // no /proc at all
    }
    return undefined;
  }
  if (link !== String(process.pid)) return `it shows this process as pid ${link}, not ${process.pid}`;
  // Equal numbers can still come from a parent namespace's /proc. NSpid (Linux
  // 4.1+) has one id per namespace level, from the one /proc belongs to down
  // to ours, so exactly one id means /proc is ours.
  let status: string;
  try {
    status = readers.status();
  } catch {
    return undefined;
  }
  const m = /^NSpid:[ \t]*(.*)$/m.exec(status);
  if (!m) return undefined;
  const ids = m[1]!.trim().split(/\s+/);
  if (ids.length !== 1 || ids[0] !== String(process.pid)) return `it sees this process through ${ids.length} pid namespace levels (NSpid ${ids.join(' ')})`;
  return undefined;
}

/**
 * Linux only. Throws (code ENOTSUP) if /proc was mounted for another pid
 * namespace than the one this process runs in, for example after
 * `unshare --pid --fork` without `--mount-proc`. Every pid read from such a
 * /proc, directly or through ps or lsof, means a different process here, so
 * signalling them would miss the real tree or hit the wrong processes.
 * Returns quietly when /proc is missing or unreadable.
 */
export function assertOwnProc(): void {
  const seen = foreignProc();
  if (seen !== undefined) throw foreignProcError(seen);
}

let foreignCache: { value: boolean; at: number } | undefined;

/**
 * Linux only: true if /proc belongs to another pid namespace. Never throws.
 * Cached for a second, since isAlive() calls it on every poll.
 */
export function procIsForeign(): boolean {
  const now = Date.now();
  if (foreignCache && now - foreignCache.at < 1000 && now >= foreignCache.at) return foreignCache.value;
  let value = false;
  try {
    value = foreignProc() !== undefined;
  } catch {
    // keep false
  }
  foreignCache = { value, at: now };
  return value;
}

async function fromProc(): Promise<Snapshot> {
  const entries = await readdir('/proc');
  const list: RawProcess[] = [];
  await Promise.all(
    entries.map(async (entry) => {
      if (!/^\d+$/.test(entry)) return;
      try {
        const info = parseProcStat(await readFile(`/proc/${entry}/stat`, 'utf8'));
        if (info) list.push(info);
      } catch {
        // process exited while we were reading
      }
    }),
  );
  if (list.length === 0) throw new Error('/proc has no readable process entries');
  return { list };
}

function fromProcSync(): Snapshot {
  const list: RawProcess[] = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const info = parseProcStat(readFileSync(`/proc/${entry}/stat`, 'utf8'));
      if (info) list.push(info);
    } catch {
      // process exited while we were reading
    }
  }
  if (list.length === 0) throw new Error('/proc has no readable process entries');
  return { list };
}

/**
 * Parse `ps -o pid,ppid,stat,comm` style output with a header line. Column order
 * comes from the header so BSD, procps and busybox all work. The command column
 * is last and may contain spaces.
 */
export function parsePs(stdout: string): RawProcess[] {
  const lines = stdout.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length === 0) return [];
  const header = lines[0]!.trim().split(/\s+/).map((h) => h.toUpperCase());
  const iPid = header.indexOf('PID');
  const iPpid = header.indexOf('PPID');
  const iStat = header.findIndex((h) => h === 'STAT' || h === 'S');
  const iName = header.findIndex((h) => h === 'COMMAND' || h === 'COMM' || h === 'UCOMM');
  const iPgid = header.findIndex((h) => h === 'PGID' || h === 'PGRP');
  // lstart: one header word, five value words. Only supported right before the
  // command column, which is how we ask for it.
  const iStart = header.indexOf('STARTED');
  if (iPid < 0 || iPpid < 0) throw new Error(`unexpected ps header: ${lines[0]}`);
  if (iStart >= 0 && (iName !== iStart + 1 || iPid > iStart || iPpid > iStart || iPgid > iStart)) {
    throw new Error(`unexpected ps header: ${lines[0]}`);
  }
  const list: RawProcess[] = [];
  for (const line of lines.slice(1)) {
    let cols = line.trim().split(/\s+/);
    let started: number | undefined;
    if (iStart >= 0) {
      // always five words in the C locale; a value we can't read just leaves
      // the start time unknown
      started = parseLstart(cols.slice(iStart, iStart + 5));
      cols = [...cols.slice(0, iStart), '-', ...cols.slice(iStart + 5)];
    }
    const pid = Number(cols[iPid]);
    const ppid = Number(cols[iPpid]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    const name = iName >= 0 ? cols.slice(iName).join(' ') : '';
    const state = iStat >= 0 && iStat !== iName ? (cols[iStat] ?? '') : '';
    const row: RawProcess = { pid, ppid, name, state };
    const pgid = iPgid >= 0 && iPgid !== iName ? Number(cols[iPgid]) : NaN;
    if (Number.isInteger(pgid) && pgid > 0) row.pgid = pgid;
    // 0 (some kernel processes on macOS) means unknown, like elsewhere
    if (started) {
      row.started = started;
      row.wallClock = true;
    }
    list.push(row);
  }
  return list;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Parse the 5 tokens of a ps lstart value in the C locale, for example
 * `Sun Dec 27 03:42:30 2026`. ps runs with TZ=UTC0, so the time is UTC.
 * Returns milliseconds since 1970 (0 for the epoch itself, treated as unknown
 * by the caller), or undefined if the tokens don't match.
 */
export function parseLstart(tokens: string[]): number | undefined {
  if (tokens.length !== 5) return undefined;
  const [, mon, day, time, year] = tokens as [string, string, string, string, string];
  const m = MONTHS.indexOf(mon);
  const t = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(time);
  if (m < 0 || !t || !/^\d{1,2}$/.test(day) || !/^\d{4}$/.test(year)) return undefined;
  const ms = Date.UTC(Number(year), m, Number(day), Number(t[1]), Number(t[2]), Number(t[3]));
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

const PS_ATTEMPTS: string[][] = [
  ['-A', '-o', 'pid,ppid,pgid,stat,lstart,comm'],
  ['-A', '-o', 'pid,ppid,pgid,stat,comm'],
  ['-A', '-o', 'pid,ppid,stat,comm'],
  // busybox ps has no -A and lists everything by default
  ['-o', 'pid,ppid,pgid,stat,comm'],
  ['-o', 'pid,ppid,stat,comm'],
  ['-o', 'pid,ppid,comm'],
];

// First column set to try. Moves to the one that worked, so a ps that rejects
// lstart costs one failed call per process, not one per scan.
let psAttempt = 0;

export async function fromPs(timeoutMs = psTimeoutMs): Promise<Snapshot> {
  let lastError: unknown;
  for (let i = psAttempt; i < PS_ATTEMPTS.length; i++) {
    try {
      const { stdout, pid } = await run('ps', PS_ATTEMPTS[i]!, timeoutMs, { TZ: 'UTC0' });
      const list = parsePs(stdout);
      if (list.length > 0) {
        psAttempt = i;
        return { list, helperPid: pid };
      }
    } catch (err) {
      // a hung ps won't do better with other columns
      if (err instanceof HelperTimeoutError) throw err;
      lastError = err;
    }
  }
  throw lastError ?? new Error('ps returned no processes');
}

/** Blocking version of fromPs(). */
export function fromPsSync(timeoutMs = psTimeoutMs): Snapshot {
  let lastError: unknown;
  for (let i = psAttempt; i < PS_ATTEMPTS.length; i++) {
    try {
      const { stdout, pid } = runSync('ps', PS_ATTEMPTS[i]!, timeoutMs, { TZ: 'UTC0' });
      const list = parsePs(stdout);
      if (list.length > 0) {
        psAttempt = i;
        return { list, helperPid: pid };
      }
    } catch (err) {
      if (err instanceof HelperTimeoutError) throw err;
      lastError = err;
    }
  }
  throw lastError ?? new Error('ps returned no processes');
}

// Fixed script, never built from user input. Sent with -EncodedCommand so no
// quoting rules apply. CreationDate is used to drop stale parent ids, since
// Windows keeps ParentProcessId after the parent exits and pids get reused.
const PS1 = [
  '$ErrorActionPreference = "Stop"',
  // can fail when stdout is a pipe on some hosts; names are still readable without it
  'try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}',
  'Get-CimInstance -ClassName Win32_Process | ForEach-Object {',
  // microseconds since 1970, small enough to stay exact as a JS number
  "  $t = 0; if ($_.CreationDate) { $t = [long](($_.CreationDate.ToUniversalTime() - [datetime]'1970-01-01').Ticks / 10) }",
  '  "{0} {1} {2} {3}" -f $_.ProcessId, $_.ParentProcessId, $t, $_.Name',
  '}',
].join('\n');

export function parseWindowsList(stdout: string): RawProcess[] {
  const list: RawProcess[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s?(.*)$/.exec(line);
    if (!m) continue;
    list.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      started: Number(m[3]),
      name: m[4]!.trim(),
      state: '',
    });
  }
  return list;
}

async function fromPowerShell(): Promise<Snapshot> {
  const encoded = Buffer.from(PS1, 'utf16le').toString('base64');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded];
  let res: { stdout: string; pid?: number };
  try {
    res = await run('powershell.exe', args, POWERSHELL_TIMEOUT_MS);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    res = await run('pwsh.exe', args, POWERSHELL_TIMEOUT_MS);
  }
  const list = parseWindowsList(res.stdout);
  if (list.length === 0) throw new Error('PowerShell returned no processes');
  return { list, helperPid: res.pid };
}

function fromPowerShellSync(): Snapshot {
  const encoded = Buffer.from(PS1, 'utf16le').toString('base64');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded];
  let res: { stdout: string; pid?: number };
  try {
    res = runSync('powershell.exe', args, POWERSHELL_TIMEOUT_MS);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    res = runSync('pwsh.exe', args, POWERSHELL_TIMEOUT_MS);
  }
  const list = parseWindowsList(res.stdout);
  if (list.length === 0) throw new Error('PowerShell returned no processes');
  return { list, helperPid: res.pid };
}

/**
 * True unless `now` (the row for the same pid in a newer scan) shows a
 * different creation time than `was`. Unknown on either side counts as same.
 */
export function sameStart(was: number | undefined, now: RawProcess | undefined): boolean {
  return now !== undefined && (!was || now.started === undefined || now.started === was);
}

export async function snapshot(): Promise<Snapshot> {
  if (process.platform === 'win32') return fromPowerShell();
  if (process.platform === 'linux' || process.platform === 'android') {
    assertOwnProc();
    try {
      return await fromProc();
    } catch {
      // ps start times are on a different scale than /proc ones. Drop them so
      // the two are never compared within one kill().
      const snap = await fromPs();
      for (const p of snap.list) {
        delete p.started;
        delete p.wallClock;
      }
      return snap;
    }
  }
  return fromPs();
}

let procReadable: boolean | undefined;

/** Linux only: whether /proc can be read, so zombies can be told apart per pid. */
export function procWorks(): boolean {
  if (procReadable === undefined) {
    try {
      readFileSync('/proc/self/stat', 'utf8');
      procReadable = true;
    } catch {
      procReadable = false;
    }
  }
  return procReadable;
}

/** Blocking version of snapshot(), same sources in the same order. */
export function snapshotSync(): Snapshot {
  if (process.platform === 'win32') return fromPowerShellSync();
  if (process.platform === 'linux' || process.platform === 'android') {
    assertOwnProc();
    try {
      return fromProcSync();
    } catch {
      const snap = fromPsSync();
      for (const p of snap.list) {
        delete p.started;
        delete p.wallClock;
      }
      return snap;
    }
  }
  return fromPsSync();
}

/**
 * Descendants of `root` in breadth first order (parents before children).
 * Handles pid cycles and, on Windows, stale parent ids.
 *
 * `rootStarted` is the creation time `root` had when it was first seen. Pass it
 * when walking from a pid that may have exited since: if the pid now belongs to
 * a newer process, only children created during the old process's lifetime are
 * returned, so a reused pid never pulls in an unrelated tree. Children with no
 * creation time are dropped in that case.
 */
export function descendants(list: RawProcess[], root: number, rootStarted?: number): RawProcess[] {
  const byPid = new Map<number, RawProcess>();
  const children = new Map<number, RawProcess[]>();
  for (const p of list) {
    byPid.set(p.pid, p);
    if (p.pid === p.ppid) continue;
    let arr = children.get(p.ppid);
    if (!arr) children.set(p.ppid, (arr = []));
    arr.push(p);
  }
  const out: RawProcess[] = [];
  const seen = new Set<number>([root]);
  const queue: number[] = [root];
  while (queue.length > 0) {
    const parentPid = queue.shift()!;
    const parent = byPid.get(parentPid);
    for (const child of children.get(parentPid) ?? []) {
      if (seen.has(child.pid)) continue;
      if (child.wallClock || parent?.wallClock) {
        // Unix ps times: the kernel's parent ids can be trusted (orphans are
        // reparented at once) and wall clock times can step back, so only check
        // that the root pid still belongs to the process first seen.
        if (parentPid === root && rootStarted && parent?.started && parent.started !== rootStarted) continue;
      } else if (parentPid === root && rootStarted) {
        const reused = parent?.started !== undefined && parent.started !== 0 && parent.started !== rootStarted;
        if (!child.started) {
          // No creation time: can't tell whose child it is if the pid was reused.
          if (reused) continue;
        } else {
          // Must have been created by the process we first saw as root...
          if (child.started < rootStarted) continue;
          // ...and before a newer process took over its pid.
          if (reused && child.started >= parent!.started!) continue;
        }
      } else if (parent?.started && child.started && child.started < parent.started) {
        // A child cannot be older than its parent. If it is, the parent id was reused.
        continue;
      }
      seen.add(child.pid);
      out.push(child);
      queue.push(child.pid);
    }
  }
  return out;
}

/**
 * Every process in process group `pgid` plus everything below those processes,
 * parents before children. Catches children that left the parent/child tree
 * (their parent exited and they were reparented) but stayed in the group.
 * Process groups only exist on Unix, so Windows creation times are not checked.
 */
export function groupMembers(list: RawProcess[], pgid: number): RawProcess[] {
  const children = new Map<number, RawProcess[]>();
  for (const p of list) {
    if (p.pid === p.ppid) continue;
    let arr = children.get(p.ppid);
    if (!arr) children.set(p.ppid, (arr = []));
    arr.push(p);
  }
  const inSet = new Set<number>();
  const stack = list.filter((p) => p.pgid === pgid);
  for (const p of stack) inSet.add(p.pid);
  while (stack.length > 0) {
    for (const c of children.get(stack.pop()!.pid) ?? []) {
      if (inSet.has(c.pid)) continue;
      inSet.add(c.pid);
      stack.push(c);
    }
  }
  // Walk down from the processes whose parent is outside the set, so parents
  // always come before their children.
  const out: RawProcess[] = [];
  const seen = new Set<number>();
  const queue: RawProcess[] = [];
  for (const p of list) {
    if (!inSet.has(p.pid) || seen.has(p.pid)) continue;
    if (p.ppid !== p.pid && inSet.has(p.ppid)) continue;
    seen.add(p.pid);
    queue.push(p);
  }
  while (queue.length > 0) {
    const p = queue.shift()!;
    out.push(p);
    for (const c of children.get(p.pid) ?? []) {
      if (!inSet.has(c.pid) || seen.has(c.pid)) continue;
      seen.add(c.pid);
      queue.push(c);
    }
  }
  // Anything left sits in a parent id cycle; keep it rather than drop it.
  for (const p of list) if (inSet.has(p.pid) && !seen.has(p.pid)) (seen.add(p.pid), out.push(p));
  return out;
}
