import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Points HOME and the CLI config at an empty temp dir and clears any agent token
// or snapshot, so tests never read or change a real session, snapshot or config.
// Restores the environment afterwards.
export function testEnvironment(t, extra = {}) {
  const config = mkdtempSync(join(tmpdir(), 'incremnt-test-'));
  const values = { HOME: config, INCREMNT_CONFIG_DIR: config, INCREMNT_AGENT_TOKEN: '', INCREMNT_SNAPSHOT: '', ONEMORE_SNAPSHOT: '', ...extra };
  const prior = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(config, { force: true, recursive: true });
  });
  return values;
}

export function capture() {
  let text = '';
  return { isTTY: false, write(chunk) { text += chunk; return true; }, text: () => text };
}
