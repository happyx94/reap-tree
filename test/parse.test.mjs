import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProcStat, parsePs, parseLstart, parseWindowsList, descendants, groupMembers, sameStart } from '../dist/esm/processes.js';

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

test('parseProcStat reads the start time (field 22)', () => {
  const line = '4321 (node x) S 1 4321 4321 0 -1 4194304 10 0 0 0 5 1 0 0 20 0 11 0 987654 1000000 500';
  const p = parseProcStat(line);
  assert.equal(p.started, 987654);
  assert.equal(p.pgid, 4321);
  // short lines (old fixtures) have no start time
  assert.equal(parseProcStat('1 (init) S 0 1 1').started, undefined);
});

test('parseLstart reads C locale lstart as UTC', () => {
  assert.equal(parseLstart(['Sun', 'Dec', '27', '03:42:30', '2026']), Date.UTC(2026, 11, 27, 3, 42, 30));
  assert.equal(parseLstart(['Mon', 'Jun', '7', '9:05:01', '2027']), Date.UTC(2027, 5, 7, 9, 5, 1));
  assert.equal(parseLstart(['Thu', 'Jan', '1', '00:00:00', '1970']), 0);
  assert.equal(parseLstart(['Sun', 'Dez', '27', '03:42:30', '2026']), undefined);
  assert.equal(parseLstart(['Sun', 'Dec', '27', '03:42', '2026']), undefined);
  assert.equal(parseLstart(['Dec', '27', '03:42:30', '2026']), undefined);
});

test('parsePs reads an lstart column before the command', () => {
  const out =
    '    PID    PPID    PGID STAT                  STARTED COMMAND\n' +
    '      1       0       1 Ss   Sun Dec 27 10:16:03 2026 systemd\n' +
    '    812       1     812 Ssl  Mon Dec  7 01:02:03 2026 node server\n';
  assert.deepEqual(parsePs(out), [
    { pid: 1, ppid: 0, pgid: 1, state: 'Ss', name: 'systemd', started: Date.UTC(2026, 11, 27, 10, 16, 3), wallClock: true },
    { pid: 812, ppid: 1, pgid: 812, state: 'Ssl', name: 'node server', started: Date.UTC(2026, 11, 7, 1, 2, 3), wallClock: true },
  ]);
});

test('parsePs lstart: epoch and unreadable values mean unknown', () => {
  const mac =
    '  PID  PPID  PGID STAT STARTED                  COMM\n' +
    '    0     0     0 Ss   Thu Jan  1 00:00:00 1970 kernel_task\n' +
    '  501     1   501 S    Sat Dec 26 23:59:59 2026 /Applications/My App.app/Contents/MacOS/My App\n';
  const rows = parsePs(mac);
  assert.equal(rows[0].started, undefined);
  assert.equal(rows[1].started, Date.UTC(2026, 11, 26, 23, 59, 59));
  assert.equal(rows[1].name, '/Applications/My App.app/Contents/MacOS/My App');
  const junk = parsePs('  PID  PPID STAT STARTED COMM\n    7     1 Ss   Sun Dez 27 10:16:03 2026 launchd x\n');
  assert.deepEqual(junk, [{ pid: 7, ppid: 1, state: 'Ss', name: 'launchd x' }]);
  // STARTED anywhere but right before the command is not something we ask for
  assert.throws(() => parsePs('  PID STARTED PPID COMM\n'));
});

const { existsSync } = await import('node:fs');
const isAlpine = existsSync('/etc/alpine-release');
const hasPs = process.platform !== 'win32' && (process.env.PATH ?? '').split(':').some((d) => d && existsSync(`${d}/ps`));

test('ps lstart gives this process a start time', { skip: (!hasPs || isAlpine) && 'needs ps with lstart' }, async () => {
  const { fromPs } = await import('../dist/esm/processes.js');
  const self = (await fromPs()).list.find((p) => p.pid === process.pid);
  assert.ok(self?.started, 'no start time from ps');
  const now = Date.now();
  assert.ok(self.started <= now + 2000, 'start time in the future');
  assert.ok(self.started >= now - process.uptime() * 1000 - 2000, 'start time too old');
});

test('Linux: /proc start time matches the per pid check', { skip: process.platform !== 'linux' && 'Linux only' }, async () => {
  const { snapshot, currentStart } = await import('../dist/esm/processes.js');
  const snap = await snapshot();
  const self = snap.list.find((p) => p.pid === process.pid);
  assert.ok(self?.started > 0);
  assert.equal(currentStart(process.pid), self.started);
  // a pid that can't exist on Linux reads as gone
  assert.equal(currentStart(2 ** 30), null);
});

test('descendants: ps wall clock times are only compared for equality', () => {
  // the clock stepped back after the root started, so its children look older
  const list = [
    { pid: 40, ppid: 1, name: 'root', state: '', started: 5000, wallClock: true },
    { pid: 41, ppid: 40, name: 'child', state: '', started: 3000, wallClock: true },
    { pid: 42, ppid: 41, name: 'grandchild', state: '', started: 2000, wallClock: true },
  ];
  assert.deepEqual(descendants(list, 40).map((p) => p.pid), [41, 42]);
  assert.deepEqual(descendants(list, 40, 5000).map((p) => p.pid), [41, 42]);
  // the root pid now belongs to another process: none of its children are ours
  assert.deepEqual(descendants(list, 40, 4000).map((p) => p.pid), []);
  // the same rows without the flag follow the ordered rules
  const ordered = list.map(({ wallClock, ...p }) => p);
  assert.deepEqual(descendants(ordered, 40).map((p) => p.pid), []);
});

test('sameStart', () => {
  const row = { pid: 5, ppid: 1, name: 'x', state: '', started: 100 };
  assert.equal(sameStart(100, row), true);
  assert.equal(sameStart(99, row), false);
  assert.equal(sameStart(undefined, row), true);
  assert.equal(sameStart(100, { ...row, started: undefined }), true);
  assert.equal(sameStart(100, undefined), false);
});

test('a ps without lstart is asked once, then the working columns are kept', { skip: process.platform === 'win32' && 'Unix only' }, async () => {
  const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fromPs, _resetPsColumns } = await import('../dist/esm/processes.js');
  const dir = mkdtempSync(join(tmpdir(), 'reap-tree-ps-'));
  const log = join(dir, 'log');
  writeFileSync(
    join(dir, 'ps'),
    `#!/bin/sh\necho "$*" >> '${log}'\ncase "$*" in *lstart*) echo "ps: bad -o argument" >&2; exit 1;; esac\n` +
      `echo "  PID  PPID  PGID STAT COMM"\necho "    1     0     1 Ss   init"\n`,
    { mode: 0o755 },
  );
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}:${oldPath}`;
  _resetPsColumns();
  try {
    assert.equal((await fromPs()).list[0].name, 'init');
    assert.equal((await fromPs()).list[0].name, 'init');
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(calls.length, 3);
    assert.match(calls[0], /lstart/);
    assert.doesNotMatch(calls[1], /lstart/);
    assert.equal(calls[2], calls[1]);
  } finally {
    process.env.PATH = oldPath;
    _resetPsColumns();
    rmSync(dir, { recursive: true, force: true });
  }
});
