'use strict';
// Test fixture: builds a process tree and prints the pids of the whole subtree
// as one JSON line on stdout, then stays alive. --spawn-forever (Unix only)
// keeps starting `sleep` children and logs their pids to <file>.
//
//   node tree.cjs <depth> <breadth> [--ignore-term] [--spawn-forever <file>]
const { spawn } = require('node:child_process');
const { appendFileSync } = require('node:fs');

const depth = Number(process.argv[2] || 0);
const breadth = Number(process.argv[3] || 0);
const flags = process.argv.slice(4);
const ignoreTerm = flags.includes('--ignore-term');
const foreverIdx = flags.indexOf('--spawn-forever');
const foreverFile = foreverIdx >= 0 ? flags[foreverIdx + 1] : undefined;

if (ignoreTerm) process.on('SIGTERM', () => {});
setInterval(() => {}, 1 << 30);

function child(args) {
  return spawn(process.execPath, [__filename, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
}

function firstLine(proc) {
  return new Promise((resolve, reject) => {
    let buf = '';
    proc.stdout.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i >= 0) resolve(JSON.parse(buf.slice(0, i)));
    });
    proc.on('exit', (code) => reject(new Error(`child exited early with ${code}`)));
  });
}

async function main() {
  const pids = [process.pid];
  if (depth > 0) {
    const passOn = ignoreTerm ? ['--ignore-term'] : [];
    const kids = [];
    for (let i = 0; i < breadth; i++) kids.push(child([String(depth - 1), String(breadth), ...passOn]));
    for (const list of await Promise.all(kids.map(firstLine))) pids.push(...list);
  }
  process.stdout.write(JSON.stringify(pids) + '\n');
  if (foreverFile) {
    let n = 0;
    const tick = () => {
      if (n++ >= 200) return;
      const c = spawn('sleep', ['30'], { stdio: 'ignore' });
      appendFileSync(foreverFile, `${c.pid}\n`);
      setTimeout(tick, 5);
    };
    tick();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
