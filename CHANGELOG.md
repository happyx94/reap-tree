# Changelog

## 0.1.1

- Windows: `kill()` could hit an unrelated process if a pid in the tree exited during the kill and Windows reused it. The rescan and the timeout escalation now compare each pid's creation time with the one first seen.
- Windows: process creation times are read as microseconds since 1970 so they stay exact.

## 0.1.0

First release.

- `kill(pid, signal, { timeout, escalate, freeze })` and `listTree(pid)`, `listProcesses()`.
- Linux via /proc (works on Alpine), macOS via ps, Windows via PowerShell CIM with a taskkill fallback.
- Drop-in `reap-tree/compat/tree-kill` and `reap-tree/compat/ps-tree`.
