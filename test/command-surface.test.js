import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { agentCommandSchema, commandSchema, localCommandSchema, writeCommandSchema } from '../src/contract.js';
import { runCli } from '../src/lib.js';
import { capture, testEnvironment } from './helpers.js';

// Every command runCli handles by name, read from its `normalizedCommand === '...'`
// branches, so a new branch without a help or contract entry fails here.
function handledCommands() {
  const source = readFileSync(new URL('../src/lib.js', import.meta.url), 'utf8');
  const byId = new Map([...commandSchema, ...writeCommandSchema].map((c) => [c.id, c.command]));
  const names = [...source.matchAll(/normalizedCommand === '([^']+)'/g)].map(([, name]) => byId.get(name) ?? name);
  return [...new Set(names)];
}

async function run(t, ...argv) {
  testEnvironment(t);
  const stdout = capture();
  const stderr = capture();
  const code = await runCli(argv, stdout, stderr);
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

test('every handled command appears in --help and incremnt contract', async (t) => {
  const help = (await run(t, '--help')).stdout;
  const contract = JSON.parse((await run(t, 'contract')).stdout);
  const commands = handledCommands();
  assert.ok(commands.includes('mcp install'));
  for (const command of commands) {
    assert.ok(help.includes(`   ${command}`), `--help is missing ${command}`);
    assert.ok(contract.officialCommands.some((usage) => usage === command || usage.startsWith(`${command} `)), `contract is missing ${command}`);
  }
});

test('help and contract list every schema command', async (t) => {
  const help = (await run(t, '--help')).stdout;
  const contract = JSON.parse((await run(t, 'contract')).stdout);
  for (const entry of [...commandSchema.filter((c) => !c.hidden), ...writeCommandSchema, ...agentCommandSchema, ...localCommandSchema]) {
    const usage = entry.usage ?? entry.command;
    assert.ok(help.includes(usage), `--help is missing ${usage}`);
  }
  assert.deepEqual(contract.localSchema, localCommandSchema);
});
