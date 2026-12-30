// reap-tree command line: kill whatever holds a port, or a pid and everything
// it started. Meant for package.json scripts, e.g. "predev": "reap-tree port 3000".
import { readFileSync } from 'node:fs';
import { constants } from 'node:os';
import { kill, killPort, listProcesses, listTree, type KillOptions, type Protocol, type Signal } from './index.js';
import { windowsBusyPorts, withBusyPorts } from './ports.js';

const USAGE = `Usage:
  reap-tree port <port...> [options]   kill what listens on each port, and its children
  reap-tree pid <pid...> [options]     kill each process and everything it started
  reap-tree list <pid>                 print the processes below pid

Ports can be lists or ranges: 3000 3001, 3000,3001 or 3000-3005.

Options:
  -s, --signal <name>   signal to send first (default SIGTERM)
  -t, --timeout <ms>    wait this long, then SIGKILL what is left (default 5000 for
                        TERM, INT, QUIT and KILL; 0 = send and return, nothing is checked)
      --udp             port: match bound UDP sockets instead of TCP listeners
                        (kill-port's --port <list> and --method udp also work)
      --group           pid: also kill the process group led by pid (Unix)
  -q, --quiet           print errors only
      --json            print one JSON result per target
  -h, --help            show this help
  -v, --version         print the version

A free port or a pid that is already gone is not an error.
With --json every result, errors included, goes to stdout as one line. The exit code is 1
if anything could not be killed and 2 for bad arguments.`;

const MAX_TARGETS = 1024;
const MAX_PID = 2147483647;
// signals that end a process; only these wait and escalate unless -t is given
const ENDING = new Set(['SIGTERM', 'SIGINT', 'SIGQUIT', 'SIGKILL']);
const CONCURRENCY = 4;

export class UsageError extends Error {}

export interface CliArgs {
  command: 'port' | 'pid' | 'list' | 'help' | 'version';
  targets: number[];
  signal: Signal;
  timeout: number;
  timeoutSet: boolean;
  protocol: Protocol;
  group: boolean;
  quiet: boolean;
  json: boolean;
}

/** A signal name (with or without SIG) or number, always returned as its name. */
export function parseSignal(text: string): NodeJS.Signals {
  const table = constants.signals as Record<string, number>;
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    // 0 only checks that a process exists; it would be reported as killed
    const name = n > 0 ? Object.keys(table).find((k) => table[k] === n) : undefined;
    if (name) return name as NodeJS.Signals;
  } else {
    const name = text.toUpperCase().startsWith('SIG') ? text.toUpperCase() : `SIG${text.toUpperCase()}`;
    if (Object.prototype.hasOwnProperty.call(table, name)) return name as NodeJS.Signals;
  }
  throw new UsageError(`unknown signal: ${text}`);
}

function parseNumber(text: string, what: string, min: number, max: number): number {
  if (!/^\d+$/.test(text)) throw new UsageError(`invalid ${what}: ${text}`);
  const n = Number(text);
  if (n < min || n > max) throw new UsageError(`invalid ${what}: ${text}`);
  return n;
}

