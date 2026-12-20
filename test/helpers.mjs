import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isAlive } from '../dist/esm/index.js';

const fixture = fileURLToPath(new URL('./fixtures/tree.cjs', import.meta.url));
const live = new Set();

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
        for (const p of pids) live.add(p);
        resolve({ child, pids, root: pids[0], descendants: pids.slice(1) });
      }
    });
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`fixture exited early with ${code}`)));
  });
}

export async function waitDead(pids, ms = 5000) {
  const deadline = Date.now() + ms;
  let alive = pids.filter(isAlive);
  while (alive.length && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    alive = alive.filter(isAlive);
  }
  return alive;
}

/** Hard kill anything a test left behind. */
export function cleanup() {
  for (const p of live) {
    try {
      process.kill(p, 'SIGKILL');
    } catch {}
  }
  live.clear();
}

export const isWin = process.platform === 'win32';
