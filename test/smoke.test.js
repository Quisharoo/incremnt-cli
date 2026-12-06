import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

function testEnvironment(t) {
  const config = mkdtempSync(join(tmpdir(), 'incremnt-smoke-'));
  t.after(() => rmSync(config, { force: true, recursive: true }));
  return { INCREMNT_CONFIG_DIR: config, INCREMNT_AGENT_TOKEN: '' };
}

test('the CLI prints help without signing in', (t) => {
  const script = fileURLToPath(new URL('../src/index.js', import.meta.url));
  const help = execFileSync(process.execPath, [script, '--help'], {
    encoding: 'utf8',
    timeout: 5000,
    env: testEnvironment(t),
  });
  assert.match(help, /incremnt/i);
  assert.match(help, /sessions/i);
});

test('the MCP entry point lists the workout tools over stdio', { timeout: 10000 }, async (t) => {
  const script = fileURLToPath(new URL('../src/mcp.js', import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [script],
    env: testEnvironment(t),
  });
  const client = new Client({ name: 'incremnt-smoke-test', version: '1.0.0' });
  t.after(() => client.close());

  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.ok(tools.some(({ name }) => name.includes('sessions')));
});
