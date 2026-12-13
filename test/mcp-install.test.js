import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { claudeDesktopConfigPath, stableMcpCommand } from '../src/mcp-install.js';

// Lays out a fake fnm install: a node version, and a per-shell multishell
// symlink to it, which is what `which incremnt-mcp` returns inside an fnm shell.
function fakeFnm(t, { defaultAlias }) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'incremnt-mcp-install-')));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const fnmDir = join(home, '.local', 'share', 'fnm');
  const installation = join(fnmDir, 'node-versions', 'v24.1.0', 'installation');
  mkdirSync(join(installation, 'bin'), { recursive: true });
  for (const bin of ['node', 'incremnt-mcp']) {
    writeFileSync(join(installation, 'bin', bin), '#!/bin/sh\n');
    chmodSync(join(installation, 'bin', bin), 0o755);
  }
  if (defaultAlias) {
    mkdirSync(join(fnmDir, 'aliases'), { recursive: true });
    symlinkSync(installation, join(fnmDir, 'aliases', 'default'));
  }
  const multishell = join(home, '.local', 'state', 'fnm_multishells', '12345_1765000000000');
  mkdirSync(join(home, '.local', 'state', 'fnm_multishells'), { recursive: true });
  symlinkSync(installation, multishell);
  return { home, fnmDir, installation, multishellBin: join(multishell, 'bin') };
}

test('an fnm per-shell path is registered through the default alias', (t) => {
  const { home, fnmDir, multishellBin } = fakeFnm(t, { defaultAlias: true });
  const aliasBin = join(fnmDir, 'aliases', 'default', 'bin');
  assert.deepEqual(stableMcpCommand(join(multishellBin, 'incremnt-mcp'), { env: {}, homeDir: home }), {
    command: join(aliasBin, 'node'),
    args: [join(aliasBin, 'incremnt-mcp')]
  });
});

test('without a default alias the fnm path is pinned to its node version', (t) => {
  const { home, installation, multishellBin } = fakeFnm(t, { defaultAlias: false });
  assert.deepEqual(stableMcpCommand(join(multishellBin, 'incremnt-mcp'), { env: {}, homeDir: home }), {
    command: join(installation, 'bin', 'node'),
    args: [join(installation, 'bin', 'incremnt-mcp')]
  });
});

test('a normal global bin is registered as is', () => {
  assert.deepEqual(stableMcpCommand('/opt/homebrew/bin/incremnt-mcp', { env: {}, homeDir: '/nonexistent' }), {
    command: '/opt/homebrew/bin/incremnt-mcp'
  });
});

test('mcp install from an fnm shell writes no per-shell path and keeps other config', (t) => {
  const { home, fnmDir, multishellBin } = fakeFnm(t, { defaultAlias: true });
  const aliasBin = join(fnmDir, 'aliases', 'default', 'bin');
  const expected = { command: join(aliasBin, 'node'), args: [join(aliasBin, 'incremnt-mcp')] };

  writeFileSync(join(home, '.claude.json'), JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'other' } } }));
  mkdirSync(join(home, '.codex'));
  const staleCodex = [
    'model = "o4"',
    '',
    '[mcp_servers.incremnt]',
    'command = "/home/x/.local/state/fnm_multishells/999_1/bin/incremnt-mcp"',
    '',
    '[mcp_servers.other]',
    'command = "other"',
    ''
  ].join('\n');
  writeFileSync(join(home, '.codex', 'config.toml'), staleCodex);

  const config = mkdtempSync(join(tmpdir(), 'incremnt-mcp-config-'));
  t.after(() => rmSync(config, { force: true, recursive: true }));
  const script = fileURLToPath(new URL('../src/index.js', import.meta.url));
  const output = execFileSync(process.execPath, [script, 'mcp', 'install'], {
    encoding: 'utf8',
    timeout: 5000,
    env: {
      HOME: home,
      PATH: `${multishellBin}:/usr/bin:/bin`,
      FNM_MULTISHELL_PATH: join(multishellBin, '..'),
      INCREMNT_CONFIG_DIR: config,
      INCREMNT_AGENT_TOKEN: ''
    }
  });
  assert.doesNotMatch(output, /fnm_multishells/);

  const desktop = JSON.parse(readFileSync(claudeDesktopConfigPath({ homeDir: home }), 'utf8'));
  assert.deepEqual(desktop.mcpServers.incremnt, expected);

  const claude = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'));
  assert.equal(claude.theme, 'dark');
  assert.deepEqual(claude.mcpServers.other, { command: 'other' });
  assert.deepEqual(claude.mcpServers.incremnt, { type: 'stdio', ...expected });

  const codex = readFileSync(join(home, '.codex', 'config.toml'), 'utf8');
  assert.equal(codex, [
    'model = "o4"',
    '',
    '[mcp_servers.incremnt]',
    `command = ${JSON.stringify(expected.command)}`,
    `args = [${JSON.stringify(expected.args[0])}]`,
    '',
    '[mcp_servers.other]',
    'command = "other"',
    ''
  ].join('\n'));
});
