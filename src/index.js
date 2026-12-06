#!/usr/bin/env node

import { runCli } from './lib.js';

const exitCode = await runCli(process.argv.slice(2), process.stdout, process.stderr);
process.exitCode = exitCode;
