type TreeKillCallback = (error?: Error) => void;

declare function treeKill(pid: number | string, callback?: TreeKillCallback): void;
declare function treeKill(pid: number | string, signal?: string | number, callback?: TreeKillCallback): void;

declare namespace treeKill {
  export { TreeKillCallback };
  export { treeKill as default };
}

export = treeKill;
