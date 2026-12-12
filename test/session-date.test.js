import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatPretty } from '../src/format.js';

test('a calendar day stays put while a timestamp follows the viewer', () => {
  const prior = process.env.TZ;
  try {
    process.env.TZ = 'America/Los_Angeles';
    const render = sessionDate => formatPretty('session-insights', [{ sessionDate }]);
    assert.match(render('2026-03-08'), /Sun 8 Mar/);
    assert.match(render('2026-03-08T01:00:00Z'), /Sat 7 Mar/);
    process.env.TZ = 'Pacific/Auckland';
    assert.match(render('2026-03-08'), /Sun 8 Mar/);
    assert.match(render('2026-03-08T23:00:00Z'), /Mon 9 Mar/);
  } finally {
    if (prior === undefined) delete process.env.TZ;
    else process.env.TZ = prior;
  }
});
