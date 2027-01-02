# Changelog

## 0.5.3

- Linux: if `/proc` was mounted for another pid namespace than the caller's (for example `unshare --pid --fork` without `--mount-proc`), `kill()`, `killSync()`, `listTree()`, `listTreeSync()`, `listProcesses()`, `listProcessesSync()`, `killPort()` and `pidsOnPort()` now fail with a plain `Error` with `code: 'ENOTSUP'` before signalling anything. Before, every pid read from that `/proc` meant a different process: `kill()` found no children, signalled only the root and reported success, and could signal unrelated pids. `ps` and `lsof` read the same `/proc`, so there is no fallback. Detected from `/proc/self` and the `NSpid` line of `/proc/self/status`. `isAlive()` no longer reads such a `/proc`.
- `reap-tree/compat/tree-kill` passes the error to its callback. Called without a callback, it becomes an unhandled rejection where it used to report success.
- No API changes.

## 0.5.2

- Windows: `taskkill` now has a time limit too (30 s), like `ps` and PowerShell. It runs when PowerShell can't list processes, and when the root is still alive after the SIGKILL escalation. In the first case a hung `taskkill` makes `kill()` reject with `HelperTimeoutError` instead of waiting forever. In the escalation step it becomes a `TreeKillError` for the root if the root then exits, or the usual "survived SIGKILL" error if it doesn't; that step can now run up to 30 s past `timeout` instead of without limit. `killSync()` uses the same limit, best effort as with its other helpers.
- The library API is unchanged.

## 0.5.1

- CLI on Windows: `reap-tree port` with more than 3 ports lists every busy port in one PowerShell call (or `netstat` if that fails) before it starts. Free ports skip their own lookup, so a wide range no longer starts PowerShell once per port. Busy ports are still looked up fresh right before the kill. A port that starts listening after that first call is reported as free.
- CLI on Windows: `--group` now prints a warning on stderr, unless `-q` is given. Windows has no process groups, so the option still does nothing there.
- The library API is unchanged.

## 0.5.0

- New `reap-tree` command: `reap-tree port <port...>`, `reap-tree pid <pid...>` and `reap-tree list <pid>`. Ports can be lists or ranges, `--udp` matches UDP. It sends SIGTERM, waits up to 5 s (`--timeout`) and then SIGKILLs what is left; other signals such as HUP don't wait or escalate unless `--timeout` is given. `pid` refuses reap-tree itself and its parents. kill-port's `--port` and `--method` flags are accepted. A free port or a pid that is already gone is not an error; the exit code is 1 when something couldn't be killed and 2 for bad arguments. `--json`, `--quiet`, `--signal` and `--group` are there too. The README shows how to move a `kill-port` script over.
- The library API is unchanged.

## 0.4.0

- New `killPort(port, signal, options)`. Kills whatever listens on a local TCP port (or is bound to a UDP port with `protocol: 'udp'`) and everything it started, through `kill()`, so timeouts, escalation and the freeze work as usual. Resolves with `{ owners, pids, escalated }`; a free port resolves empty. Several owners are killed in parallel. Owners that are the calling process or one of its parents are skipped.
- New `pidsOnPort(port, options)` to just look up the owners.
- Linux reads `/proc/net` and `/proc/<pid>/fd` directly, with `lsof` as fallback. A port that is in use by a process this user can't see rejects with `PortOwnerError` (`code: 'EACCES'`). macOS and BSD use `lsof`, keeping only sockets whose local port matches. Windows uses `Get-NetTCPConnection`/`Get-NetUDPEndpoint` and falls back to `netstat -ano`, matching listeners by their `:0` foreign address so a translated state column doesn't matter.
- New `reap-tree/compat/kill-port`, a drop-in for the kill-port package with the same defaults and error messages. It matches only the exact local port, kills the owner's whole tree and never runs a shell.

## 0.3.0

- New `killSync()`, `listTreeSync()` and `listProcessesSync()`. Same arguments and results as the async calls, but they block, so they work in a `process.on('exit')` handler where a promise never settles. They throw `TypeError`, `TreeKillError` or `HelperTimeoutError` where the async calls reject.
- The kill and list logic is shared between both versions, so pid reuse checks, the freeze, process groups and escalation behave the same.
- macOS, BSD, and Linux without a readable `/proc`: the sync wait reads the process list every 10th poll and at the end, since our own children stay zombies until the event loop reaps them. A helper timeout turns that off for the rest of the call.
- The sync helpers use `spawnSync` with the same time limits. A helper stuck in the kernel can block past the limit there, unlike the async version. On Windows each scan starts PowerShell, so a sync call usually blocks for a second or more.

## 0.2.2

- Unix: pid reuse is now caught the way it already was on Windows. Start times are read from `/proc` (Linux) and `ps -o lstart` (macOS and BSD), so the rescans and the SIGKILL escalation no longer signal a pid that exited and went to an unrelated process, or walk into that process's children. macOS times are wall clock and only compared for equality.
- Linux: the start time is checked again right before each SIGSTOP, signal and SIGCONT, which narrows the window for hitting a pid recycled after the scan to the moment between the check and the signal. The wait also stops tracking a reused pid.
- The start time comes from the same `ps` call as before. A `ps` that doesn't know lstart costs one failed call, then the old columns are used for the rest of the process.

## 0.2.1

- `ps` and PowerShell now have a time limit (20 s and 60 s). On macOS we suspect `ps` can block for good when part of the tree was stopped by the freeze, which would leave `kill()` waiting forever with the tree still stopped. It's the likely cause of hung macOS CI runs, not confirmed by logs. Now `kill()` signals the tree it already found, resumes it and carries on. If `ps` hangs before any tree is known, `kill()` tries once more without freezing and rejects with `HelperTimeoutError` (`code: 'ETIMEDOUT'`) if that hangs too. `listTree()` and `listProcesses()` reject the same way instead of hanging.
- `HelperTimeoutError` is exported.
- Tests: per test timeout, a watchdog for the whole run, and a check that no test process is left stopped.

## 0.2.0

- New `group` option for `kill()` and `listTree()` (Unix). It also covers processes in the process group led by `pid`, so children orphaned by a parent that exited early are still found. Works after the group leader has exited, as long as something in the group is still running.
- A root pid that was gone at the first scan is never signalled or walked from later, so a reused pid can't pull in unrelated processes.
- A root that is a zombie waiting to be reaped now counts as gone, so `kill()` resolves empty instead of reporting it.
- The process list now reads each process's group id (`/proc` and `ps -o pgid`, with the old `ps` columns as fallback).

## 0.1.1

- Windows: `kill()` could hit an unrelated process if a pid in the tree exited during the kill and Windows reused it. The rescan and the timeout escalation now compare each pid's creation time with the one first seen.
- Windows: process creation times are read as microseconds since 1970 so they stay exact.

## 0.1.0

First release.

- `kill(pid, signal, { timeout, escalate, freeze })` and `listTree(pid)`, `listProcesses()`.
- Linux via /proc (works on Alpine), macOS via ps, Windows via PowerShell CIM with a taskkill fallback.
- Drop-in `reap-tree/compat/tree-kill` and `reap-tree/compat/ps-tree`.
