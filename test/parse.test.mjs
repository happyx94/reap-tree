import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProcStat, parsePs, parseWindowsList, descendants, groupMembers } from '../dist/esm/processes.js';

test('parseProcStat handles spaces and parens in comm', () => {
  const p = parseProcStat('1234 (my (odd) name) S 99 1234 1234 0 -1 4194560 100 0 0 0');
  assert.deepEqual(p, { pid: 1234, ppid: 99, name: 'my (odd) name', state: 'S', pgid: 1234 });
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

test('parsePs reads a pgid column', () => {
  const out = '  PID  PPID  PGID STAT COMMAND\n    1     0     1 Ss   init\n  700     1   650 S    sleep\n';
  assert.deepEqual(parsePs(out), [
    { pid: 1, ppid: 0, pgid: 1, state: 'Ss', name: 'init' },
    { pid: 700, ppid: 1, pgid: 650, state: 'S', name: 'sleep' },
  ]);
});

test('parsePs reads a BSD/macOS pgid column and drops pgid 0', () => {
  const out = '  PID  PPID  PGID STAT COMM\n    0     0     0 Ss   kernel_task\n  501     1   501 S    /bin/zsh\n';
  assert.deepEqual(parsePs(out), [
    { pid: 0, ppid: 0, state: 'Ss', name: 'kernel_task' },
    { pid: 501, ppid: 1, pgid: 501, state: 'S', name: '/bin/zsh' },
  ]);
});

test('groupMembers finds orphans in the group, parents first', () => {
  const list = [
    { pid: 1, ppid: 0, pgid: 1, name: 'init', state: 'S' },
    // 660 is a child of 655, listed first on purpose
    { pid: 660, ppid: 655, pgid: 650, name: 'grandchild', state: 'S' },
    { pid: 650, ppid: 1, pgid: 650, name: 'leader', state: 'S' },
    // orphaned: parent exited, reparented to init, still in group 650
    { pid: 655, ppid: 1, pgid: 650, name: 'orphan', state: 'S' },
    // left the group (setsid) but still a child of an orphan
    { pid: 670, ppid: 655, pgid: 670, name: 'daemon', state: 'S' },
    { pid: 900, ppid: 1, pgid: 900, name: 'other', state: 'S' },
  ];
  const pids = groupMembers(list, 650).map((p) => p.pid);
  assert.deepEqual([...pids].sort((a, b) => a - b), [650, 655, 660, 670]);
  assert.ok(pids.indexOf(655) < pids.indexOf(660));
  assert.ok(pids.indexOf(655) < pids.indexOf(670));
  assert.deepEqual(groupMembers(list, 12345), []);
});

test('parsePs without a stat column', () => {
  const out = 'PID   PPID  COMMAND\n    1     0 init\n';
  assert.deepEqual(parsePs(out), [{ pid: 1, ppid: 0, state: '', name: 'init' }]);
});

test('parseWindowsList', () => {
  const out = '0 0 0 System Idle Process\r\n4 0 1798280000000000 System\r\n5100 4 1798280000123456 node.exe\r\n\r\n';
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

test('descendants from a pid that exited and was reused', () => {
  // pid 30 first seen with started=100. It exited, leaving orphan 31, and the
  // pid was then reused by an unrelated process (started=500) with child 32.
  const list = [
    { pid: 30, ppid: 4, name: 'new', state: '', started: 500 },
    { pid: 31, ppid: 30, name: 'orphan', state: '', started: 150 },
    { pid: 32, ppid: 30, name: 'unrelated', state: '', started: 600 },
    { pid: 33, ppid: 31, name: 'grandchild', state: '', started: 160 },
    { pid: 34, ppid: 30, name: 'too old', state: '', started: 50 },
  ];
  assert.deepEqual(descendants(list, 30, 100).map((p) => p.pid), [31, 33]);
  // without the original start time the reused pid's own children win
  assert.deepEqual(descendants(list, 30).map((p) => p.pid), [32]);
  // root gone from the list entirely: orphans created after it started still count
  const gone = list.filter((p) => p.pid !== 30 && p.pid !== 32);
  assert.deepEqual(descendants(gone, 30, 100).map((p) => p.pid), [31, 33]);
  // same process still running: its children are returned as usual
  const same = [{ pid: 30, ppid: 4, name: 'a', state: '', started: 100 }, { pid: 35, ppid: 30, name: 'b', state: '', started: 120 }];
  assert.deepEqual(descendants(same, 30, 100).map((p) => p.pid), [35]);
  // edges: same tick as the original root is kept, same tick as the new owner is dropped
  const edge = [
    { pid: 30, ppid: 4, name: 'new', state: '', started: 500 },
    { pid: 36, ppid: 30, name: 'a', state: '', started: 100 },
    { pid: 37, ppid: 30, name: 'b', state: '', started: 500 },
    { pid: 38, ppid: 30, name: 'no time', state: '', started: 0 },
  ];
  assert.deepEqual(descendants(edge, 30, 100).map((p) => p.pid), [36]);
  // no time is still accepted when the pid was not reused
  assert.deepEqual(descendants([same[0], { ...edge[3] }], 30, 100).map((p) => p.pid), [38]);
  // rootStarted 0 falls back to the plain rule
  assert.deepEqual(descendants(edge, 30, 0).map((p) => p.pid), [37, 38]);
});

test('ps fallback lists this process', { skip: process.platform === 'win32' && 'Unix only' }, async () => {
  const { fromPs } = await import('../dist/esm/processes.js');
  const snap = await fromPs();
  const self = snap.list.find((p) => p.pid === process.pid);
  assert.ok(self, 'own pid not listed by ps');
  assert.equal(self.ppid, process.ppid);
  assert.ok(snap.list.some((p) => p.pid === snap.helperPid), 'ps helper pid not reported');
});

test('a hung ps times out once instead of hanging', { skip: process.platform === 'win32' && 'Unix only', timeout: 20000 }, async () => {
  const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fromPs, HelperTimeoutError } = await import('../dist/esm/processes.js');
  const dir = mkdtempSync(join(tmpdir(), 'reap-tree-ps-'));
  const count = join(dir, 'count');
  writeFileSync(join(dir, 'ps'), `#!/bin/sh\necho x >> '${count}'\nexec sleep 30\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}:${oldPath}`;
  try {
    await assert.rejects(fromPs(1000), (err) => {
      assert.ok(err instanceof HelperTimeoutError);
      assert.equal(err.code, 'ETIMEDOUT');
      return true;
    });
    // one attempt, not one per column set
    assert.equal(readFileSync(count, 'utf8'), 'x\n');
  } finally {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});
