import reap = require('reap-tree');
import treeKill = require('reap-tree/compat/tree-kill');
import psTree = require('reap-tree/compat/ps-tree');
import killPortCompat = require('reap-tree/compat/kill-port');

const r: Promise<reap.KillResult> = reap.kill(1, 'SIGINT');
treeKill(1, 'SIGTERM', (err?: Error) => {});
psTree(1, (err: Error | null, rows: readonly psTree.PsTreeChild[]) => {});
const s: reap.KillResult = reap.killSync(1, 'SIGINT');
const k: Promise<reap.KillPortResult> = reap.killPort(3000, 'SIGTERM', { protocol: 'udp', timeout: 10 });
const o: Promise<number[]> = reap.pidsOnPort(3000);
const kc: Promise<killPortCompat.Result> = killPortCompat('3000', 'tcp');
void [r, s, k, o, kc];
