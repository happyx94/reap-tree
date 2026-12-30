import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { killPort, pidsOnPort } from '../dist/esm/index.js';
import {
  parseLsofFields,
  parseNetstat,
  parseNetstatPorts,
  parseProcNet,
  parsePidLines,
  windowsBusyPorts,
  withBusyPorts,
} from '../dist/esm/ports.js';
import killPortCompat from '../dist/esm/compat/kill-port.js';
import { waitDead, cleanup, remember } from './helpers.mjs';

after(cleanup);

const fixture = fileURLToPath(new URL('./fixtures/listen.cjs', import.meta.url));

function listen(mode = 'tcp', host = '127.0.0.1') {
  const child = spawn(process.execPath, [fixture, mode, host], { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve, reject) => {
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      const info = JSON.parse(buf.slice(0, i));
      // with creation times on Windows, so cleanup() can kill leftovers safely
      remember([child.pid, ...(info.parent ? [info.pid] : [])]).then(() => resolve({ child, ...info }), reject);
    });
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`listener exited early with ${code}`)));
  });
}

async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

test('pidsOnPort() finds the process listening on a TCP port', async () => {
  const l = await listen();
  assert.deepEqual(await pidsOnPort(l.port), [l.pid]);
  await killPort(l.port, { timeout: 5000 });
});

test('pidsOnPort() is empty for a free port', async () => {
  assert.deepEqual(await pidsOnPort(await freePort()), []);
});

test('killPort() kills the listener and resolves with what it signalled', async () => {
  const l = await listen();
  const res = await killPort(l.port, { timeout: 5000 });
  assert.deepEqual(res.owners, [l.pid]);
  assert.ok(res.pids.includes(l.pid));
  assert.deepEqual(await waitDead([l.pid]), []);
  assert.deepEqual(await pidsOnPort(l.port), []);
});

test('killPort() takes the listener tree but not its parent', async () => {
  const l = await listen('tree');
  assert.notEqual(l.pid, l.parent);
  const res = await killPort(l.port, 'SIGKILL', { timeout: 5000 });
  assert.deepEqual(res.owners, [l.pid]);
  assert.deepEqual(await waitDead([l.pid]), []);
  assert.deepEqual(await waitDead([l.parent], 200), [l.parent]);
  await killPort(l.port);
  l.child.kill('SIGKILL');
  assert.deepEqual(await waitDead([l.parent]), []);
});

test('killPort() on a free port resolves empty', async () => {
  assert.deepEqual(await killPort(await freePort()), { owners: [], pids: [], escalated: [] });
});

test('killPort() skips the calling process', async () => {
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  try {
    const { port } = s.address();
    assert.deepEqual(await pidsOnPort(port), [process.pid]);
    assert.deepEqual(await killPort(port), { owners: [], pids: [], escalated: [] });
  } finally {
    await new Promise((r) => s.close(r));
  }
});

test('pidsOnPort() and killPort() handle UDP', async () => {
  const l = await listen('udp');
  assert.deepEqual(await pidsOnPort(l.port, { protocol: 'udp' }), [l.pid]);
  assert.deepEqual(await pidsOnPort(l.port), []);
  const res = await killPort(l.port, { protocol: 'udp', timeout: 5000 });
  assert.deepEqual(res.owners, [l.pid]);
  assert.deepEqual(await waitDead([l.pid]), []);
});

test('bad input rejects before anything runs', async () => {
  for (const bad of [0, -1, 65536, 1.5, NaN, '3000', null, undefined]) {
    await assert.rejects(pidsOnPort(bad), TypeError, `port ${String(bad)}`);
    await assert.rejects(killPort(bad), TypeError, `port ${String(bad)}`);
  }
  await assert.rejects(pidsOnPort(3000, { protocol: 'sctp' }), TypeError);
  await assert.rejects(killPort(3000, 'SIGNOPE'), TypeError);
  await assert.rejects(killPort(3000, { timeout: -1 }), TypeError);
});

test('compat kill-port: same errors and defaults as kill-port', async () => {
  await assert.rejects(killPortCompat('abc'), { message: 'Invalid port number provided' });
  await assert.rejects(killPortCompat(70000), { message: 'Invalid port number provided' });
  await assert.rejects(killPortCompat(3000, 'sctp'), { message: 'Invalid protocol provided' });
  await assert.rejects(killPortCompat(String(await freePort())), { message: 'No process running on port' });
  const l = await listen();
  const res = await killPortCompat(` ${l.port} `, 'TCP');
  assert.equal(res.code, 0);
  assert.ok(res.pids.includes(l.pid));
  assert.deepEqual(await waitDead([l.pid]), []);
});

