import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { readdir, readFile, readlink } from 'node:fs/promises';
import { assertOwnProc, HelperTimeoutError } from './processes.js';

export type Protocol = 'tcp' | 'udp';

export interface PortOptions {
  /** 'tcp' (default) finds listening sockets, 'udp' finds bound sockets. */
  protocol?: Protocol;
}

/**
 * Something holds the port but its owner can't be found, usually because it
 * belongs to another user. Code EACCES.
 */
export class PortOwnerError extends Error {
  readonly code = 'EACCES';
  readonly port: number;
  constructor(port: number, protocol: Protocol) {
    super(`${protocol} port ${port} is in use, but its owner is not visible to this user`);
    this.name = 'PortOwnerError';
    this.port = port;
  }
}

const HELPER_TIMEOUT_MS = 20_000;
const POWERSHELL_TIMEOUT_MS = 60_000;
const LISTEN = '0A';

/** Throws a TypeError unless port is an integer from 1 to 65535. */
export function assertPort(port: unknown): number {
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new TypeError(`port must be an integer from 1 to 65535, got ${typeof port === 'number' ? port : typeof port}`);
  }
  return port;
}

export function assertProtocol(protocol: unknown): Protocol {
  if (protocol === undefined) return 'tcp';
  if (protocol === 'tcp' || protocol === 'udp') return protocol;
  throw new TypeError(`protocol must be 'tcp' or 'udp', got ${String(protocol)}`);
}

/**
 * Socket inodes from /proc/net/{tcp,tcp6,udp,udp6} whose local port is `port`.
 * For TCP only listening sockets count.
 */
export function parseProcNet(text: string, port: number, protocol: Protocol): string[] {
  const out: string[] = [];
  for (const line of text.split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10) continue;
    const local = cols[1]!;
    const hex = local.slice(local.lastIndexOf(':') + 1);
    if (!/^[0-9A-Fa-f]{1,4}$/.test(hex) || parseInt(hex, 16) !== port) continue;
    if (protocol === 'tcp' && cols[3]!.toUpperCase() !== LISTEN) continue;
    const inode = cols[9]!;
    if (inode !== '0' && /^\d+$/.test(inode)) out.push(inode);
  }
  return out;
}

async function procInodes(port: number, protocol: Protocol): Promise<Set<string>> {
  const inodes = new Set<string>();
  let readAny = false;
  for (const file of [protocol, `${protocol}6`]) {
    let text: string;
    try {
      text = await readFile(`/proc/net/${file}`, 'utf8');
    } catch {
      continue; // no IPv6, for example
    }
    readAny = true;
    for (const i of parseProcNet(text, port, protocol)) inodes.add(i);
  }
  if (!readAny) throw new Error('/proc/net is not readable');
  return inodes;
}

async function fromProc(port: number, protocol: Protocol): Promise<number[]> {
  const inodes = await procInodes(port, protocol);
  if (inodes.size === 0) return [];

  const owners = new Set<number>();
  const entries = await readdir('/proc');
  await Promise.all(
    entries.map(async (entry) => {
      if (!/^\d+$/.test(entry)) return;
      let fds: string[];
      try {
        fds = await readdir(`/proc/${entry}/fd`);
      } catch {
        return; // gone, or another user's process
      }
      for (const fd of fds) {
        let target: string;
        try {
          target = await readlink(`/proc/${entry}/fd/${fd}`);
        } catch {
          continue;
        }
        const m = /^socket:\[(\d+)\]$/.exec(target);
        if (m && inodes.has(m[1]!)) {
          owners.add(Number(entry));
          return;
        }
      }
    }),
  );
  if (owners.size === 0) {
    // the owner may have exited between the two reads
    const again = await procInodes(port, protocol);
    if (![...inodes].some((i) => again.has(i))) return [];
    throw new PortOwnerError(port, protocol);
  }
  return [...owners].sort((a, b) => a - b);
}

