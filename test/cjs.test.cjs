'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('CommonJS entry points load', () => {
  const main = require('reap-tree');
  assert.equal(typeof main.kill, 'function');
  assert.equal(typeof main.listTree, 'function');
  assert.equal(typeof main.killSync, 'function');
  assert.equal(typeof main.listTreeSync, 'function');
  assert.equal(main.default, main.kill);

  const treeKill = require('reap-tree/compat/tree-kill');
  assert.equal(typeof treeKill, 'function');
  assert.equal(treeKill.default, treeKill);

  const psTree = require('reap-tree/compat/ps-tree');
  assert.equal(typeof psTree, 'function');

  assert.equal(typeof main.killPort, 'function');
  assert.equal(typeof main.pidsOnPort, 'function');
  const killPort = require('reap-tree/compat/kill-port');
  assert.equal(typeof killPort, 'function');
  assert.equal(killPort.default, killPort);
});

test('ESM entry points load', async () => {
  const main = await import('reap-tree');
  assert.equal(typeof main.kill, 'function');
  assert.equal(typeof (await import('reap-tree/compat/tree-kill')).default, 'function');
  assert.equal(typeof (await import('reap-tree/compat/ps-tree')).default, 'function');
  assert.equal(typeof (await import('reap-tree/compat/kill-port')).default, 'function');
});
