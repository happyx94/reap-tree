import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { kill, listTree, TreeKillError } from '../dist/esm/index.js';
import { _setPsTimeout, _setStartReader } from '../dist/esm/processes.js';
import { spawnTree, waitDead, cleanup, track, isWin } from './helpers.mjs';

after(cleanup);

test('kill() removes the whole tree, children first, root last', async () => {
  const t = await spawnTree(2, 2);
  assert.equal(t.pids.length, 7);
  const res = await kill(t.root);
  assert.deepEqual([...res.pids].sort(), [...t.pids].sort());
  assert.equal(res.pids.at(-1), t.root);
  assert.deepEqual(res.escalated, []);
  assert.deepEqual(await waitDead(t.pids), []);
});

test('kill() with SIGKILL and a timeout waits for exit', async () => {
  const t = await spawnTree(1, 3);
  const res = await kill(t.root, 'SIGKILL', { timeout: 5000 });
  assert.equal(res.pids.length, 4);
  assert.deepEqual(await waitDead(t.pids, 100), []);
});

test('kill() on a subtree leaves the parent alone', async () => {
  const t = await spawnTree(2, 1);
  const [root, mid, leaf] = t.pids;
  await kill(mid, { timeout: 5000 });
  assert.deepEqual(await waitDead([mid, leaf]), []);
  assert.deepEqual(await waitDead([root], 200), [root]);
  await kill(root, { timeout: 5000 });
});

test('kill() resolves empty for a pid that is gone', async () => {
  const t = await spawnTree(0, 0);
  await kill(t.root, { timeout: 5000 });
  const res = await kill(t.root);
  assert.deepEqual(res, { pids: [], escalated: [] });
});

test('kill() rejects bad input without touching anything', async () => {
  for (const bad of [0, -1, 1.5, NaN, Infinity, 2 ** 32, '123', '1; rm -rf /', null, undefined, {}]) {
    await assert.rejects(kill(bad), TypeError, `pid ${String(bad)}`);
  }
  await assert.rejects(kill(process.pid, 'SIGNOPE'), TypeError);
  await assert.rejects(kill(process.pid, 'SIGTERM', { timeout: -1 }), TypeError);
  await assert.rejects(kill(process.pid, -9), TypeError);
});

test('kill() escalates to SIGKILL after the timeout', { skip: isWin && 'Windows has no SIGTERM handlers' }, async () => {
  const t = await spawnTree(1, 2, '--ignore-term');
  const res = await kill(t.root, 'SIGTERM', { timeout: 300 });
  assert.deepEqual([...res.escalated].sort(), [...t.pids].sort());
  assert.equal(res.escalated.at(-1), t.root);
  assert.deepEqual(await waitDead(t.pids), []);
});

test('kill() with escalate: false rejects with ETIMEDOUT', { skip: isWin && 'Windows has no SIGTERM handlers' }, async () => {
  const t = await spawnTree(0, 0, '--ignore-term');
  await assert.rejects(kill(t.root, 'SIGTERM', { timeout: 200, escalate: false }), (err) => {
    assert.ok(err instanceof TreeKillError);
    assert.equal(err.code, 'ETIMEDOUT');
    assert.deepEqual(err.pids, [t.root]);
    return true;
  });
  await kill(t.root, 'SIGKILL', { timeout: 5000 });
});