test('parseProcNet() matches the local port and LISTEN state only', () => {
  const text = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 111 1 0 100 0 0 10 0',
    '   1: 0100007F:0BB8 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 222 1 0 20 4 30 10 -1',
    '   2: 0100007F:D431 0100007F:0BB8 01 00000000:00000000 00:00000000 00000000  1000        0 333 1 0 20 4 30 10 -1',
    '   3: 00000000:0BB9 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 444 1 0 100 0 0 10 0',
    '   4: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 0 1 0 100 0 0 10 0',
  ].join('\n');
  assert.deepEqual(parseProcNet(text, 3000, 'tcp'), ['111']);
  assert.deepEqual(parseProcNet(text, 3001, 'tcp'), ['444']);
  assert.deepEqual(parseProcNet(text, 3000, 'udp'), ['111', '222']);
  const v6 =
    '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n' +
    '   0: 00000000000000000000000000000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 555 1 0 100 0 0 10 0';
  assert.deepEqual(parseProcNet(v6, 8080, 'tcp'), ['555']);
});

test('parseNetstat() reads listening rows in any language', () => {
  const out = [
    '',
    'Active Connections',
    '',
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       4242',
    '  TCP    127.0.0.1:3000         127.0.0.1:51000        ESTABLISHED     4242',
    '  TCP    127.0.0.1:51000        127.0.0.1:3000         ESTABLISHED     5151',
    '  TCP    0.0.0.0:30000          0.0.0.0:0              ABHÖREN         6161',
    '  TCP    [::]:3000              [::]:0                 ABHÖREN         4243',
    '  TCP    0.0.0.0:3000           0.0.0.0:0              EN ESCUCHA      4244',
    '  UDP    0.0.0.0:3000           *:*                                    7171',
  ].join('\r\n');
  assert.deepEqual(parseNetstat(out, 3000, 'tcp'), [4242, 4243, 4244]);
  assert.deepEqual(parseNetstat(out, 3000, 'udp'), [7171]);
  assert.deepEqual(parseNetstat(out, 30000, 'tcp'), [6161]);
});

test('parseLsofFields() keeps only sockets whose local port matches', () => {
  const out = ['p101', 'f3', 'n*:5353', 'p202', 'f4', 'n10.0.0.2:60000->10.0.0.1:5353', 'p303', 'n[::1]:5353', ''].join('\n');
  assert.deepEqual(parseLsofFields(out, 5353), [101, 303]);
  assert.deepEqual(parseLsofFields('p7\nn127.0.0.1:30000\n', 3000), []);
});

test('parsePidLines() keeps positive pids once', () => {
  assert.deepEqual(parsePidLines('12\r\n0\n12\n  7 \nfoo\n'), [7, 12]);
});

test('parseNetstatPorts() lists every listening or bound local port', () => {
  const out = [
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       4242',
    '  TCP    127.0.0.1:51000        127.0.0.1:3000         ESTABLISHED     5151',
    '  TCP    [::]:3001              [::]:0                 ABHÖREN         4243',
    '  TCP    0.0.0.0:3002           0.0.0.0:0              EN ESCUCHA      4244',
    '  UDP    0.0.0.0:5353           *:*                                    7171',
  ].join('\r\n');
  assert.deepEqual([...parseNetstatPorts(out, 'tcp')].sort(), [3000, 3001, 3002]);
  assert.deepEqual([...parseNetstatPorts(out, 'udp')], [5353]);
});

test('the busy ports hint skips lookups only for ports it lists as free', async () => {
  const l = await listen();
  assert.deepEqual(await withBusyPorts({ protocol: 'tcp', busy: new Set() }, () => pidsOnPort(l.port)), []);
  // another protocol is not affected
  assert.deepEqual(await withBusyPorts({ protocol: 'udp', busy: new Set() }, () => pidsOnPort(l.port)), [l.pid]);
  // a busy port is still looked up fresh
  assert.deepEqual(await withBusyPorts({ protocol: 'tcp', busy: new Set([l.port]) }, () => pidsOnPort(l.port)), [
    l.pid,
  ]);
  // calls outside the scope, even at the same time, never see the hint
  const [inside, outside] = await Promise.all([
    withBusyPorts({ protocol: 'tcp', busy: new Set() }, () => pidsOnPort(l.port)),
    pidsOnPort(l.port),
  ]);
  assert.deepEqual(inside, []);
  assert.deepEqual(outside, [l.pid]);
  await killPort(l.port, { timeout: 5000 });
});

test('windowsBusyPorts() lists listening ports in one call (Windows only)', async () => {
  if (process.platform !== 'win32') {
    await assert.rejects(windowsBusyPorts('tcp'), { code: 'ENOTSUP' });
    return;
  }
  const l = await listen();
  const u = await listen('udp');
  const free = await freePort();
  const tcp = await windowsBusyPorts('tcp');
  assert.ok(tcp.has(l.port));
  assert.ok(!tcp.has(free));
  assert.ok((await windowsBusyPorts('udp')).has(u.port));
  await killPort(l.port, { timeout: 5000 });
  await killPort(u.port, { timeout: 5000, protocol: 'udp' });
});
