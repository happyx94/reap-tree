# Changelog

## 0.1.0

First release.

- `kill(pid, signal, { timeout, escalate, freeze })` and `listTree(pid)`, `listProcesses()`.
- Linux via /proc (works on Alpine), macOS via ps, Windows via PowerShell CIM with a taskkill fallback.
- Drop-in `reap-tree/compat/tree-kill` and `reap-tree/compat/ps-tree`.
