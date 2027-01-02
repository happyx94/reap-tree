# reap-tree

Kill a process and everything it started, list its descendants, or free a port. Linux, macOS, Windows. No dependencies.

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

Invalid pids (not a positive integer) reject with a `TypeError` before anything runs. On Linux, a `/proc` that belongs to another pid namespace makes every call reject with a plain `Error` with `code: 'ENOTSUP'`, see [How it works](#how-it-works). Nothing is ever passed through a shell.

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

### Ports

`killPort(port, signal = 'SIGTERM', options?)` kills whatever listens on a local TCP port, together with everything it started. Each owner goes through `kill()`, so `timeout`, `escalate`, `freeze` and `group` work the same. It resolves with `{ owners, pids, escalated }`, where `owners` are the processes that held the port. A free port resolves with empty arrays.

`pidsOnPort(port, options?)` only looks and resolves to the owning pids, lowest first.

```js
import { killPort, pidsOnPort } from 'reap-tree';

await pidsOnPort(3000); // [4312]
await killPort(3000, { timeout: 5000 }); // SIGTERM, then SIGKILL after 5 s
await killPort(5353, 'SIGKILL', { protocol: 'udp' });
```

- `options.protocol`: `'tcp'` (default) matches listening sockets, `'udp'` matches bound sockets.
- Only the owner and what it started are killed, not its parent. If `npm run dev` started a server on the port, the server goes and npm notices on its own.
- Owners that are the calling process or one of its parents are skipped, since killing their tree would kill the caller.
- On Windows the System process (pid 4) can hold ports for `http.sys` services, such as 80 or 445. It is reported, and killing it fails with `EPERM`.
- Another user's process: on Linux a port that is in use but has no visible owner rejects with a `PortOwnerError` (`code: 'EACCES'`). With `lsof` (macOS, other Unix) such a port reads as free unless you run as root. Windows shows every owner, and the kill then fails with `EPERM` like any other `kill()`.
- Linux reads `/proc/net` and `/proc/<pid>/fd` and needs no tools. macOS and other Unix use `lsof`. Windows runs a fixed PowerShell script with `Get-NetTCPConnection` and `Get-NetUDPEndpoint`, or `netstat -ano` if those are missing. No shell command is ever built from your input.
- Invalid ports (not an integer from 1 to 65535) reject with a `TypeError`.

### Command line

The package installs a `reap-tree` command, so a script can free its port before it starts:

```json
"scripts": {
  "predev": "reap-tree port 3000",
  "dev": "vite"
}
```

```sh
npx reap-tree port 3000 8080        # what listens there, and everything it started
npx reap-tree port 3000-3005 --udp  # lists and ranges work, UDP too
npx reap-tree pid 4312 -s SIGINT    # a process and its whole tree
npx reap-tree list 4312             # just print the tree: pid, parent, name
```

- It sends SIGTERM, waits up to 5 s for the whole tree to exit (`-t <ms>`) and then sends SIGKILL to what is left. `-s` picks the first signal, by name or number. Only TERM, INT, QUIT and KILL wait and escalate by default, so `-s HUP` reloads a server instead of killing it 5 s later. `-t 0` sends the signal and returns without checking anything.
- `port` prints `free` for a free port and `pid` prints `not running` for a pid that is already gone. Neither is an error. The exit code is 1 if something could not be killed and 2 for bad arguments.
- `pid` refuses reap-tree itself and its parents, such as `$PPID`.
- `-q` prints errors only. `--json` prints one result per line on stdout, errors included. `--group` also kills the process group led by the pid. It is Unix only. On Windows it does nothing and prints a warning, unless `-q` is given.
- Up to 4 targets are handled at a time, and a single call takes at most 1024.
- On Windows, with more than 3 ports, one PowerShell call (or `netstat` if that fails) lists every busy port first. Free ports then need no lookup of their own, so a wide range like `port 3000-3999` is fast. Busy ports are still looked up right before they are killed. A port that starts listening after that first call is reported as free.
- On macOS and other systems that use `lsof`, a port held by another user reads as free unless you run as root.

To move a script off `kill-port`, replace the command name: `kill-port 3000` becomes `reap-tree port 3000`, and `kill-port --port 3000,3001 --method udp` works as is after `reap-tree`. What changes:

- kill-port sends SIGKILL to the process on the port right away. reap-tree sends SIGTERM first and also kills everything that process started. Add `-s SIGKILL -t 0` to skip the wait.
- kill-port prints errors and always exits 0. reap-tree exits 1 when it can't kill something, for example another user's process, so a `predev` script will stop `dev`. Add `|| true` if you want the old behaviour.

## Moving from tree-kill, ps-tree or kill-port

Change the import and keep your code:

```js
// const treeKill = require('tree-kill');
const treeKill = require('reap-tree/compat/tree-kill');
treeKill(pid, 'SIGKILL', (err) => {});

// const psTree = require('ps-tree');
const psTree = require('reap-tree/compat/ps-tree');
psTree(pid, (err, children) => {}); // [{ PPID, PID, STAT, COMMAND }]

// const killPort = require('kill-port');
const killPort = require('reap-tree/compat/kill-port');
await killPort(3000); // same defaults: tcp, SIGKILL
```

Differences from the originals:

- tree-kill parsed `"123abc"` as `123`. The compat version rejects anything that is not a plain number, with the same `pid must be a number` error.
- ps-tree needed `wmic`, which is gone from Windows 11 24H2 and the `windows-2025` runners. This uses PowerShell's `Get-CimInstance` instead.
- ps-tree walked rows in `ps` order and could miss a child listed before its parent. Here every descendant is found and parents come first.
- `psTree(pid)` without a callback returns a promise instead of throwing.
- kill-port matched port numbers loosely and could hit connected clients or a port like 30000 when you asked for 3000. The compat version matches the exact local port, and only listeners for TCP.
- kill-port signalled only the process on the port. The compat version also kills everything that process started.
- kill-port built shell commands from `lsof` or `netstat` output. Here nothing runs through a shell, and Linux needs neither `lsof` nor `fuser`.
- kill-port resolved with the output of its kill command. The compat version resolves with `{ stdout: '', stderr: '', cmd: '', code: 0, pids }`. Bad ports still reject with `Invalid port number provided` and a free port with `No process running on port`. The signal argument and the protocol check (`Invalid protocol provided`) follow kill-port's current source, which isn't on npm yet.

## How it works

- Linux: reads `/proc`, so it works on Alpine and other busybox systems where `ps` options differ. Falls back to `ps` if `/proc` is not readable.
- Linux, inside a pid namespace: `/proc` must be mounted for that namespace. If it belongs to another one (for example after `unshare --pid --fork` without `--mount-proc`), every pid in it means a different process here, and `ps` and `lsof` read the same `/proc`. So `kill`, `listTree`, `listProcesses`, their sync versions, `killPort` and `pidsOnPort` fail with a plain `Error` with `code: 'ENOTSUP'` before signalling anything, instead of killing only the root or hitting the wrong pids. `isAlive` ignores such a `/proc`.
- macOS and other Unix: `ps -A -o pid,ppid,pgid,stat,lstart,comm`, with the older columns as fallback.
- Windows: PowerShell `Get-CimInstance Win32_Process`. If PowerShell is missing, fails or times out, `kill` falls back to `taskkill /T /F`, with a 30 s time limit.

Pids get reused. Each process's start time is recorded when it is first seen (`/proc` start ticks on Linux, `ps` lstart on macOS, CIM creation date on Windows). The rescans and the SIGKILL escalation skip a pid whose start time changed, and a reused parent pid does not pull in unrelated children. On Linux the start time is also read again right before every SIGSTOP, signal and SIGCONT, which narrows the window for hitting a recycled pid to the moment between that check and the signal, and the wait stops tracking a pid that was reused. On macOS lstart has 1 s resolution and there is no cheap per pid check, so a pid reused within the same second, or between a scan and the signal or SIGCONT, is not caught. macOS start times are wall clock, so they are only compared for equality and a clock change can't hide a child.

Processes can start new children while you kill them. On Unix, for SIGTERM, SIGKILL, SIGINT, SIGQUIT and SIGHUP, reap-tree first stops the tree with SIGSTOP (top down, rescanning until nothing new shows up), sends the signal children first, then sends SIGCONT so the signal is delivered. Pass `freeze: false` to skip this. The process list helper (`ps`, PowerShell) has a time limit (20 s for `ps`, 60 s for PowerShell), and so does `taskkill` on Windows (30 s). If it hangs while the tree is stopped, the tree found so far is signalled and resumed. If it hangs again before anything was found, `kill()` rejects with `HelperTimeoutError` (`code: 'ETIMEDOUT'`; the timeout `TreeKillError` uses the same code, so check the class). If the `taskkill` fallback hangs, `kill()` rejects with `HelperTimeoutError` too. On Windows the tree is rescanned once after killing; orphans keep their parent id there, so late children are still found.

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