test('kill() catches children spawned while it runs', { skip: isWin && 'Unix only' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reap-tree-'));
  const log = join(dir, 'pids');
  try {
    const t = await spawnTree(0, 0, '--spawn-forever', log);
    await new Promise((r) => setTimeout(r, 150));
    await kill(t.root, 'SIGTERM', { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 100));
    const spawned = readFileSync(log, 'utf8').split('\n').filter(Boolean).map(Number);
    assert.ok(spawned.length > 3, `only ${spawned.length} children were spawned`);
    assert.deepEqual(await waitDead(spawned, 2000), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('freeze: false still kills a static tree', { skip: isWin && 'Unix only' }, async () => {
  const t = await spawnTree(2, 2);
  await kill(t.root, 'SIGTERM', { freeze: false, timeout: 5000 });
  assert.deepEqual(await waitDead(t.pids), []);
});

test('non terminating signals are delivered without killing', { skip: isWin && 'Unix only' }, async () => {
  const t = await spawnTree(1, 1);
  const res = await kill(t.root, 'SIGCONT');
  assert.equal(res.pids.length, 2);
  assert.equal((await listTree(t.root)).length, 1);
  await kill(t.root, 'SIGKILL', { timeout: 5000 });
});

/**
 * Start `sh` as a process group leader whose subshell backgrounds a `sleep` and
 * exits, so the sleep is orphaned out of the tree but stays in the group.
 * With `keepRoot`, sh keeps running; otherwise it exits right away.
 */
function spawnOrphan(keepRoot, ignoreTerm = false) {
  const trap = ignoreTerm ? "trap '' TERM; " : '';
  const script = `(${trap}sleep 30 >/dev/null 2>&1 & echo $!)${keepRoot ? '; exec sleep 30' : ''}`;
  const child = spawn('sh', ['-c', script], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((r) => child.on('exit', r));
  track(child.pid);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('sh never printed the orphan pid')), 10000);
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i >= 0) {
        clearTimeout(timer);
        const orphan = Number(buf.slice(0, i));
        track(orphan);
        resolve({ root: child.pid, orphan, exited: withTimeout(exited, 'sh did not exit'), child });
      }
    });
    child.on('error', reject);
  });
}

function withTimeout(promise, message, ms = 10000) {
  let timer;
  const t = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(message)), ms)));
  return Promise.race([promise, t]).finally(() => clearTimeout(timer));
}


/** Wait until the subshell that started the orphan has exited. */
async function waitOrphaned(t) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if ((await listTree(t.root)).length === 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('orphan never left the tree');
}

test('group: true also kills orphans left in the process group', { skip: isWin && 'Unix only', timeout: 30000 }, async () => {
  const t = await spawnOrphan(true);
  // without group the orphan is out of reach
  await waitOrphaned(t);
  assert.ok((await listTree(t.root, { group: true })).some((p) => p.pid === t.orphan));
  const res = await kill(t.root, 'SIGTERM', { group: true, timeout: 5000 });
  assert.ok(res.pids.includes(t.orphan));
  assert.equal(res.pids.at(-1), t.root);
  assert.deepEqual(await waitDead([t.root, t.orphan]), []);
});

test('group: true works after the group leader has exited', { skip: isWin && 'Unix only', timeout: 30000 }, async () => {
  const t = await spawnOrphan(false);
  await t.exited;
  assert.deepEqual(await kill(t.root), { pids: [], escalated: [] });
  assert.deepEqual(await waitDead([t.orphan], 200), [t.orphan]);
  const res = await kill(t.root, 'SIGTERM', { group: true, timeout: 5000 });
  assert.deepEqual(res.pids, [t.orphan]);
  assert.deepEqual(await waitDead([t.orphan]), []);
});

test('group: true with freeze: false and SIGKILL', { skip: isWin && 'Unix only', timeout: 30000 }, async () => {
  const t = await spawnOrphan(true);
  const res = await kill(t.root, 'SIGKILL', { group: true, freeze: false, timeout: 5000 });
  assert.ok(res.pids.includes(t.orphan));
  assert.deepEqual(await waitDead([t.root, t.orphan]), []);
});

test('group: true on a pid that leads no group is the same as without', { timeout: 30000 }, async () => {
  const t = await spawnTree(1, 2);
  const res = await kill(t.root, { group: true, timeout: 5000 });
  assert.deepEqual([...res.pids].sort(), [...t.pids].sort());
  assert.deepEqual(await waitDead(t.pids), []);
});

test('group: true escalates to SIGKILL for an orphan that ignores SIGTERM', { skip: isWin && 'Unix only', timeout: 30000 }, async () => {
  const t = await spawnOrphan(true, true);
  await waitOrphaned(t);
  const res = await kill(t.root, 'SIGTERM', { group: true, timeout: 500 });
  assert.ok(res.escalated.includes(t.orphan), `escalated: ${res.escalated}`);
  assert.ok(!res.escalated.includes(t.root));
  assert.deepEqual(await waitDead([t.root, t.orphan]), []);
});

