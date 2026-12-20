interface PsTreeChild {
  PPID: string;
  PID: string;
  STAT: string;
  COMMAND: string;
  COMM?: string;
}

type PsTreeCallback = (error: Error | null, children: readonly PsTreeChild[]) => void;

declare function psTree(pid: number | string, callback: PsTreeCallback): void;
declare function psTree(pid: number | string): Promise<PsTreeChild[]>;

declare namespace psTree {
  export { PsTreeChild, PsTreeCallback };
  export { psTree as default };
}

export = psTree;
