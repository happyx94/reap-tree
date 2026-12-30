#!/usr/bin/env node
import { main } from './cli.js';

// `reap-tree list 1 | head -1` closes the pipe early; that's not an error
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(process.exitCode ?? 0);
  throw err;
});

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(`reap-tree: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  },
);