test('group: true escalates after the leader has exited', { skip: isWin && 'Unix only', timeout: 30000 }, async () => {
  const t = await spawnOrphan(false, true);
  await t.exited;
  const res = await kill(t.root, 'SIGTERM', { group: true, timeout: 500 });
  assert.deepEqual(res.pids, [t.orphan]);
  assert.deepEqual(res.escalated, [t.orphan]);
  assert.deepEqual(await waitDead([t.orphan]), []);
});

/** Put a fake ps first on PATH whose call number `hangAt` hangs; the others run the real one. */
function hangingPs(hangAt) {
  const dir = mkdtempSync(join(tmpdir(), 'reap-tree-ps-'));
  const count = join(dir, 'count');
  writeFileSync(
    join(dir, 'ps'),
    `#!/bin/sh\necho x >> '${count}'\nif [ "$(wc -l < '${count}' | tr -d ' ')" -eq ${hangAt} ]; then exec sleep 120; fi\nexec /bin/ps "$@"\n`,
    { mode: 0o755 },
  );
  return dir;
}

for (const [hangAt, when] of [
  [1, 'before the freeze'],
  [2, 'mid freeze'],
]) {
  test(`kill() still works when ps hangs ${when}`, { skip: process.platform !== 'darwin' && 'macOS reads the process list through ps', timeout: 60000 }, async () => {
    // Call 1 is the first freeze scan, call 2 the rescan after the tree was
    // stopped. kill() should give up on the hung call, resume anything it
    // stopped and still kill the whole tree with SIGTERM, no escalation.
    const t = await spawnTree(1, 2);
    const dir = hangingPs(hangAt);
    const oldPath = process.env.PATH;
    process.env.PATH = `${dir}:${oldPath}`;
    _setPsTimeout(1000);
    try {
      const res = await kill(t.root, 'SIGTERM', { timeout: 5000 });
      assert.deepEqual([...res.pids].sort(), [...t.pids].sort());
      assert.deepEqual(res.escalated, []);
      assert.deepEqual(await waitDead(t.pids), []);
    } finally {
      _setPsTimeout(20000);
      process.env.PATH = oldPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('Linux: a pid whose start time changed is never signalled', { skip: process.platform !== 'linux' && 'Linux only', timeout: 30000 }, async () => {
  const t = await spawnTree(1, 2);
  const [, reused, other] = t.pids;
  // pretend `reused` exited after the scan and its pid went to a new process
  let calls = 0;
  _setStartReader((pid) => {
    const real = procStart(pid);
    if (pid !== reused || real === null) return real;
    calls++;
    return real + 1;
  });
  try {
    const res = await kill(t.root, 'SIGTERM', { timeout: 5000 });
    assert.ok(calls > 0, 'start time never checked');
    assert.ok(!res.pids.includes(reused), 'reused pid was signalled');
    assert.ok(res.pids.includes(other));
    assert.ok(res.pids.includes(t.root));
    assert.deepEqual(await waitDead([t.root, other]), []);
    // not stopped either: it must still be running normally
    const state = readFileSync(`/proc/${reused}/stat`, 'utf8').split(') ')[1][0];
    assert.notEqual(state, 'T');
    assert.deepEqual(await waitDead([reused], 200), [reused]);
  } finally {
    _setStartReader();
    process.kill(reused, 'SIGKILL');
  }
  assert.deepEqual(await waitDead([reused]), []);
});

function procStart(pid) {
  try {
    return Number(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')[19]);
  } catch {
    return null;
  }
}

test('Linux: an unreadable start time still signals the pid', { skip: process.platform !== 'linux' && 'Linux only', timeout: 30000 }, async () => {
  const t = await spawnTree(1, 1);
  const [, child] = t.pids;
  // like hidepid or EACCES: can't tell, so it must not be treated as reused
  _setStartReader((pid) => (pid === child ? undefined : procStart(pid)));
  try {
    const res = await kill(t.root, 'SIGTERM', { timeout: 5000 });
    assert.ok(res.pids.includes(child));
  } finally {
    _setStartReader();
  }
  assert.deepEqual(await waitDead(t.pids), []);
});
