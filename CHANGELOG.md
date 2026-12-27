# Changelog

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
