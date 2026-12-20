import { kill, type Signal } from '../index.js';

export type TreeKillCallback = (error?: Error) => void;

function toPid(pid: unknown): number | undefined {
  if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) return pid;
  if (typeof pid === 'string' && /^\s*\d+\s*$/.test(pid)) {
    const n = Number(pid);
    if (n > 0) return n;
  }
  return undefined;
}

/**
 * Drop-in replacement for the tree-kill package. Same signature:
 * treeKill(pid, [signal], [callback]). Throws if pid is invalid and no
 * callback is given, like tree-kill. Unlike tree-kill, strings such as
 * "123abc" are rejected instead of being parsed to 123.
 */
function treeKill(pid: number | string, callback?: TreeKillCallback): void;
function treeKill(pid: number | string, signal?: string | number, callback?: TreeKillCallback): void;
function treeKill(
  pid: number | string,
  signal?: string | number | TreeKillCallback,
  callback?: TreeKillCallback,
): void {
  if (typeof signal === 'function' && callback === undefined) {
    callback = signal;
    signal = undefined;
  }
  const n = toPid(pid);
  if (n === undefined) {
    const err = new Error('pid must be a number');
    if (callback) return callback(err);
    throw err;
  }
  let p: Promise<unknown>;
  try {
    // tree-kill ignores the signal on Windows and force kills the tree
    const sig = process.platform === 'win32' ? 'SIGKILL' : ((signal as Signal | undefined) ?? 'SIGTERM');
    p = kill(n, sig);
  } catch (err) {
    if (callback) return callback(err as Error);
    throw err;
  }
  p.then(
    () => callback?.(),
    (err: Error) => {
      if (callback) callback(err);
      // tree-kill throws when there is no callback; an unhandled rejection is the closest match
      else Promise.reject(err);
    },
  );
}

export default treeKill;
