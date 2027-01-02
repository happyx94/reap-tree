// Run inside a new pid namespace by namespace.test.mjs. Prints one JSON line.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { kill, isAlive } from '../../dist/esm/index.js';

// Running and not a zombie. Pid 1 here is node, which does not reap orphans.
function running(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return false;
  }
}

const child = spawn('sh', ['-c', 'sleep 30 & echo $!; sleep 30 & echo $!; wait'], { stdio: ['ignore', 'pipe', 'inherit'] });
const sleeps = await new Promise((resolve) => {
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    const pids = buf.split('\n').filter(Boolean).map(Number);
    if (pids.length >= 2) resolve(pids);
  });
});
let code = null;
let killed = 0;
try {
  killed = (await kill(child.pid, { timeout: 5000 })).pids.length;
} catch (err) {
  code = err.code ?? 'other';
}
await new Promise((r) => setTimeout(r, 300));
process.stdout.write(JSON.stringify({
    code,
    killed,
    // kill(pid, 0) works whichever /proc is mounted; the /proc check only with our own
    grandchildrenSignalable: sleeps.some(isAlive),
    grandchildrenRunning: sleeps.some(running),
  }) + '\n');
// pid 1 of the namespace: leaving takes every leftover with it
process.exit(0);
