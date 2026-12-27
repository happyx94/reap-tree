// Runs the test files with node --test, with a few guards for CI:
// - a per test timeout (Node 20.11+), so a stuck test fails with its name, and
//   --test-force-exit so a leaked handle can't keep a test file alive
// - a watchdog for the whole run that prints the process table and kills what
//   the tests started, so a hang can't sit until the CI job limit
// - after the run, a test process left stopped (state T) fails the run, since a
//   frozen leftover is a bug in kill() and can keep CI output pipes open
//
// The run gets its own process group and piped output, so leftovers never hold
// the CI runner's stdout or stderr.
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { listProcesses } from '../dist/esm/index.js';

const isWin = process.platform === 'win32';
const RUN_LIMIT_MS = Number(process.env.REAP_TREE_TEST_LIMIT_MS) || 5 * 60 * 1000;
const TEST_TIMEOUT_MS = 60 * 1000;
const PS_LIMIT_MS = 10 * 1000;
// what the tests spawn
const TEST_NAMES = new Set(['node', 'sh', 'bash', 'dash', 'sleep']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const files = readdirSync('test')
  .filter((f) => /\.test\.(mjs|cjs)$/.test(f))
  .sort()
  .map((f) => join('test', f));

const [major, minor] = process.versions.node.split('.').map(Number);
const args = ['--test'];
if (major > 20 || (major === 20 && minor >= 11)) args.push(`--test-timeout=${TEST_TIMEOUT_MS}`);
// don't let a leaked handle keep a test file running after its tests are done
if (major > 20 || (major === 20 && minor >= 14)) args.push('--test-force-exit');

/** Run a command with a hard time limit that doesn't wait for a stuck child. */
function capture(file, argv, ms) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (text) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(text);
    };
    const c = spawn(file, argv, { stdio: ['ignore', 'pipe', 'ignore'] });
    c.stdout.on('data', (d) => (out += d));
    c.on('error', (err) => finish(`${file} failed: ${err.message}`));
    c.on('close', () => finish(out));
    const timer = setTimeout(() => {
      try {
        c.kill('SIGKILL');
      } catch {}
      c.stdout.destroy();
      c.unref();
      finish(`${file} did not finish within ${ms} ms\n${out}`);
    }, ms);
  });
}

const psTable = () =>
  isWin ? Promise.resolve('') : capture('ps', ['-A', '-o', 'pid,ppid,pgid,stat,etime,command'], PS_LIMIT_MS);

async function processes() {
  try {
    return await listProcesses();
  } catch (err) {
    console.error(`could not list processes: ${err.message}`);
    return undefined;
  }
}

function exit(status) {
  // stdout and stderr are async pipes on macOS; let them drain first
  process.stderr.write('', () => process.stdout.write('', () => process.exit(status)));
}

const before = isWin ? new Set() : new Set(((await processes()) ?? []).map((p) => p.pid));

const child = spawn(process.execPath, [...args, ...files], {
  stdio: ['ignore', 'pipe', 'pipe'],
  detached: !isWin,
});
child.stdout.on('data', (d) => process.stdout.write(d));
child.stderr.on('data', (d) => process.stderr.write(d));

function signalGroup(sig) {
  try {
    if (isWin) child.kill(sig);
    else process.kill(-child.pid, sig);
  } catch {
    // already gone
  }
}

function stopRun() {
  signalGroup('SIGCONT');
  signalGroup('SIGKILL');
  child.stdout.destroy();
  child.stderr.destroy();
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    stopRun();
    process.exit(1);
  });
}

// output is complete once both pipes close; leftovers holding them are cut off below
const closed = new Promise((resolve) => child.on('close', resolve));
const exited = new Promise((resolve) => {
  child.on('exit', (code) => resolve({ code }));
  child.on('error', (err) => {
    console.error(`could not start node --test: ${err.message}`);
    resolve({ code: 1 });
  });
});
let timer;
const timedOut = new Promise((resolve) => {
  timer = setTimeout(() => resolve('timeout'), RUN_LIMIT_MS);
});
const result = await Promise.race([exited, timedOut]);
clearTimeout(timer);

let status = 1;
try {
  if (result === 'timeout') {
    console.error(`\ntest run still going after ${RUN_LIMIT_MS / 1000}s, process table:`);
    console.error(await psTable());
  } else {
    status = result.code ?? 1;
    await Promise.race([closed, sleep(2000)]);
    if (!isWin) {
      // give SIGKILLed processes a moment to be reaped
      await sleep(500);
      const now = await processes();
      if (!now) {
        status = 1;
      } else {
        const stopped = now.filter(
          (p) =>
            !before.has(p.pid) &&
            p.pid !== process.pid &&
            p.state.startsWith('T') &&
            TEST_NAMES.has(basename(p.name)),
        );
        if (stopped.length > 0) {
          console.error('\nprocesses left stopped after the tests:');
          for (const p of stopped) console.error(`  pid ${p.pid} ppid ${p.ppid} ${p.state} ${p.name}`);
          console.error(await psTable());
          for (const p of stopped) {
            for (const sig of ['SIGCONT', 'SIGKILL']) {
              try {
                process.kill(p.pid, sig);
              } catch {}
            }
          }
          status = 1;
        }
      }
    }
  }
} finally {
  stopRun();
}
exit(status);