/** "3000", "3000,3001" and "3000-3005" into port numbers, in order, without repeats. */
export function expandPorts(items: string[]): number[] {
  const out = new Set<number>();
  for (const item of items) {
    for (const part of item.split(',')) {
      const t = part.trim();
      if (t === '') continue;
      const m = /^(\d+)-(\d+)$/.exec(t);
      if (m) {
        const a = parseNumber(m[1]!, 'port', 1, 65535);
        const b = parseNumber(m[2]!, 'port', 1, 65535);
        if (b < a) throw new UsageError(`invalid port range: ${t}`);
        if (b - a + 1 > MAX_TARGETS) throw new UsageError(`port range too large: ${t} (max ${MAX_TARGETS} ports)`);
        for (let p = a; p <= b; p++) out.add(p);
      } else {
        out.add(parseNumber(t, 'port', 1, 65535));
      }
      if (out.size > MAX_TARGETS) throw new UsageError(`too many ports (max ${MAX_TARGETS})`);
    }
  }
  return [...out];
}

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    command: 'help',
    targets: [],
    signal: 'SIGTERM',
    timeout: 5000,
    timeoutSet: false,
    protocol: 'tcp',
    group: false,
    quiet: false,
    json: false,
  };
  const positional: string[] = [];
  let command: string | undefined;
  let sawUdp = false;
  let sawSignalOrTimeout = false;
  let sawPort = false;
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i]!;
    let inline: string | undefined;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 0) {
      inline = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    const flag = (): true => {
      if (inline !== undefined) throw new UsageError(`${arg} takes no value`);
      return true;
    };
    const value = (): string => {
      if (inline !== undefined) return inline;
      const next = argv[++i];
      if (next === undefined) throw new UsageError(`${arg} needs a value`);
      return next;
    };
    switch (arg) {
      case '-h':
      case '--help':
        flag();
        return { ...args, command: 'help' };
      case '-v':
      case '--version':
        flag();
        return { ...args, command: 'version' };
      case '-s':
      case '--signal':
        args.signal = parseSignal(value());
        sawSignalOrTimeout = true;
        break;
      case '-t':
      case '--timeout':
        args.timeout = parseNumber(value(), 'timeout', 0, 24 * 60 * 60 * 1000);
        args.timeoutSet = true;
        sawSignalOrTimeout = true;
        break;
      case '--udp':
        flag();
        args.protocol = 'udp';
        sawUdp = true;
        break;
      case '--method': {
        // kill-port's spelling
        const m = value().toLowerCase();
        if (m !== 'tcp' && m !== 'udp') throw new UsageError(`invalid method: ${m}`);
        args.protocol = m;
        if (m === 'udp') sawUdp = true;
        break;
      }
      case '--port':
        // kill-port's spelling: --port 3000,3001
        if (command === undefined) command = 'port';
        sawPort = true;
        positional.push(value());
        break;
      case '--group':
        args.group = flag();
        break;
      case '-q':
      case '--quiet':
        args.quiet = flag();
        break;
      case '--json':
        args.json = flag();
        break;
      case '--': {
        const rest = argv.slice(i + 1);
        if (command === undefined && rest.length > 0) command = rest.shift();
        positional.push(...rest);
        i = argv.length;
        break;
      }
      default:
        if (arg.startsWith('-') && !/^-\d/.test(arg)) throw new UsageError(`unknown option: ${arg}`);
        if (command === undefined) command = arg;
        else positional.push(arg);
    }
  }
  if (command === undefined) throw new UsageError('missing command');
  if ((sawPort || args.protocol === 'udp' || argv.includes('--method')) && command !== 'port') {
    throw new UsageError('--port, --method and --udp only work with port');
  }
  if (command === 'port') {
    if (args.group) throw new UsageError('--group only works with pid');
    args.targets = expandPorts(positional);
  } else if (command === 'pid' || command === 'list') {
    if (sawUdp) throw new UsageError('--udp only works with port');
    if (command === 'list' && positional.length !== 1) throw new UsageError('list takes exactly one pid');
    if (command === 'list' && sawSignalOrTimeout) throw new UsageError('list does not kill; drop --signal and --timeout');
    args.targets = [...new Set(positional.map((p) => parseNumber(p, 'pid', 1, MAX_PID)))];
    if (args.targets.length > MAX_TARGETS) throw new UsageError(`too many pids (max ${MAX_TARGETS})`);
  } else if (/^\d+([,-]\d+)*$/.test(command)) {
    throw new UsageError(`unknown command: ${command} (did you mean reap-tree port ${command}?)`);
  } else {
    throw new UsageError(`unknown command: ${command}`);
  }
  if (args.targets.length === 0) throw new UsageError(`${command} needs at least one ${command === 'port' ? 'port' : 'pid'}`);
  args.command = command;
  return args;
}

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  return pkg.version;
}

async function eachLimited<T>(items: T[], fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
}

interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Runs the CLI and returns the exit code. */
export async function main(
  argv: string[],
  io: Io = { out: console.log, err: console.error },
  platform: NodeJS.Platform = process.platform,
): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    io.err(`reap-tree: ${err.message}`);
    io.err('Run reap-tree --help for usage.');
    return 2;
  }
  if (args.command === 'help') {
    io.out(USAGE);
    return 0;
  }
  if (args.command === 'version') {
    io.out(version());
    return 0;
  }

  if (args.group && platform === 'win32' && !args.quiet) {
    io.err('reap-tree: --group has no effect on Windows, which has no process groups');
  }

  if (args.command === 'list') {
    const pid = args.targets[0]!;
    try {
      const list = await listTree(pid, { group: args.group });
      if (args.json) io.out(JSON.stringify({ pid, processes: list }));
      else for (const p of list) io.out(`${p.pid}\t${p.ppid}\t${p.name}`);
      return 0;
    } catch (err) {
      io.err(`reap-tree: pid ${pid}: ${(err as Error).message}`);
      return 1;
    }
  }

  if (args.command === 'pid') {
    // kill() signals children before parents, so killing one of our own
    // parents would take this process down before it got to them
    let list: Awaited<ReturnType<typeof listProcesses>>;
    try {
      list = await listProcesses();
    } catch (err) {
      io.err(`reap-tree: could not list processes: ${(err as Error).message}`);
      return 1;
    }
    const parent = new Map(list.map((p) => [p.pid, p.ppid]));
    const ours = new Set<number>();
    for (let p: number | undefined = process.pid; p && !ours.has(p); p = parent.get(p)) ours.add(p);
    const bad = args.targets.find((t) => ours.has(t));
    if (bad !== undefined) {
      io.err(`reap-tree: pid ${bad} is reap-tree itself or one of its parents`);
      return 2;
    }
  }

  const waits = args.timeoutSet || ENDING.has(args.signal as string);
  const options: KillOptions = waits && args.timeout > 0 ? { timeout: args.timeout } : {};
  if (args.group) options.group = true;
  let failed = false;

  const run = () =>
    eachLimited(args.targets, async (target) => {
      try {
        if (args.command === 'port') {
          const r = await killPort(target, args.signal, { ...options, protocol: args.protocol });
          if (args.json) io.out(JSON.stringify({ port: target, ok: true, ...r }));
          else if (!args.quiet) {
            io.out(
              r.pids.length === 0
                ? `port ${target}: free`
                : `port ${target}: killed ${r.pids.join(', ')}${r.escalated.length ? ` (SIGKILL: ${r.escalated.join(', ')})` : ''}`,
            );
          }
        } else {
          const r = await kill(target, args.signal, options);
          if (args.json) io.out(JSON.stringify({ pid: target, ok: true, ...r }));
          else if (!args.quiet) {
            io.out(
              r.pids.length === 0
                ? `pid ${target}: not running`
                : `pid ${target}: killed ${r.pids.join(', ')}${r.escalated.length ? ` (SIGKILL: ${r.escalated.join(', ')})` : ''}`,
            );
          }
        }
      } catch (err) {
        failed = true;
        const what = args.command === 'port' ? 'port' : 'pid';
        const e = err as Error & { code?: string };
        if (args.json) io.out(JSON.stringify({ [what]: target, ok: false, error: e.message, code: e.code }));
        else io.err(`reap-tree: ${what} ${target}: ${e.message}`);
      }
    });

  // Windows starts PowerShell for every lookup, which makes a wide range slow.
  // One call lists every busy port; free ones then skip their own lookup.
  let busy: Set<number> | undefined;
  if (args.command === 'port' && args.targets.length > 3 && platform === 'win32') {
    try {
      busy = await windowsBusyPorts(args.protocol);
    } catch {
      // look each port up on its own
    }
  }
  if (busy) await withBusyPorts({ protocol: args.protocol, busy }, run);
  else await run();
  return failed ? 1 : 0;
}
