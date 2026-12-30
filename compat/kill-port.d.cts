declare function killPort(
  port: number | string,
  protocol?: string,
  signal?: string | number,
): Promise<killPort.Result>;

declare namespace killPort {
  export interface Result {
    /** Always empty; nothing runs through a shell. */
    stdout: string;
    stderr: string;
    cmd: string;
    code: 0;
    /** Every pid that was signalled. */
    pids: number[];
  }
  export { killPort as default };
}

export = killPort;
