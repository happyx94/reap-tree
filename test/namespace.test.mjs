import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { listProcesses, listProcessesSync, listTreeSync, killSync, pidsOnPort, isAlive } from '../dist/esm/index.js';
import { _setProcSelfReaders, assertOwnProc } from '../dist/esm/processes.js';

const isLinux = process.platform === 'linux';
const fixture = fileURLToPath(new URL('./fixtures/ns-check.mjs', import.meta.url));
const own = String(process.pid);
const status = (nspid) => `Name:\tnode\nPid:\t${own}\nNSpid:\t${nspid}\n`;
const foreign = (err) => err.code === 'ENOTSUP' && /another pid namespace/.test(err.message);
const enoent = () => {
  throw Object.assign(new Error('gone'), { code: 'ENOENT' });
};

after(() => _setProcSelfReaders());

test('assertOwnProc() passes for our own /proc', { skip: !isLinux }, () => {
  _setProcSelfReaders({ link: () => own, status: () => status(own) });
  assert.doesNotThrow(assertOwnProc);
  _setProcSelfReaders({ link: () => own, status: () => 'Name:\tnode\n' }); // kernel before 4.1
  assert.doesNotThrow(assertOwnProc);
  _setProcSelfReaders();
  assert.doesNotThrow(assertOwnProc);
});

test('assertOwnProc() catches a parent namespace /proc', { skip: !isLinux }, () => {
  _setProcSelfReaders({ link: () => String(process.pid + 100000) });
  assert.throws(assertOwnProc, (err) => foreign(err) && /not \d+/.test(err.message));
  // the same number in both namespaces: only NSpid tells them apart
  _setProcSelfReaders({ link: () => own, status: () => status(`${own}\t${own}`) });
  assert.throws(assertOwnProc, (err) => foreign(err) && /NSpid/.test(err.message));
  _setProcSelfReaders({ link: () => own, status: () => status('1234') });
  assert.throws(assertOwnProc, foreign);
});

test('assertOwnProc() treats a missing /proc/self by what else is there', { skip: !isLinux }, () => {
  _setProcSelfReaders({ link: enoent, entries: () => ['1', '17', 'self', 'stat'] });
  assert.throws(assertOwnProc, (err) => foreign(err) && /does not list this process/.test(err.message));
  // no /proc mounted: leave it to the usual fallback
  _setProcSelfReaders({ link: enoent, entries: () => [] });
  assert.doesNotThrow(assertOwnProc);
  _setProcSelfReaders({ link: enoent, entries: enoent });
  assert.doesNotThrow(assertOwnProc);
  // other errors can't be told apart either
  _setProcSelfReaders({ link: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } });
  assert.doesNotThrow(assertOwnProc);
});

test('with a foreign /proc every call refuses before signalling', { skip: !isLinux }, async () => {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  await new Promise((r) => child.once('spawn', r));
  _setProcSelfReaders({ link: () => String(process.pid + 100000) });
  try {
    await assert.rejects(listProcesses(), foreign);
    assert.throws(() => listProcessesSync(), foreign);
    assert.throws(() => listTreeSync(child.pid), foreign);
    assert.throws(() => killSync(child.pid), foreign);
    // lsof reads the same /proc, so there must be no fallback to it
    await assert.rejects(pidsOnPort(1), foreign);
    // isAlive() never throws, and ignores the foreign /proc
    assert.equal(isAlive(child.pid), true);
  } finally {
    _setProcSelfReaders();
    child.kill('SIGKILL');
  }
  assert.equal(child.signalCode ?? (await new Promise((r) => child.once('exit', (_c, s) => r(s)))), 'SIGKILL');
});

// Real namespaces, when this machine lets us make them.
function runner(mountProc) {
  const extra = mountProc ? ['--mount', '--mount-proc'] : [];
  for (const prefix of [['unshare', '--user', '--map-root-user'], ['sudo', '-n', 'unshare']]) {
    const r = spawnSync(prefix[0], [...prefix.slice(1), '--pid', '--fork', ...extra, process.execPath, '-e', '0'], {
      stdio: 'ignore',
      timeout: 10000,
    });
    if (r.status !== 0) continue;
    // util-linux: take the namespace down if unshare itself gets killed
    const help = spawnSync(prefix[0], [...prefix.slice(1), '--help'], { encoding: 'utf8', timeout: 10000 });
    return String(help.stdout).includes('--kill-child') ? [...prefix, '--kill-child'] : prefix;
  }
  return undefined;
}
const plain = isLinux ? runner(false) : undefined;
const withProc = isLinux ? runner(true) : undefined;

function inNamespace(prefix, mountProc) {
  const args = [...prefix.slice(1), '--pid', '--fork'];
  if (mountProc) args.push('--mount', '--mount-proc');
  const r = spawnSync(prefix[0], [...args, process.execPath, fixture], { encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, `fixture failed: ${r.stderr}`);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

test('real pid namespace without its own /proc: kill() refuses', { skip: !plain && 'cannot create pid namespaces here' }, () => {
  const out = inNamespace(plain, false);
  assert.equal(out.code, 'ENOTSUP');
  assert.equal(out.grandchildrenSignalable, true, 'nothing should have been signalled');
});

test('real pid namespace with its own /proc: whole tree killed', { skip: !withProc && 'cannot mount /proc in a new pid namespace here' }, () => {
  const out = inNamespace(withProc, true);
  assert.equal(out.code, null);
  assert.equal(out.killed, 3);
  assert.equal(out.grandchildrenRunning, false);
});
