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

A pid that is already gone resolves with empty arrays. If some processes could not be signalled (usually `EPERM`), the rest of the tree is still handled and the promise rejects with a `TreeKillError` that has `code`, `errors` (`{ pid, error }[]`) and `pids`.

`listTree(pid)` resolves to the descendants of `pid`, parents before children. Empty if the process has no children or does not exist.

`listProcesses()` resolves to every process the current user can see.

Invalid pids (not a positive integer) reject with a `TypeError` before anything runs. Nothing is ever passed through a shell.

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
- macOS and other Unix: `ps -A -o pid,ppid,stat,comm`.
- Windows: PowerShell `Get-CimInstance Win32_Process`. Creation times are compared so a reused parent pid does not pull in unrelated processes. If PowerShell is not available, `kill` falls back to `taskkill /T /F`.

Processes can start new children while you kill them. On Unix, for SIGTERM, SIGKILL, SIGINT, SIGQUIT and SIGHUP, reap-tree first stops the tree with SIGSTOP (top down, rescanning until nothing new shows up), sends the signal children first, then sends SIGCONT so the signal is delivered. Pass `freeze: false` to skip this. On Windows the tree is rescanned once after killing; orphans keep their parent id there, so late children are still found.

## Not covered

- Windows has no signals. Any kill there terminates the process right away, like `taskkill /F`.
- On Unix, a child that was orphaned before reap-tree saw it (its parent already exited) is reparented to init and is no longer part of the tree.
- Processes owned by other users need the right permissions, same as `kill(1)`.
- Process groups and sessions are not used. If you control the spawn, `detached: true` plus `process.kill(-pid)` is another option on Unix.

## License

Apache-2.0
