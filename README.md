# reap-tree

Kill a process and everything it started, or list its descendants. Linux, macOS, Windows. No dependencies.

reap-tree by Lu Labs, maintained by @happyx94

## Install

```sh
npm install reap-tree
```

Node 18 or newer. Ships ESM, CommonJS and TypeScript types.

## Usage

```js
import { kill, listTree } from 'reap-tree';

// SIGTERM the whole tree, children first
await kill(child.pid);

// give it 5 seconds, then SIGKILL whatever is left
const { pids, escalated } = await kill(child.pid, 'SIGTERM', { timeout: 5000 });

// just look
const kids = await listTree(child.pid);
// [{ pid: 4312, ppid: 4310, name: 'node', state: 'S' }, ...]
```

CommonJS works the same way:

```js
const { kill } = require('reap-tree');
```

### API

`kill(pid, signal = 'SIGTERM', options?)` returns `Promise<{ pids, escalated }>`.

- `pids`: everything that was signalled, children before parents, root last.
- `escalated`: pids that got SIGKILL after the timeout.
- `options.timeout`: wait up to this many ms for the tree to exit. Without it, `kill` resolves once the signals are sent.
- `options.escalate`: SIGKILL leftovers when the timeout ends (default `true`). With `false`, it rejects with `code: 'ETIMEDOUT'`.
- `options.freeze`: Unix only, see below.
- `options.group`: Unix only. Also kill everything in the process group whose id is `pid`, see below.

A pid that is already gone resolves with empty arrays. If some processes could not be signalled (usually `EPERM`), the rest of the tree is still handled and the promise rejects with a `TreeKillError` that has `code`, `errors` (`{ pid, error }[]`) and `pids`.

`listTree(pid, options?)` resolves to the descendants of `pid`, parents before children. Empty if the process has no children or does not exist. `options.group` works as for `kill`.

`listProcesses()` resolves to every process the current user can see.

Invalid pids (not a positive integer) reject with a `TypeError` before anything runs. Nothing is ever passed through a shell.

### Sync versions

`killSync`, `listTreeSync` and `listProcessesSync` take the same arguments and return the same results, but block instead of returning a promise. Where the async calls reject, these throw the same errors (`TypeError`, `TreeKillError`, `HelperTimeoutError`).

Use them where nothing async can run, mainly a `process.on('exit')` handler. A promise started there never finishes, so `kill()` would stop before its first process list read:

```js
import { spawn } from 'node:child_process';
import { killSync } from 'reap-tree';

const server = spawn('node', ['server.js']);
process.on('exit', () => {
  if (server.pid) killSync(server.pid, 'SIGTERM', { timeout: 2000 });
});
// 'exit' doesn't run on Ctrl+C unless something calls process.exit()
process.on('SIGINT', () => process.exit(130));
```

Things to know:

- With `timeout` the thread is blocked until the tree exits, for up to that long plus up to 2 s after SIGKILL. Keep it short in exit handlers.
- On Windows every scan starts PowerShell, so even without `timeout` a call usually blocks for a second or more.
- The `ps` and PowerShell time limits are best effort here. A `ps` stuck in the kernel can block past them, and the tree stays stopped until it returns. If that worries you on macOS, pass `freeze: false`.
- On macOS and BSD, children of your own process stay zombies while the thread is blocked, so the sync wait reads the process list about every 250 ms to see that they're gone.

Elsewhere, prefer the async API.

## Moving from tree-kill or ps-tree

Change the import and keep your code:

```js
// const treeKill = require('tree-kill');
const treeKill = require('reap-tree/compat/tree-kill');
treeKill(pid, 'SIGKILL', (err) => {});

// const psTree = require('ps-tree');
const psTree = require('reap-tree/compat/ps-tree');
psTree(pid, (err, children) => {}); // [{ PPID, PID, STAT, COMMAND }]
```

Differences from the originals:

