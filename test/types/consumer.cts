import reap = require('reap-tree');
import treeKill = require('reap-tree/compat/tree-kill');
import psTree = require('reap-tree/compat/ps-tree');

const r: Promise<reap.KillResult> = reap.kill(1, 'SIGINT');
treeKill(1, 'SIGTERM', (err?: Error) => {});
psTree(1, (err: Error | null, rows: readonly psTree.PsTreeChild[]) => {});
const s: reap.KillResult = reap.killSync(1, 'SIGINT');
void [r, s];
