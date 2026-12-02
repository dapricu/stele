#!/usr/bin/env node
import { run } from './cli.js';
import { colourEnabled, makeStyle } from './ui.js';

const code = await run(process.argv.slice(2), {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  style: makeStyle(colourEnabled(process.stdout)),
  errStyle: makeStyle(colourEnabled(process.stderr)),
  env: process.env,
});
process.exitCode = code;
