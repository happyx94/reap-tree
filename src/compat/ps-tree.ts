import { listTree } from '../index.js';

/** Row shape returned by the ps-tree package. All values are strings. */
export interface PsTreeChild {
  PPID: string;
  PID: string;
  STAT: string;
  COMMAND: string;
  /** Present on macOS, where ps-tree used the BSD `comm` header. */
  COMM?: string;
}

export type PsTreeCallback = (error: Error | null, children: readonly PsTreeChild[]) => void;

function toRows(list: Awaited<ReturnType<typeof listTree>>): PsTreeChild[] {
  return list.map((p) => {
    const row: PsTreeChild = { PPID: String(p.ppid), PID: String(p.pid), STAT: p.state, COMMAND: p.name };
    if (process.platform === 'darwin') row.COMM = p.name;
    return row;
  });
}

/**
 * Drop-in replacement for the ps-tree package: psTree(pid, callback). Without a
 * callback it returns a promise instead of throwing.
 */
function psTree(pid: number | string, callback: PsTreeCallback): void;
function psTree(pid: number | string): Promise<PsTreeChild[]>;
function psTree(pid: number | string, callback?: PsTreeCallback): void | Promise<PsTreeChild[]> {
  const run = async () => {
    const n = typeof pid === 'string' && /^\s*\d+\s*$/.test(pid) ? Number(pid) : pid;
    return toRows(await listTree(n as number));
  };
  if (typeof callback !== 'function') return run();
  run().then(
    (rows) => callback(null, rows),
    (err: Error) => callback(err, []),
  );
}

export default psTree;
