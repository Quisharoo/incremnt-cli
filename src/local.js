import fs from 'node:fs/promises';
import path from 'node:path';
import { userHomeDir } from './state.js';
import { readJsonFile } from './validate.js';

export async function readSnapshot(inputPath) {
  return readJsonFile(inputPath, 'Snapshot file');
}

async function mostRecentDownloadSnapshot() {
  const downloadsDir = path.join(userHomeDir(), 'Downloads');

  try {
    const entries = await fs.readdir(downloadsDir, { withFileTypes: true });
    const matchingFiles = entries
      .filter((entry) => entry.isFile() && /^onemore-developer-snapshot\.onemore(?: \d+)?\.json$/i.test(entry.name))
      .map((entry) => path.join(downloadsDir, entry.name));

    if (matchingFiles.length === 0) {
      return null;
    }

    const withStats = await Promise.all(
      matchingFiles.map(async (candidate) => ({
        candidate,
        stat: await fs.stat(candidate)
      }))
    );

    return withStats
      .sort((lhs, rhs) => rhs.stat.mtimeMs - lhs.stat.mtimeMs)[0]
      .candidate;
  } catch {
    return null;
  }
}

export async function resolveSnapshotSource(explicitPath) {
  const candidates = [
    explicitPath ? { path: explicitPath, source: 'input' } : null,
    process.env.INCREMNT_SNAPSHOT ? { path: process.env.INCREMNT_SNAPSHOT, source: 'env:INCREMNT_SNAPSHOT' } : null,
    process.env.ONEMORE_SNAPSHOT ? { path: process.env.ONEMORE_SNAPSHOT, source: 'env:ONEMORE_SNAPSHOT' } : null,
    { path: path.join(process.cwd(), 'onemore-developer-snapshot.onemore.json'), source: 'cwd' },
    { path: path.join(userHomeDir(), 'Library', 'Application Support', 'OneMore', 'onemore-developer-snapshot.onemore.json'), source: 'app-support' }
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      await fs.access(candidate.path);
      return candidate;
    } catch {
      // Try next candidate.
    }
  }

  const downloadSnapshot = await mostRecentDownloadSnapshot();
  return downloadSnapshot ? { path: downloadSnapshot, source: 'downloads' } : null;
}
