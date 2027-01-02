import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { HelperTimeoutError } from '../dist/esm/index.js';
import { _setTaskkill, taskkill, taskkillSync } from '../dist/esm/processes.js';

// taskkill only exists on Windows, so these run node in its place. They check
// how the exit code and the time limit are handled, on every platform.
const fake = (code, timeoutMs) => ({ file: process.execPath, args: () => ['-e', code], timeoutMs });

after(() => _setTaskkill());

test('taskkill: exit 0 is true, exit 128 (not found) is false', async () => {
  _setTaskkill(fake('process.exit(0)'));
  assert.equal(await taskkill(1234), true);
  assert.equal(taskkillSync(1234), true);
  _setTaskkill(fake('process.exit(128)'));
  assert.equal(await taskkill(1234), false);
  assert.equal(taskkillSync(1234), false);
});

test('taskkill: other exit codes still throw', async () => {
  _setTaskkill(fake('process.exit(1)'));
  await assert.rejects(taskkill(1234), (err) => err.code === 1);
  assert.throws(() => taskkillSync(1234), (err) => err.status === 1);
});

test('taskkill: a hung taskkill rejects with HelperTimeoutError', { timeout: 30000 }, async () => {
  _setTaskkill(fake('setInterval(() => {}, 1000)', 500));
  const t0 = Date.now();
  await assert.rejects(taskkill(1234), HelperTimeoutError);
  assert.ok(Date.now() - t0 < 10000);
  const t1 = Date.now();
  assert.throws(() => taskkillSync(1234), HelperTimeoutError);
  assert.ok(Date.now() - t1 < 10000);
});