/** Run a helper and return stdout plus the exit code. Only spawn failures and timeouts reject. */
function capture(file: string, args: string[], timeoutMs: number): Promise<{ stdout: string; code: number }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const child = execFile(
      file,
      args,
      { windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } },
      (err, stdout) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const code = (err as { code?: unknown } | null)?.code;
        if (err && typeof code !== 'number') return reject(err);
        resolve({ stdout: String(stdout), code: typeof code === 'number' ? code : 0 });
      },
    );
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

/** One pid per line, as printed by the PowerShell script. */
export function parsePidLines(stdout: string): number[] {
  const out = new Set<number>();
  for (const line of stdout.split(/\r?\n/)) {
    const t = line.trim();
    if (/^[1-9]\d*$/.test(t)) out.add(Number(t));
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * lsof -F pn output: keep pids that have a socket whose local address ends in
 * :port. `-iUDP:53` also matches sockets whose remote port is 53.
 */
export function parseLsofFields(stdout: string, port: number): number[] {
  const out = new Set<number>();
  let pid = 0;
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('p')) {
      pid = /^p[1-9]\d*$/.test(line) ? Number(line.slice(1)) : 0;
    } else if (line.startsWith('n') && pid > 0) {
      const local = line.slice(1).split('->')[0]!;
      const m = /:(\d+)$/.exec(local);
      if (m && Number(m[1]) === port) out.add(pid);
    }
  }
  return [...out].sort((a, b) => a - b);
}

