import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { main, parseArgs, expandPorts } from '../dist/esm/cli.js';
import { pidsOnPort } from '../dist/esm/index.js';
import { spawnTree, waitDead, cleanup, remember } from './helpers.mjs';

after(cleanup);

const bin = fileURLToPath(new URL('../dist/esm/bin.js', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/listen.cjs', import.meta.url));
// above Linux's default pid_max, so a parsing slip can't hit a real process
const NOPID = '4194304';
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

function capture() {
  const out = [];
  const err = [];
  return { io: { out: (l) => out.push(l), err: (l) => err.push(l) }, out, err };
}

function listen(mode = 'tcp') {
  const child = spawn(process.execPath, [fixture, mode, '127.0.0.1'], { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve, reject) => {
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      const info = JSON.parse(buf.slice(0, i));
      remember([child.pid]).then(() => resolve({ child, ...info }), reject);
    });
    child.on('error', reject);
  });
}

test('expandPorts() reads lists and ranges without repeats', () => {
  assert.deepEqual(expandPorts(['3000', '3001,3002', '3002-3004']), [3000, 3001, 3002, 3003, 3004]);
  assert.deepEqual(expandPorts([' 80 , ,443']), [80, 443]);
  for (const bad of ['0', '65536', 'abc', '3005-3000', '1-2000', '3000.5', '-1']) {
    assert.throws(() => expandPorts([bad]), { name: 'Error' }, bad);
  }
});

test('parseArgs() reads commands and options', () => {
  const a = parseArgs(['port', '3000', '--udp', '-s', 'kill', '--timeout=0', '-q']);
  assert.equal(a.command, 'port');
  assert.deepEqual(a.targets, [3000]);
  assert.equal(a.protocol, 'udp');
  assert.equal(a.signal, 'SIGKILL');
  assert.equal(a.timeout, 0);
  assert.equal(a.quiet, true);
  assert.equal(parseArgs(['pid', '12', '--signal', '9']).signal, 'SIGKILL');
  assert.equal(parseArgs(['pid', '12', '-s', 'hup']).timeoutSet, false);
  const k = parseArgs(['--port', '3000,3001', '--method', 'UDP']);
  assert.equal(k.command, 'port');
  assert.deepEqual(k.targets, [3000, 3001]);
  assert.equal(k.protocol, 'udp');
  assert.deepEqual(parseArgs(['--', 'port', '80']).targets, [80]);
  assert.equal(parseArgs(['pid', '12', '12', '13']).targets.length, 2);
  assert.equal(parseArgs(['--help']).command, 'help');
  assert.equal(parseArgs(['port', '1', '-v']).command, 'version');
});

test('bad arguments exit 2 without killing anything', async () => {
  for (const argv of [
    [],
    ['nope'],
    ['port'],
    ['port', 'abc'],
    ['3000'],
    ['port', '3000', '--group'],
    ['port', '3000', '--udp=1'],
    ['port', '3000', '--method', 'sctp'],
    ['pid', NOPID, '--udp'],
    ['pid', NOPID, '--port', '80'],
    ['pid', '-5'],
    ['pid', '2147483648'],
    ['pid', NOPID, '--signal', 'SIGNOPE'],
    ['pid', NOPID, '--signal', '0'],
    ['pid', NOPID, '--timeout'],
    ['list', NOPID, NOPID],
    ['list', NOPID, '-s', 'KILL'],
    ['port', '3000', '--bogus'],
  ]) {
    const c = capture();
    assert.equal(await main(argv, c.io), 2, argv.join(' '));
    assert.equal(c.out.length, 0);
    assert.match(c.err[0], /^reap-tree: /);
  }
});

test('--help and --version', async () => {
  const c = capture();
  assert.equal(await main(['--help'], c.io), 0);
  assert.match(c.out[0], /reap-tree port <port\.\.\.>/);
  const v = capture();
  assert.equal(await main(['--version'], v.io), 0);
  assert.deepEqual(v.out, [pkg.version]);
});

test('port: kills the listener', async () => {
  const l = await listen();
  const c = capture();
  assert.equal(await main(['port', String(l.port)], c.io), 0);
  assert.match(c.out[0], new RegExp(`^port ${l.port}: killed .*${l.pid}`));
  assert.deepEqual(await waitDead([l.pid]), []);
});

async function freePorts(n) {
  const servers = [];
  for (let i = 0; i < n; i++) {
    const s = createServer();
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    servers.push(s);
  }
  const ports = servers.map((s) => s.address().port);
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  return ports;
}

test('port with several ports kills the busy one and reports the free ones', async () => {
  // more than 3 ports, so on Windows this goes through the one-call busy port list
  const l = await listen();
  const free = await freePorts(3);
  const c = capture();
  assert.equal(await main(['port', [l.port, ...free].join(',')], c.io), 0);
  assert.equal(c.out.length, 4, c.out.join('\n'));
  assert.ok(c.out.some((x) => new RegExp(`^port ${l.port}: killed .*${l.pid}`).test(x)), c.out.join('\n'));
  for (const p of free) assert.ok(c.out.includes(`port ${p}: free`), c.out.join('\n'));
  assert.deepEqual(await waitDead([l.pid]), []);
});

test('--group warns on Windows only, and not with -q', async () => {
  for (const [platform, extra, want] of [
    ['win32', [], true],
    ['win32', ['-q'], false],
    ['linux', [], false],
  ]) {
    const c = capture();
    // only the warning matters here
    await main(['list', NOPID, '--group', ...extra], c.io, platform);
    const warned = c.err.some((l) => /--group has no effect on Windows/.test(l));
    assert.equal(warned, want, `${platform} ${extra}: ${c.err.join('\n')}`);
  }
});

test('pid refuses reap-tree itself and its parents', async () => {
  for (const pid of [process.pid, process.ppid]) {
    const c = capture();
    assert.equal(await main(['pid', String(pid)], c.io), 2);
    assert.match(c.err[0], /itself or one of its parents/);
  }
});

test('port --udp --json', async () => {
  const l = await listen('udp');
  const c = capture();
  assert.equal(await main(['port', String(l.port), '--udp', '--json'], c.io), 0);
  const r = JSON.parse(c.out[0]);
  assert.equal(r.port, l.port);
  assert.equal(r.ok, true);
  assert.deepEqual(r.owners, [l.pid]);
  assert.deepEqual(await waitDead([l.pid]), []);
  assert.deepEqual(await pidsOnPort(l.port, { protocol: 'udp' }), []);
});

test('pid: kills the whole tree; list prints it first', async () => {
  const t = await spawnTree(2, 2);
  const l = capture();
  assert.equal(await main(['list', String(t.root)], l.io), 0);
  const listed = l.out.map((line) => Number(line.split('\t')[0]));
  assert.deepEqual([...listed].sort((a, b) => a - b), [...t.descendants].sort((a, b) => a - b));
  const c = capture();
  assert.equal(await main(['pid', String(t.root), '-q'], c.io), 0);
  assert.deepEqual(c.out, []);
  assert.deepEqual(await waitDead(t.pids), []);
  const gone = capture();
  assert.equal(await main(['pid', String(t.root)], gone.io), 0);
  assert.deepEqual(gone.out, [`pid ${t.root}: not running`]);
});

test('the installed bin runs and sets the exit code', () => {
  const ok = spawnSync(process.execPath, [bin, '--version'], { encoding: 'utf8' });
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout.trim(), pkg.version);
  const bad = spawnSync(process.execPath, [bin, 'port', 'x'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /invalid port: x/);
});
