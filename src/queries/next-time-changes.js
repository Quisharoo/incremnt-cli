// Mirrors iOS NextTimeChange (PlanChangesetSnapshot.swift): a one-time change to a plan
// workout, keyed by the plan day's id, that the next start of that workout uses and then
// clears. It stores per-exercise changes; exercises it leaves alone keep their live targets.

function sameId(left, right) {
  return left != null && right != null && String(left).toUpperCase() === String(right).toUpperCase();
}

export function pendingNextTimeChange(program, day) {
  if (!day?.id || !Array.isArray(program?.nextTimeChanges)) return null;
  return program.nextTimeChanges.find(change => sameId(change?.dayID, day.id) && change.consumedAt == null) ?? null;
}

// The plan day as its next start runs it. Changes whose exercise is gone are skipped.
export function applyNextTimeChange(day, change) {
  if (!day || !change) return day;
  let exercises = [...(day.exercises ?? [])];
  const indexOf = id => exercises.findIndex(exercise => sameId(exercise?.id, id));
  for (const item of Array.isArray(change.changes) ? change.changes : []) {
    if (item?.kind === 'replace') {
      const index = indexOf(item.exerciseID);
      if (index >= 0 && item.exercise) exercises[index] = item.exercise;
    } else if (item?.kind === 'remove') {
      exercises = exercises.filter(exercise => !sameId(exercise?.id, item.exerciseID));
    } else if (item?.kind === 'add' && item.exercise && indexOf(item.exercise.id) < 0) {
      const anchor = item.afterExerciseID == null ? -1 : indexOf(item.afterExerciseID);
      const at = item.afterExerciseID == null ? 0 : anchor >= 0 ? anchor + 1 : exercises.length;
      exercises.splice(at, 0, item.exercise);
    }
  }
  if (Array.isArray(change.exerciseOrder)) {
    const rank = id => {
      const index = change.exerciseOrder.findIndex(other => sameId(other, id));
      return index < 0 ? Number.MAX_SAFE_INTEGER : index;
    };
    exercises = exercises.map((exercise, offset) => ({ exercise, offset }))
      .sort((a, b) => rank(a.exercise?.id) - rank(b.exercise?.id) || a.offset - b.offset)
      .map(entry => entry.exercise);
  }
  return { ...day, exercises };
}

function setShape(sets) {
  return JSON.stringify((sets ?? []).map(set => [set?.weight, set?.reps, set?.isWarmup === true]));
}

// Exercises the start opens exactly as stored: added or changed ones, except one whose
// name and sets still match its plan exercise (a superset pairing), which keeps its target.
export function savedPrescriptionExerciseIds(day, change) {
  const ids = new Set();
  for (const item of Array.isArray(change?.changes) ? change.changes : []) {
    const exercise = item?.exercise;
    if (!exercise) continue;
    const planned = (day?.exercises ?? []).find(other => sameId(other?.id, exercise.id));
    if (!planned || planned.name !== exercise.name || setShape(planned.sets) !== setShape(exercise.sets)) {
      ids.add(String(exercise.id).toUpperCase());
    }
  }
  return ids;
}

// What Coach reads about a waiting change: who made it and what it does to the workout.
export function describeNextTimeChange(day, change) {
  const nameOf = id => (day?.exercises ?? []).find(exercise => sameId(exercise?.id, id))?.name ?? null;
  return {
    source: change.source === 'coach' ? 'coach' : 'athlete',
    changes: (Array.isArray(change.changes) ? change.changes : []).map(item => {
      if (item?.kind === 'remove') return { kind: 'remove', exercise: nameOf(item.exerciseID) };
      if (item?.kind === 'add') return { kind: 'add', exercise: item.exercise?.name ?? null };
      const planned = nameOf(item?.exerciseID);
      const name = item?.exercise?.name ?? null;
      return planned && planned !== name ? { kind: 'swap', from: planned, to: name } : { kind: 'change', exercise: name };
    }).filter(item => (item.exercise ?? item.to) != null)
  };
}

function instant(value) {
  // Synced dates are ISO strings; a bare number is Apple's reference-date seconds.
  if (typeof value === 'number') return (value + 978307200) * 1000;
  const parsed = Date.parse(value ?? '');
  return Number.isFinite(parsed) ? parsed : null;
}

// The change a completed workout started from, with its plan day: the start that uses a
// change stamps its consumedAt with the workout's startedAt.
export function nextTimeChangeUsedBy(snapshot, session) {
  const started = instant(session?.startedAt);
  const program = (snapshot?.programs ?? []).find(item => item?.id === session?.programId);
  if (started == null || !Array.isArray(program?.nextTimeChanges)) return null;
  const change = program.nextTimeChanges.find(item => item?.consumedAt != null
    && Math.abs(instant(item.consumedAt) - started) < 1000);
  const day = change && (program.days ?? []).find(item => sameId(item?.id, change.dayID));
  return day ? { day, change } : null;
}
