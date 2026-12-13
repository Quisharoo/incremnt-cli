import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { musclePolicyFor, normalizeMuscleKey, trainingVolumePolicy } from '../src/training-volume-policy.js';

// src/training-volume-policy.js is generated in the private app repository and
// copied here, so nothing in this repo can check it against its source. This pin
// makes every regenerated value change show up as a fixture diff in review.
// When a regeneration is intended, rewrite the fixture from the new module.
test('the generated training volume policy matches the reviewed values', () => {
  const pinned = JSON.parse(readFileSync(new URL('./fixtures/training-volume-policy.json', import.meta.url), 'utf8'));
  assert.deepEqual(JSON.parse(JSON.stringify(trainingVolumePolicy)), pinned);
});

test('muscle names resolve through display names and aliases', () => {
  assert.equal(normalizeMuscleKey('Delts'), 'shoulders');
  assert.equal(normalizeMuscleKey(' Chest '), 'chest');
  assert.deepEqual(
    { growth: musclePolicyFor('Shoulders').growth, over: musclePolicyFor('Shoulders').over },
    { growth: 8, over: 18 }
  );
  assert.equal(musclePolicyFor('forearms tendons'), null);
});
