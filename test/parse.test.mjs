import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProcStat, parsePs, parseWindowsList, descendants } from '../dist/esm/processes.js';

test('parseProcStat handles spaces and parens in comm', () => {
  const p = parseProcStat('1234 (my (odd) name) S 99 1234 1234 0 -1 4194560 100 0 0 0');
  assert.deepEqual(p, { pid: 1234, ppid: 99, name: 'my (odd) name', state: 'S' });
  assert.equal(parseProcStat('garbage'), undefined);
});

test('parsePs reads procps output', () => {
  const out = '    PID    PPID STAT COMMAND\n      1       0 Ss   systemd\n    812       1 Ssl  node server\n';
  assert.deepEqual(parsePs(out), [
    { pid: 1, ppid: 0, state: 'Ss', name: 'systemd' },
    { pid: 812, ppid: 1, state: 'Ssl', name: 'node server' },
  ]);
});

test('parsePs reads busybox output', () => {
  const out = 'PID   PPID  STAT  COMMAND\n    1     0 S     sh\n   17     1 R     ps -o pid,ppid,stat,comm\n';
  const rows = parsePs(out);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1], { pid: 17, ppid: 1, state: 'R', name: 'ps -o pid,ppid,stat,comm' });
});

test('parsePs reads BSD/macOS output', () => {
  const out = '  PID  PPID STAT COMM\n    1     0 Ss   /sbin/launchd\n  501     1 S    /Applications/My App.app/Contents/MacOS/My App\n';
  assert.equal(parsePs(out)[1].name, '/Applications/My App.app/Contents/MacOS/My App');
});

test('parsePs without a stat column', () => {
  const out = 'PID   PPID  COMMAND\n    1     0 init\n';
  assert.deepEqual(parsePs(out), [{ pid: 1, ppid: 0, state: '', name: 'init' }]);
});

test('parseWindowsList', () => {
  const out = '0 0 0 System Idle Process\r\n4 0 133000000000000000 System\r\n5100 4 133000000000000100 node.exe\r\n\r\n';
  const rows = parseWindowsList(out);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], { pid: 0, ppid: 0, started: 0, name: 'System Idle Process', state: '' });
  assert.equal(rows[2].name, 'node.exe');
});

test('descendants ignores cycles and stale Windows parent ids', () => {
  const list = [
    { pid: 10, ppid: 1, name: 'a', state: '', started: 100 },
    { pid: 11, ppid: 10, name: 'b', state: '', started: 200 },
    // pid 10 was reused: this orphan is older than the current pid 10
    { pid: 12, ppid: 10, name: 'old', state: '', started: 50 },
    // cycle
    { pid: 20, ppid: 21, name: 'x', state: '' },
    { pid: 21, ppid: 20, name: 'y', state: '' },
  ];
  assert.deepEqual(descendants(list, 10).map((p) => p.pid), [11]);
  assert.deepEqual(descendants(list, 20).map((p) => p.pid), [21]);
});

test('ps fallback lists this process', { skip: process.platform === 'win32' && 'Unix only' }, async () => {
  const { fromPs } = await import('../dist/esm/processes.js');
  const snap = await fromPs();
  const self = snap.list.find((p) => p.pid === process.pid);
  assert.ok(self, 'own pid not listed by ps');
  assert.equal(self.ppid, process.ppid);
  assert.ok(snap.list.some((p) => p.pid === snap.helperPid), 'ps helper pid not reported');
});
