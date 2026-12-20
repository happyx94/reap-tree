import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import treeKill from '../dist/esm/compat/tree-kill.js';
import psTree from '../dist/esm/compat/ps-tree.js';
import { spawnTree, waitDead, cleanup } from './helpers.mjs';

after(cleanup);

const treeKillP = (...args) => new Promise((resolve) => treeKill(...args, (err) => resolve(err)));

test('tree-kill compat: callback, default signal', async () => {
  const t = await spawnTree(1, 2);
  const err = await treeKillP(t.root);
  assert.equal(err, undefined);
  assert.deepEqual(await waitDead(t.pids), []);
});

test('tree-kill compat: string pid and explicit signal', async () => {
  const t = await spawnTree(1, 1);
  const err = await treeKillP(String(t.root), 'SIGKILL');
  assert.equal(err, undefined);
  assert.deepEqual(await waitDead(t.pids), []);
});

test('tree-kill compat: works without a callback', async () => {
  const t = await spawnTree(0, 0);
  treeKill(t.root);
  assert.deepEqual(await waitDead(t.pids), []);
});

test('tree-kill compat: bad pid errors like tree-kill', async () => {
  const err = await treeKillP('not a pid');
  assert.equal(err.message, 'pid must be a number');
  assert.equal((await treeKillP('123; touch /tmp/x')).message, 'pid must be a number');
  assert.throws(() => treeKill('abc'), /pid must be a number/);
});

test('tree-kill compat: a gone pid is not an error', async () => {
  const t = await spawnTree(0, 0);
  await treeKillP(t.root, 'SIGKILL');
  await waitDead(t.pids);
  assert.equal(await treeKillP(t.root), undefined);
});

test('ps-tree compat: same row shape, string values', async () => {
  const t = await spawnTree(2, 1);
  try {
    const rows = await new Promise((resolve, reject) =>
      psTree(t.root, (err, children) => (err ? reject(err) : resolve(children))),
    );
    const pids = rows.map((r) => r.PID);
    for (const p of t.descendants) assert.ok(pids.includes(String(p)));
    for (const r of rows) {
      for (const k of ['PPID', 'PID', 'STAT', 'COMMAND']) assert.equal(typeof r[k], 'string', k);
    }
    const mid = rows.find((r) => r.PID === String(t.pids[1]));
    assert.equal(mid.PPID, String(t.root));
    assert.deepEqual((await psTree(String(t.root))).map((r) => r.PID), pids);
  } finally {
    await treeKillP(t.root, 'SIGKILL');
  }
});
