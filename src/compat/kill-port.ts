import { killPort as reapPort, type Signal } from '../index.js';

export type KillPortProtocol = string;

export interface KillPortCompatResult {
  /** Always empty; nothing runs through a shell. Kept for code that logs it. */
  stdout: string;
  stderr: string;
  cmd: string;
  code: 0;
  /** Every pid that was signalled. */
  pids: number[];
}

/**
 * Drop-in replacement for the kill-port package: killPort(port, [protocol],
 * [signal]). Same defaults (tcp, SIGKILL) and messages for a bad port and a
 * free port ("No process running on port"). Unlike kill-port it matches only
 * the exact local port (listeners for TCP), kills everything the owner
 * started, and never runs a shell.
 */
function killPort(
  port: number | string,
  protocol: KillPortProtocol = 'tcp',
  signal: string | number = 'SIGKILL',
): Promise<KillPortCompatResult> {
  if (typeof port === 'string' && /^\s*\d+\s*$/.test(port)) port = Number(port);
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.reject(new Error('Invalid port number provided'));
  }
  if (typeof protocol !== 'string' || !/^(tcp|udp)$/i.test(protocol)) {
    return Promise.reject(new Error('Invalid protocol provided'));
  }
  const proto = protocol.toLowerCase() as 'tcp' | 'udp';
  let p;
  try {
    // like kill-port, Windows always force kills
    p = reapPort(port, process.platform === 'win32' ? 'SIGKILL' : (signal as Signal), { protocol: proto });
  } catch (err) {
    return Promise.reject(err);
  }
  return p.then((r) => {
    if (r.owners.length === 0) throw new Error('No process running on port');
    return { stdout: '', stderr: '', cmd: '', code: 0 as const, pids: r.pids };
  });
}

export default killPort;
