import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { kill, listTree, listProcesses } from '../dist/esm/index.js';
import { spawnTree, cleanup, isWin } from './helpers.mjs';

after(cleanup);

test('listTree() returns every descendant, parents first', async () => {
  const t = await spawnTree(2, 2);
  try {
    const list = await listTree(t.root);
    const pids = list.map((p) => p.pid);
    for (const p of t.descendants) assert.ok(pids.includes(p), `missing ${p}`);
    if (!isWin) assert.equal(pids.length, t.descendants.length);
    const index = new Map(pids.map((p, i) => [p, i]));
    for (const p of list) {
      if (p.ppid !== t.root) assert.ok(index.get(p.ppid) < index.get(p.pid), 'parent listed after child');
      assert.equal(typeof p.name, 'string');
      assert.ok(p.name.length > 0);
    }
  } finally {
    await kill(t.root, 'SIGKILL', { timeout: 5000 });
  }
});

test('listTree() is empty for a leaf and for a gone pid', async () => {
  const t = await spawnTree(0, 0);
  assert.deepEqual(await listTree(t.root), []);
  await kill(t.root, { timeout: 5000 });
  assert.deepEqual(await listTree(t.root), []);
});

test('listTree() does not include the helper process it spawns', async () => {
  const list = await listTree(process.pid);
  for (const p of list) assert.notEqual(p.name.toLowerCase().replace(/\.exe$/, ''), 'ps');
  if (!isWin) assert.ok(!list.some((p) => /powershell/i.test(p.name)));
});

test('listTree() rejects bad input', async () => {
  for (const bad of [0, -5, 2.5, '42', '$(id)']) await assert.rejects(listTree(bad), TypeError);
});

test('listProcesses() includes this process with its parent', async () => {
  const all = await listProcesses();
  const self = all.find((p) => p.pid === process.pid);
  assert.ok(self, 'own pid not listed');
  assert.equal(self.ppid, process.ppid);
});
