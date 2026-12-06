import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseJsonText } from './validate.js';

export const sessionSchemaVersion = 1;

// Prefer HOME env over os.homedir() so test fixtures and explicit overrides
// work consistently across platforms. On Linux, os.homedir() reads from
// /etc/passwd via getpwuid and ignores HOME, breaking tests that override HOME.
export function userHomeDir() {
  return process.env.HOME || os.homedir();
}

function fallbackConfigRoot() {
  if (process.platform === 'darwin') {
    return path.join(userHomeDir(), 'Library', 'Application Support');
  }

  return path.join(userHomeDir(), '.config');
}

export function resolveConfigDir() {
  if (process.env.INCREMNT_CONFIG_DIR) {
    return process.env.INCREMNT_CONFIG_DIR;
  }

  if (process.env.XDG_CONFIG_HOME) {
    return path.join(process.env.XDG_CONFIG_HOME, 'incremnt');
  }

  if (process.platform === 'darwin') {
    return path.join(fallbackConfigRoot(), 'incremnt', 'cli');
  }

  return path.join(fallbackConfigRoot(), 'incremnt');
}

export function resolveSessionPath() {
  return path.join(resolveConfigDir(), 'session.json');
}

export function normalizeSessionState(session) {
  if (!session || typeof session !== 'object') {
    return null;
  }

  return {
    version: Number.isInteger(session.version) ? session.version : sessionSchemaVersion,
    mode: session.mode === 'remote' ? 'remote' : 'local',
    account: session.account ?? null,
    auth: session.auth ?? null,
    sync: session.sync ?? null,
    transport: session.transport ?? null
  };
}

export function isSessionExpired(session) {
  const expiresAt = session?.auth?.expiresAt;
  if (!expiresAt) {
    return false;
  }

  const expiresAtMs = Date.parse(expiresAt);
  if (Number.isNaN(expiresAtMs)) {
    return false;
  }

  return expiresAtMs <= Date.now();
}

export async function readSessionState() {
  const sessionPath = resolveSessionPath();

  try {
    const raw = await fs.readFile(sessionPath, 'utf8');
    const session = normalizeSessionState(parseJsonText(raw, 'Session file'));

    return {
      exists: true,
      path: sessionPath,
      session,
      error: null
    };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        exists: false,
        path: sessionPath,
        session: null,
        error: null
      };
    }

    return {
      exists: true,
      path: sessionPath,
      session: null,
      error: error instanceof Error ? error.message : 'Unknown session error'
    };
  }
}

export async function writeSessionState(session) {
  const sessionPath = resolveSessionPath();
  const configDir = path.dirname(sessionPath);
  const normalizedSession = normalizeSessionState(session);

  await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
  const configStat = await fs.lstat(configDir);
  if (!configStat.isDirectory() || configStat.isSymbolicLink()) {
    throw new Error('INCREMNT config directory must be a real directory, not a symlink.');
  }
  await fs.chmod(configDir, 0o700);
  const temporaryDir = await fs.mkdtemp(path.join(configDir, '.session-'));
  try {
    const temporaryPath = path.join(temporaryDir, 'session.json');
    await fs.writeFile(temporaryPath, JSON.stringify(normalizedSession, null, 2), { flag: 'wx', mode: 0o600 });
    await fs.rename(temporaryPath, sessionPath);
  } finally {
    await fs.rm(temporaryDir, { recursive: true, force: true });
  }

  return {
    path: sessionPath,
    session: normalizedSession
  };
}

export async function clearSessionState() {
  const sessionPath = resolveSessionPath();

  try {
    await fs.unlink(sessionPath);
    return {
      cleared: true,
      path: sessionPath
    };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        cleared: false,
        path: sessionPath
      };
    }

    throw error;
  }
}
