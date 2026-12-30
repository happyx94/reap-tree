import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isAlive } from '../dist/esm/index.js';
import { snapshot } from '../dist/esm/processes.js';

const fixture = fileURLToPath(new URL('./fixtures/tree.cjs', import.meta.url));
// pid -> creation time when spawned (Windows only, undefined elsewhere)
const live = new Map();
const isWindows = process.platform === 'win32';

export async function remember(pids) {
  const snap = isWindows ? await snapshot() : { list: [] };
  for (const p of pids) live.set(p, snap.list.find((r) => r.pid === p)?.started);
}

/** Spawn a real process tree. Resolves with the root child and every pid in it. */
export function spawnTree(depth, breadth, ...flags) {
  const child = spawn(process.execPath, [fixture, String(depth), String(breadth), ...flags], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return new Promise((resolve, reject) => {
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i >= 0) {
        const pids = JSON.parse(buf.slice(0, i));
        remember(pids).then(
          () => resolve({ child, pids, root: pids[0], descendants: pids.slice(1) }),
          reject,
        );
      }
    });
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`fixture exited early with ${code}`)));
  });
}

/** Remember a pid so cleanup() kills it if a test leaves it running. */
export function track(pid) {
  live.set(pid, undefined);
}

export async function waitDead(pids, ms = 5000) {
  const deadline = Date.now() + ms;
  let alive = pids.filter(isAlive);
  while (alive.length && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    alive = alive.filter(isAlive);
  }
  // Dead pids can be reused (fast on Windows), so cleanup() must not kill them later.
  for (const p of pids) if (!alive.includes(p)) live.delete(p);
  return alive;
}

/**
 * Hard kill anything a test left behind. Test files run in parallel and Windows
 * reuses pids quickly, so a pid is only killed if it still has the creation time
 * it had when spawned.
 */
export async function cleanup() {
  let now = new Map();
  if (isWindows) {
    try {
      now = new Map((await snapshot()).list.map((r) => [r.pid, r.started]));
    } catch {
      live.clear();
      return;
    }
  }
  for (const [p, started] of live) {
    if (isWindows && (started === undefined || now.get(p) !== started)) continue;
    for (const sig of isWindows ? ['SIGKILL'] : ['SIGCONT', 'SIGKILL']) {
      try {
        process.kill(p, sig);
      } catch {}
    }
  }
  live.clear();
}

export const isWin = process.platform === 'win32';
