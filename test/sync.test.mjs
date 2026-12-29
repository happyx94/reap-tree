import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  kill,
  killSync,
  listProcesses,
  listProcessesSync,
  listTree,
  listTreeSync,
  TreeKillError,
} from '../dist/esm/index.js';
import { spawnTree, waitDead, cleanup, track, isWin } from './helpers.mjs';

after(cleanup);

test('killSync() removes the whole tree, children first, root last', async () => {
  const t = await spawnTree(2, 2);
  const res = killSync(t.root);
  assert.deepEqual([...res.pids].sort(), [...t.pids].sort());
  assert.equal(res.pids.at(-1), t.root);
  assert.deepEqual(res.escalated, []);
  assert.deepEqual(await waitDead(t.pids), []);
});

test('killSync() with a timeout returns after the tree is gone', async () => {
  const t = await spawnTree(1, 3);
  const res = killSync(t.root, 'SIGKILL', { timeout: 5000 });
  assert.equal(res.pids.length, 4);
  assert.deepEqual(res.escalated, []);
  // our own children are zombies until the event loop runs, which isAlive()
  // only sees through on Linux, so give it a moment
  assert.deepEqual(await waitDead(t.pids, 2000), []);
});

test('killSync() returns empty for a pid that is gone', async () => {
  const t = await spawnTree(0, 0);
  killSync(t.root, { timeout: 5000 });
  assert.deepEqual(killSync(t.root), { pids: [], escalated: [] });
});

test('killSync() throws on bad input without touching anything', () => {
  for (const bad of [0, -1, 1.5, NaN, Infinity, 2 ** 32, '123', null, undefined, {}]) {
    assert.throws(() => killSync(bad), TypeError, `pid ${String(bad)}`);
  }
  assert.throws(() => killSync(process.pid, 'SIGNOPE'), TypeError);
  assert.throws(() => killSync(process.pid, 'SIGTERM', { timeout: -1 }), TypeError);
  assert.throws(() => listTreeSync(-1), TypeError);
});

test('killSync() escalates to SIGKILL after the timeout', { skip: isWin && 'Windows has no SIGTERM handlers' }, async () => {
  const t = await spawnTree(1, 2, '--ignore-term');
  const res = killSync(t.root, 'SIGTERM', { timeout: 300 });
  assert.deepEqual([...res.escalated].sort(), [...t.pids].sort());
  assert.equal(res.escalated.at(-1), t.root);
  assert.deepEqual(await waitDead(t.pids), []);
});

test('killSync() with escalate: false throws ETIMEDOUT', { skip: isWin && 'Windows has no SIGTERM handlers' }, async () => {
  const t = await spawnTree(0, 0, '--ignore-term');
  assert.throws(
    () => killSync(t.root, 'SIGTERM', { timeout: 200, escalate: false }),
    (err) => {
      assert.ok(err instanceof TreeKillError);
      assert.equal(err.code, 'ETIMEDOUT');
      assert.deepEqual(err.pids, [t.root]);
      return true;
    },
  );
  await kill(t.root, 'SIGKILL', { timeout: 5000 });
});

test('listTreeSync() matches listTree()', async () => {
  const t = await spawnTree(2, 2);
  try {
    const sync = listTreeSync(t.root).map((p) => p.pid);
    const async_ = (await listTree(t.root)).map((p) => p.pid);
    for (const p of t.descendants) assert.ok(sync.includes(p), `missing ${p}`);
    assert.deepEqual([...sync].sort(), [...async_].sort());
    assert.deepEqual(listTreeSync(t.descendants.at(-1)), []);
  } finally {
    await kill(t.root, 'SIGKILL', { timeout: 5000 });
  }
});

test('listProcessesSync() sees this process', async () => {
  assert.ok(listProcessesSync().some((p) => p.pid === process.pid));
  assert.ok((await listProcesses()).length > 0);
});

test('a child named like the helper is still listed and killed', async () => {
  let child;
  let dir;
  if (isWin) {
    child = spawn('powershell.exe', ['-NoProfile', '-Command', 'Start-Sleep 30'], { stdio: 'ignore' });
  } else {
    dir = mkdtempSync(join(tmpdir(), 'reap-tree-'));
    // node under the name ps (a copied sleep is busybox itself on Alpine)
    symlinkSync(process.execPath, join(dir, 'ps'));
    child = spawn(join(dir, 'ps'), ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  }
  track(child.pid);
  try {
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(listProcessesSync().some((p) => p.pid === child.pid), 'child missing from listProcessesSync()');
    const res = killSync(child.pid, { timeout: 5000 });
    assert.ok(res.pids.includes(child.pid), `pids: ${res.pids}`);
    assert.deepEqual(await waitDead([child.pid]), []);
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

test('killSync() in a process.on("exit") handler takes the tree down', async () => {
  const script = fileURLToPath(new URL('./fixtures/exit-handler.mjs', import.meta.url));
  const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] });
  track(child.pid);
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  const code = await new Promise((resolve) => child.on('exit', resolve));
  const lines = out.trim().split('\n');
  const pids = JSON.parse(lines[0]);
  for (const p of pids) track(p);
  const res = JSON.parse(lines[1] ?? '{"error":"no result line"}');
  assert.equal(res.error, undefined, res.stack);
  assert.equal(code, 0);
  assert.equal(pids.length, 3);
  assert.deepEqual([...res.pids].sort(), [...pids].sort());
  assert.deepEqual(await waitDead(pids), []);
});
