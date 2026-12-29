// Test fixture: starts a small tree, prints its pids, then exits through
// process.exit(). The exit handler kills the tree with killSync() and prints
// the result, since nothing async runs at that point.
import { spawn } from 'node:child_process';
import { writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { killSync } from '../../dist/esm/index.js';

const tree = fileURLToPath(new URL('./tree.cjs', import.meta.url));
const child = spawn(process.execPath, [tree, '1', '2'], { stdio: ['ignore', 'pipe', 'inherit'] });

let buf = '';
child.stdout.on('data', (d) => {
  buf += d;
  const i = buf.indexOf('\n');
  if (i < 0) return;
  writeSync(1, buf.slice(0, i + 1));
  process.on('exit', () => {
    try {
      const res = killSync(child.pid, 'SIGTERM', { timeout: 3000 });
      writeSync(1, JSON.stringify(res) + '\n');
    } catch (err) {
      writeSync(1, JSON.stringify({ error: String(err), stack: err?.stack }) + '\n');
      process.exitCode = 1;
    }
  });
  process.exit(0);
});
child.on('exit', (code) => {
  console.error(`tree exited early with ${code}`);
  process.exit(1);
});