- tree-kill parsed `"123abc"` as `123`. The compat version rejects anything that is not a plain number, with the same `pid must be a number` error.
- ps-tree needed `wmic`, which is gone from Windows 11 24H2 and the `windows-2025` runners. This uses PowerShell's `Get-CimInstance` instead.
- ps-tree walked rows in `ps` order and could miss a child listed before its parent. Here every descendant is found and parents come first.
- `psTree(pid)` without a callback returns a promise instead of throwing.

## How it works

- Linux: reads `/proc`, so it works on Alpine and other busybox systems where `ps` options differ. Falls back to `ps` if `/proc` is not readable.
- macOS and other Unix: `ps -A -o pid,ppid,pgid,stat,lstart,comm`, with the older columns as fallback.
- Windows: PowerShell `Get-CimInstance Win32_Process`. If PowerShell is not available, `kill` falls back to `taskkill /T /F`.

Pids get reused. Each process's start time is recorded when it is first seen (`/proc` start ticks on Linux, `ps` lstart on macOS, CIM creation date on Windows). The rescans and the SIGKILL escalation skip a pid whose start time changed, and a reused parent pid does not pull in unrelated children. On Linux the start time is also read again right before every SIGSTOP, signal and SIGCONT, which narrows the window for hitting a recycled pid to the moment between that check and the signal, and the wait stops tracking a pid that was reused. On macOS lstart has 1 s resolution and there is no cheap per pid check, so a pid reused within the same second, or between a scan and the signal or SIGCONT, is not caught. macOS start times are wall clock, so they are only compared for equality and a clock change can't hide a child.

Processes can start new children while you kill them. On Unix, for SIGTERM, SIGKILL, SIGINT, SIGQUIT and SIGHUP, reap-tree first stops the tree with SIGSTOP (top down, rescanning until nothing new shows up), sends the signal children first, then sends SIGCONT so the signal is delivered. Pass `freeze: false` to skip this. The process list helper (`ps`, PowerShell) has a time limit (20 s for `ps`, 60 s for PowerShell). If it hangs while the tree is stopped, the tree found so far is signalled and resumed. If it hangs again before anything was found, `kill()` rejects with `HelperTimeoutError` (`code: 'ETIMEDOUT'`; the timeout `TreeKillError` uses the same code, so check the class). On Windows the tree is rescanned once after killing; orphans keep their parent id there, so late children are still found.

### Orphans and process groups

If a process in the tree exits before its children, they get a new parent (init or a subreaper) and are no longer below `pid`. A shell script that runs `server &` and exits is the usual case. `kill` can't find them by walking parents.

If you spawn the root with `detached: true`, it leads its own process group, and those orphans usually stay in it. Pass `group: true` to kill them too:

```js
const child = spawn('sh', ['-c', 'npm run dev'], { detached: true });
// later
await kill(child.pid, 'SIGTERM', { group: true, timeout: 5000 });
```

This works even after the root has exited, as long as something in the group is still running. The OS won't hand that pid to a new process while the group has members, so the group can't be confused with an unrelated one. If the group empties during the kill, reap-tree stops following it.

Some limits:

- Processes that called `setsid()` (most real daemons) leave the group. They are only caught if they are still below another process being killed.
- Without `detached: true` the root doesn't lead a group, so `group: true` changes nothing.
- Your own process and its children are always skipped.
- If the system reports no group ids (a very old `ps`), it rejects with `code: 'ENOTSUP'` before signalling anything.
- On Windows the option is ignored.

## Not covered

- Windows has no signals. Any kill there terminates the process right away, like `taskkill /F`.
- On Unix, a child that was orphaned before reap-tree saw it (its parent already exited) is reparented to init and is no longer part of the tree, unless you use `group: true` as above.
- Processes owned by other users need the right permissions, same as `kill(1)`.
- Sessions are not used. `process.kill(-pid)` signals a whole group in one call but skips the children-first order, the freeze and the timeout handling.

## License

Apache-2.0
