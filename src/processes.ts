import { execFile } from 'node:child_process';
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
 * Internal row. `started` is the creation time, used on Windows to reject stale
 * parent ids. `pgid` is the process group id on Unix, when the OS reports it.
 */
export interface RawProcess extends ProcessInfo {
  started?: number;
  pgid?: number;
}

interface Snapshot {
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
const POWERSHELL_TIMEOUT_MS = 60_000;

/**
 * The process list helper (ps, PowerShell) did not finish in time. Code
 * ETIMEDOUT, like TreeKillError's timeout; check the class to tell them apart.
 */
export class HelperTimeoutError extends Error {
  readonly code = 'ETIMEDOUT';
  constructor(file: string, ms: number) {
    super(`${file} did not finish within ${ms} ms`);
    this.name = 'HelperTimeoutError';
  }
}

export function run(file: string, args: string[], timeoutMs: number): Promise<{ stdout: string; pid?: number }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const child = execFile(
      file,
      args,
      {
        maxBuffer: MAX_BUFFER,
        windowsHide: true,
        env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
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
  if (!Number.isInteger(pid) || !Number.isInteger(ppid)) return undefined;
  const info: RawProcess = { pid, ppid, name: text.slice(open + 1, close), state };
  if (Number.isInteger(pgid) && pgid > 0) info.pgid = pgid;
  return info;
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
  if (iPid < 0 || iPpid < 0) throw new Error(`unexpected ps header: ${lines[0]}`);
  const list: RawProcess[] = [];
  for (const line of lines.slice(1)) {
    const cols = line.trim().split(/\s+/);
    const pid = Number(cols[iPid]);
    const ppid = Number(cols[iPpid]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    const name = iName >= 0 ? cols.slice(iName).join(' ') : '';
    const state = iStat >= 0 && iStat !== iName ? (cols[iStat] ?? '') : '';
    const row: RawProcess = { pid, ppid, name, state };
    const pgid = iPgid >= 0 && iPgid !== iName ? Number(cols[iPgid]) : NaN;
    if (Number.isInteger(pgid) && pgid > 0) row.pgid = pgid;
    list.push(row);
  }
  return list;
}

const PS_ATTEMPTS: string[][] = [
  ['-A', '-o', 'pid,ppid,pgid,stat,comm'],
  ['-A', '-o', 'pid,ppid,stat,comm'],
  // busybox ps has no -A and lists everything by default
  ['-o', 'pid,ppid,pgid,stat,comm'],
  ['-o', 'pid,ppid,stat,comm'],
  ['-o', 'pid,ppid,comm'],
];

export async function fromPs(timeoutMs = psTimeoutMs): Promise<Snapshot> {
  let lastError: unknown;
  for (const args of PS_ATTEMPTS) {
    try {
      const { stdout, pid } = await run('ps', args, timeoutMs);
      const list = parsePs(stdout);
      if (list.length > 0) return { list, helperPid: pid };
    } catch (err) {
      // a hung ps won't do better with other columns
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

export async function snapshot(): Promise<Snapshot> {
  if (process.platform === 'win32') return fromPowerShell();
  if (process.platform === 'linux' || process.platform === 'android') {
    try {
      return await fromProc();
    } catch {
      return fromPs();
    }
  }
  return fromPs();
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
      if (parentPid === root && rootStarted) {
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
