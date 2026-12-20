import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { kill, listTree, TreeKillError } from '../dist/esm/index.js';
import { spawnTree, waitDead, cleanup, isWin } from './helpers.mjs';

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
