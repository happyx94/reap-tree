import { kill, listTree, TreeKillError, type KillResult, type ProcessInfo } from 'reap-tree';
import treeKill from 'reap-tree/compat/tree-kill';
import psTree, { type PsTreeChild } from 'reap-tree/compat/ps-tree';

const r: Promise<KillResult> = kill(1, 'SIGTERM', { timeout: 10, escalate: false, freeze: true });
const r2: Promise<KillResult> = kill(1, { timeout: 10 });
const l: Promise<ProcessInfo[]> = listTree(1);
const l2: Promise<ProcessInfo[]> = listTree(1, { group: true });
const r3: Promise<KillResult> = kill(1, 'SIGKILL', { group: true });
treeKill(1);
treeKill('1', 'SIGKILL', (err?: Error) => {});
treeKill(1, (err) => {});
psTree(1, (err, children: readonly PsTreeChild[]) => {});
const p: Promise<PsTreeChild[]> = psTree('1');
const e: TreeKillError | undefined = undefined;
void [r, r2, r3, l, l2, p, e];
