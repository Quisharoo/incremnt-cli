import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { runCli } from '../src/lib.js';
import { capture, testEnvironment } from './helpers.js';

// The read paths the README documents, run against a two-workout snapshot via --input.
const snapshot = fileURLToPath(new URL('./fixtures/snapshot.json', import.meta.url));

async function run(t, ...argv) {
  testEnvironment(t);
  const stdout = capture();
  const stderr = capture();
  const code = await runCli(argv, stdout, stderr);
  const text = stdout.text();
  return { code, json: text ? JSON.parse(text) : null, stderr: stderr.text() };
}

test('sessions list returns the newest workouts first, capped by --limit', async (t) => {
  const { code, json } = await run(t, 'sessions', 'list', '--limit', '1', '--input', snapshot);
  assert.equal(code, 0);
  assert.deepEqual(json.map((session) => session.sessionId), ['s2']);
  const [latest] = json;
  assert.deepEqual(latest.actualExercises[0].completedSets.map(({ weight, reps }) => [weight, reps]), [[82.5, 5]]);
  assert.equal(latest.prsAchieved[0].exerciseName, 'Bench Press');
});

test('sessions show returns one workout and --fields projects it', async (t) => {
  const { code, json } = await run(t, 'sessions', 'show', '--id', 's1', '--fields', 'sessionId,exerciseCount', '--input', snapshot);
  assert.equal(code, 0);
  assert.deepEqual(json, { sessionId: 's1', exerciseCount: 2 });
});

test('sessions show rejects an id with path characters before any read', async (t) => {
  const { code, json } = await run(t, 'sessions', 'show', '--id', '../s1', '--json', '--input', snapshot);
  assert.equal(code, 1);
  assert.equal(json.code, 'INVALID_OPTION');
});

test('an unknown option is refused with the command name', async (t) => {
  const { code, json } = await run(t, 'sessions', 'list', '--bogus', '--json', '--input', snapshot);
  assert.equal(code, 1);
  assert.deepEqual(json, { error: 'Unknown option --bogus for sessions list. Run incremnt sessions list --help.', code: 'UNKNOWN_OPTION', option: 'bogus' });
});

test('exercises history matches bench press synonyms but not incline or dumbbell variants', async (t) => {
  const { code, json } = await run(t, 'exercises', 'history', '--name', 'Bench Press', '--input', snapshot);
  assert.equal(code, 0);
  assert.deepEqual(json.map(({ sessionId, exerciseName, weight }) => [sessionId, exerciseName, weight]), [
    ['s1', 'Barbell Bench Press', 80],
    ['s1', 'Barbell Bench Press', 80],
    ['s2', 'Bench Press', 82.5]
  ]);
});

test('records lists the best set per exercise, strongest first', async (t) => {
  const { code, json } = await run(t, 'records', '--input', snapshot);
  assert.equal(code, 0);
  assert.deepEqual(json.map(({ exerciseName, weight, reps }) => [exerciseName, weight, reps]), [
    ['Bench Press', 82.5, 5],
    ['Incline Dumbbell Press', 30, 10]
  ]);
});

test('status reports local snapshot mode without a sign-in', async (t) => {
  const { code, json } = await run(t, 'status', '--input', snapshot);
  assert.equal(code, 0);
  assert.equal(json.mode, 'local');
  assert.equal(json.auth.loggedIn, false);
  assert.equal(json.snapshot.path, snapshot);
});

test('a read without a session or snapshot tells the caller to sign in', async (t) => {
  const { code, json } = await run(t, 'sessions', 'list', '--json');
  assert.equal(code, 1);
  assert.deepEqual(json, { error: 'No snapshot found. Pass --input <file> or set INCREMNT_SNAPSHOT.', code: 'SNAPSHOT_NOT_FOUND', reauthCommand: 'incremnt login' });
});
