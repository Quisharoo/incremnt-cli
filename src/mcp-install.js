import fs from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

// fnm puts a per-shell symlink (…/fnm_multishells/<pid>_<time>/bin) first on PATH.
// It is deleted when that shell's state is cleaned up, so a config that points
// into it breaks later. Detect it and register a path that outlives the shell.
export function isEphemeralNodePath(binPath, env = process.env) {
  if (binPath.split(/[\\/]/).includes('fnm_multishells')) return true;
  const multishell = env.FNM_MULTISHELL_PATH;
  return Boolean(multishell && binPath.startsWith(multishell + path.sep));
}

function fnmDirs(env, homeDir) {
  return [...new Set([
    env.FNM_DIR,
    env.XDG_DATA_HOME && path.join(env.XDG_DATA_HOME, 'fnm'),
    path.join(homeDir, '.local', 'share', 'fnm'),
    path.join(homeDir, 'Library', 'Application Support', 'fnm')
  ].filter(Boolean))];
}

// GUI hosts such as Claude Desktop do not run the shell's fnm setup, so `node`
// is not on their PATH and the bin's `#!/usr/bin/env node` would fail. Name the
// node binary that sits next to the bin explicitly.
function nodeCommand(binDir, binName) {
  return { command: path.join(binDir, 'node'), args: [path.join(binDir, binName)] };
}

// Returns the { command, args? } an MCP host should run for `binPath`.
export function stableMcpCommand(binPath, { env = process.env, homeDir = os.homedir() } = {}) {
  if (!isEphemeralNodePath(binPath, env)) return { command: binPath };
  const binName = path.basename(binPath);

  // Prefer fnm's default alias: it follows `fnm default <version>` upgrades.
  for (const fnmDir of fnmDirs(env, homeDir)) {
    const aliasBin = path.join(fnmDir, 'aliases', 'default', 'bin');
    if (existsSync(path.join(aliasBin, binName))) return nodeCommand(aliasBin, binName);
  }

  // Otherwise pin the node version this shell uses; it lasts until that version is uninstalled.
  return nodeCommand(realpathSync(path.dirname(binPath)), binName);
}

export function resolveMcpBin() {
  try {
    return execFileSync('which', ['incremnt-mcp'], { encoding: 'utf8' }).trim();
  } catch {
    // fall back to sibling binary next to the current incremnt binary
    return path.join(path.dirname(process.argv[1]), 'incremnt-mcp');
  }
}

export function claudeDesktopConfigPath({ platform = process.platform, env = process.env, homeDir = os.homedir() } = {}) {
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  if (platform === 'win32') {
    return path.join(env.APPDATA ?? path.join(homeDir, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
  }
  return path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json');
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return {};
  }
}

async function writeJsonServer(file, server) {
  const config = await readJson(file);
  config.mcpServers = { ...config.mcpServers, incremnt: server };
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(config, null, 2) + '\n');
}

const codexHeader = '[mcp_servers.incremnt]';

function codexBlock({ command, args }) {
  // JSON strings are valid TOML basic strings.
  const lines = [codexHeader, `command = ${JSON.stringify(command)}`];
  if (args) lines.push(`args = [${args.map((arg) => JSON.stringify(arg)).join(', ')}]`);
  return lines.join('\n') + '\n';
}

// Writes or replaces the incremnt block, so re-running install repairs a stale path.
async function writeCodexServer(file, server) {
  let config = '';
  try {
    config = await fs.readFile(file, 'utf8');
  } catch { /* file doesn't exist yet */ }
  const block = codexBlock(server);
  const existing = config.match(/^\[mcp_servers\.incremnt\]\n(?:(?!\[).*(?:\n|$))*/m);
  if (existing) {
    const current = existing[0].trimEnd() + '\n';
    if (current === block) return 'already registered';
    const separator = existing[0].endsWith('\n\n') ? '\n' : '';
    config = config.replace(existing[0], block + separator);
    await fs.writeFile(file, config);
    return 'updated';
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, config + (config && !config.endsWith('\n') ? '\n' : '') + block);
  return null;
}

export async function installMcpServer({ mcpBin = resolveMcpBin(), env = process.env, homeDir = os.homedir(), platform = process.platform } = {}) {
  const server = stableMcpCommand(mcpBin, { env, homeDir });
  const installed = [];

  const desktopPath = claudeDesktopConfigPath({ platform, env, homeDir });
  await writeJsonServer(desktopPath, server);
  installed.push(`  Claude Desktop: ${desktopPath}`);

  const cliPath = path.join(homeDir, '.claude.json');
  await writeJsonServer(cliPath, { type: 'stdio', ...server });
  installed.push(`  Claude Code:    ${cliPath}`);

  const codexPath = path.join(homeDir, '.codex', 'config.toml');
  try {
    const note = await writeCodexServer(codexPath, server);
    installed.push(`  Codex CLI:      ${codexPath}${note ? ` (${note})` : ''}`);
  } catch (error) {
    installed.push(`  Codex CLI:      skipped (${error.message})`);
  }

  return { server, installed };
}