async function fromLsof(port: number, protocol: Protocol): Promise<number[]> {
  const args =
    protocol === 'tcp' ? ['-nP', '-Fpn', `-iTCP:${port}`, '-sTCP:LISTEN'] : ['-nP', '-Fpn', `-iUDP:${port}`];
  let res: { stdout: string; code: number } | undefined;
  for (const file of ['lsof', '/usr/sbin/lsof', '/usr/bin/lsof']) {
    try {
      res = await capture(file, args, HELPER_TIMEOUT_MS);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  if (!res) throw Object.assign(new Error('finding a port owner needs lsof on this system'), { code: 'ENOTSUP' });
  const pids = parseLsofFields(res.stdout, port);
  // lsof exits 1 when nothing matched
  if (pids.length === 0 && res.code !== 0 && res.code !== 1) throw new Error(`lsof exited with ${res.code}`);
  return pids;
}

/** Rows of Windows netstat -ano output that are listening (TCP) or bound (UDP) sockets. */
function netstatRows(stdout: string, protocol: Protocol): { port: number; pid: number }[] {
  const rows: { port: number; pid: number }[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols[0]?.toLowerCase() !== protocol) continue;
    // a translated state name may contain spaces; the pid is always last
    if (cols.length < (protocol === 'tcp' ? 5 : 4)) continue;
    const local = /:(\d+)$/.exec(cols[1]!);
    if (!local) continue;
    if (protocol === 'tcp' && !/:0$/.test(cols[2]!)) continue;
    const pid = cols[cols.length - 1]!;
    rows.push({ port: Number(local[1]), pid: /^[1-9]\d*$/.test(pid) ? Number(pid) : 0 });
  }
  return rows;
}

/**
 * Windows netstat -ano lines whose local address ends in :port. TCP rows must
 * have a foreign address of port 0, which is how a listening socket shows up
 * in every language (the state column is translated).
 */
export function parseNetstat(stdout: string, port: number, protocol: Protocol): number[] {
  const out = new Set<number>();
  for (const row of netstatRows(stdout, protocol)) if (row.port === port && row.pid > 0) out.add(row.pid);
  return [...out].sort((a, b) => a - b);
}

/** Every local port in netstat -ano output with a listening (TCP) or bound (UDP) socket. */
export function parseNetstatPorts(stdout: string, protocol: Protocol): Set<number> {
  return new Set(netstatRows(stdout, protocol).map((r) => r.port));
}

function windowsScript(port: number, protocol: Protocol): string {
  // port is a checked integer, nothing else from the caller goes in here
  const get =
    protocol === 'tcp'
      ? `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue`
      : `Get-NetUDPEndpoint -LocalPort ${port} -ErrorAction SilentlyContinue`;
  // "no match" is a non-terminating error that can still set the exit code;
  // a missing cmdlet stays a terminating one and skips the exit 0
  return [
    '$ErrorActionPreference = "Stop"',
    `@(${get}) | ForEach-Object { $_.OwningProcess } | Sort-Object -Unique`,
    'exit 0',
  ].join('\n');
}

function windowsPortsScript(protocol: Protocol): string {
  const get =
    protocol === 'tcp'
      ? 'Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue'
      : 'Get-NetUDPEndpoint -ErrorAction SilentlyContinue';
  return [
    '$ErrorActionPreference = "Stop"',
    `@(${get}) | ForEach-Object { $_.LocalPort } | Sort-Object -Unique`,
    'exit 0',
  ].join('\n');
}

async function runPowerShell(script: string): Promise<string | undefined> {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded];
  for (const file of ['powershell.exe', 'pwsh.exe']) {
    try {
      const res = await capture(file, args, POWERSHELL_TIMEOUT_MS);
      if (res.code === 0) return res.stdout;
      return undefined; // the cmdlets are missing or failed; netstat instead
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  return undefined;
}

async function netstatOutput(protocol: Protocol): Promise<string> {
  const res = await capture('netstat.exe', ['-ano', '-p', protocol === 'tcp' ? 'TCP' : 'UDP'], HELPER_TIMEOUT_MS);
  if (res.code !== 0) throw new Error(`netstat exited with ${res.code}`);
  const v6 = await capture('netstat.exe', ['-ano', '-p', protocol === 'tcp' ? 'TCPv6' : 'UDPv6'], HELPER_TIMEOUT_MS);
  return `${res.stdout}\n${v6.stdout}`;
}

/**
 * @internal Windows only: every local port that has a listening (TCP) or
 * bound (UDP) socket, from one PowerShell or netstat call. The CLI uses it to
 * skip the per-port lookup for free ports.
 */
export async function windowsBusyPorts(protocol: Protocol): Promise<Set<number>> {
  if (process.platform !== 'win32') throw Object.assign(new Error('windowsBusyPorts is Windows only'), { code: 'ENOTSUP' });
  const out = await runPowerShell(windowsPortsScript(protocol));
  // the script prints one port per line, same shape as the pid lines
  if (out !== undefined) return new Set(parsePidLines(out));
  return parseNetstatPorts(await netstatOutput(protocol), protocol);
}

interface BusyPorts {
  protocol: Protocol;
  busy: Set<number>;
}

const busyPorts = new AsyncLocalStorage<BusyPorts>();

/**
 * @internal For the CLI. Inside fn, portOwners() answers "free" for ports of
 * that protocol that are not in `busy`, without a lookup. Ports in `busy` are
 * still looked up fresh, so pids always come from a current read. Scoped to
 * fn's async context, so other callers never see it.
 */
export function withBusyPorts<T>(hint: BusyPorts, fn: () => Promise<T>): Promise<T> {
  return busyPorts.run(hint, fn);
}

async function fromWindows(port: number, protocol: Protocol): Promise<number[]> {
  const out = await runPowerShell(windowsScript(port, protocol));
  if (out !== undefined) return parsePidLines(out);
  return parseNetstat(await netstatOutput(protocol), port, protocol);
}

/** Pids that listen on (TCP) or are bound to (UDP) a local port, lowest first. */
export async function portOwners(port: number, protocol: Protocol): Promise<number[]> {
  const hint = busyPorts.getStore();
  if (hint && hint.protocol === protocol && !hint.busy.has(port)) return [];
  if (process.platform === 'win32') return fromWindows(port, protocol);
  if (process.platform === 'linux' || process.platform === 'android') {
    // lsof reads the same /proc, so there is no fallback for this
    assertOwnProc();
    try {
      return await fromProc(port, protocol);
    } catch (err) {
      if (!(err instanceof PortOwnerError)) return fromLsof(port, protocol);
      // root-owned or another user's socket: lsof can't see more without root
      // either, but try it in case it can
      try {
        const pids = await fromLsof(port, protocol);
        if (pids.length > 0) return pids;
      } catch {
        // keep the clearer error
      }
      throw err;
    }
  }
  return fromLsof(port, protocol);
}
