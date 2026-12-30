'use strict';
// Listen on a free local port and print it with our pid. With "tree", a child
// does the listening and this process just waits. With "udp", bind a UDP socket.
const { spawn } = require('node:child_process');
const net = require('node:net');
const dgram = require('node:dgram');

const mode = process.argv[2] || 'tcp';
const host = process.argv[3] || '127.0.0.1';

if (mode === 'tree') {
  const child = spawn(process.execPath, [__filename, 'tcp', host], { stdio: ['ignore', 'pipe', 'inherit'] });
  child.stdout.on('data', (d) => {
    const info = JSON.parse(String(d).trim());
    process.stdout.write(JSON.stringify({ ...info, parent: process.pid }) + '\n');
  });
  setInterval(() => {}, 1000);
} else if (mode === 'udp') {
  const s = dgram.createSocket(host.includes(':') ? 'udp6' : 'udp4');
  s.bind(0, host, () => process.stdout.write(JSON.stringify({ pid: process.pid, port: s.address().port }) + '\n'));
} else {
  const server = net.createServer(() => {});
  server.listen(0, host, () =>
    process.stdout.write(JSON.stringify({ pid: process.pid, port: server.address().port }) + '\n'),
  );
}
