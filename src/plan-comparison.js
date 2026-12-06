// Single source of truth for planned-vs-actual training data.
//
// Historically this concept was re-derived in six places (the AI workout-coach
// context, the MCP planned-vs-actual tool, two SQL marts, and two iOS paths)
// with no shared definition — warmup handling, plan source, and readiness
// adaptation all disagreed. This module is the canonical JS computation; other
// JS consumers (queries.js adapters, the analytics ETL) call it so they cannot
// drift. iOS keeps a twin pinned to the same golden fixtures.
//
// Locked decisions (see docs/archive/plans/eval-bigpush/planned-vs-actual-design.md):
// - Working sets are the unit on BOTH sides (warmups excluded); raw totals are
//   kept alongside for surfaces that want them.
// - The planned list passed in is already resolved (prescriptionSnapshot →
//   program-day fallback) and readiness-adapted by the caller; `planSource` and
//   `readinessAdapted` are recorded so consumers can disclose them.

function plannedSetList(exercise) {
  if (Array.isArray(exercise?.sets)) return exercise.sets;
  if (Array.isArray(exercise?.targetSets)) return exercise.targetSets;
  return [];
}

function workingSets(sets) {
  return (sets ?? []).filter((set) => !set?.isWarmup);
}

function completedWorkingSets(sets) {
  return (sets ?? []).filter((set) => set?.isComplete && !set?.isWarmup);
}

function sumReps(sets) {
  return (sets ?? []).reduce((total, set) => total + (Number(set?.reps) || 0), 0);
}

function topWeight(sets) {
  return (sets ?? []).reduce((max, set) => {
    const weight = Number(set?.weight);
    return Number.isFinite(weight) && weight > max ? weight : max;
  }, 0);
}

function ratio(actual, planned) {
  if (!planned) return null;
  return actual / planned;
}

// Planned exercises carry the name on `exerciseName` (prescription/program shape);
// performed exercises carry it on `name` (session shape). One helper localizes
// that schema asymmetry.
function nameOf(exercise) {
  return exercise?.name ?? exercise?.exerciseName;
}

const defaultCanonicalize = (value) => String(value ?? '').toLowerCase().trim();

/**
 * Resolve the planned exercise list for a session, with the canonical source
 * priority: the logged point-in-time prescriptionSnapshot, else the program day,
 * else nothing. Centralized here so every consumer (workout coach context, the
 * MCP planned-vs-actual tool, the analytics ETL) agrees on what was planned —
 * the "plan source differs" divergence from the design.
 *
 * Readiness adaptation is intentionally NOT applied here; callers that want it
 * (the workout coach) apply it on the returned list and report it via
 * `readinessAdapted`.
 *
 * @returns { plannedExercises, planSource } where planSource is
 *   'prescriptionSnapshot' | 'programDay' | 'none'.
 */
export function resolvePlannedExercises(session, snapshot, { dayName = null } = {}) {
  if (session?.prescriptionSnapshot?.exercises?.length > 0) {
    return { plannedExercises: session.prescriptionSnapshot.exercises, planSource: 'prescriptionSnapshot' };
  }
  if (session?.programId) {
    const program = (snapshot?.programs ?? []).find((p) => p.id === session.programId);
    const title = dayName ?? session?.dayName ?? null;
    const days = program?.days ?? [];
    const byTitle = title != null ? days.find((d) => d.title === title) : null;
    const byIndex = Number.isInteger(session.programDayIndex)
      ? days[session.programDayIndex]
      : null;
    const matchingDay = byIndex && (title == null || byIndex.title === title)
      ? byIndex
      : byTitle;
    if (matchingDay?.exercises?.length > 0) {
      return { plannedExercises: matchingDay.exercises, planSource: 'programDay' };
    }
  }
  return { plannedExercises: [], planSource: 'none' };
}

/**
 * Compute the canonical plan comparison for a session.
 *
 * @param session  the session, with `exercises` = performed exercises.
 * @param plannedExercises  the already-resolved, readiness-adapted planned list.
 * @param options.canonicalize  exercise-name canonicalizer (queries.js passes
 *   the alias-aware `canonicalExerciseName`; tests may pass a stub).
 * @param options.planSource  'prescriptionSnapshot' | 'programDay' | 'none'.
 * @param options.readinessAdapted  whether the planned list was reduced.
 * @returns the rich PlanComparison model, or null when there is no plan.
 */
export function computePlanComparison(session, plannedExercises, {
  canonicalize = defaultCanonicalize,
  planSource = null,
  readinessAdapted = false
} = {}) {
  if (!Array.isArray(plannedExercises) || plannedExercises.length === 0) {
    return null;
  }

  const performed = session?.exercises ?? [];
  // First occurrence wins, matching the legacy Array.prototype.find lookup when a
  // session logs the same exercise twice.
  const performedByCanonical = new Map();
  for (const exercise of performed) {
    const key = canonicalize(nameOf(exercise));
    const swappedKey = exercise?.swappedFrom ? canonicalize(exercise.swappedFrom) : null;
    if (!performedByCanonical.has(key)) {
      performedByCanonical.set(key, exercise);
    }
    if (swappedKey && !performedByCanonical.has(swappedKey)) {
      performedByCanonical.set(swappedKey, exercise);
    }
  }
  const plannedCanonical = new Set(
    plannedExercises.map((exercise) => canonicalize(nameOf(exercise)))
  );

  const exercises = [];

  // Planned exercises, in planned order: completed / partial / skipped.
  for (const planned of plannedExercises) {
    const plannedDisplayName = nameOf(planned);
    const canonicalName = canonicalize(plannedDisplayName);
    const plannedSets = plannedSetList(planned);
    const performedExercise = performedByCanonical.get(canonicalName);
    const performedSets = performedExercise?.sets ?? [];

    const plannedWorking = workingSets(plannedSets).length;
    const actualWorking = completedWorkingSets(performedSets).length;

    let status;
    if (!performedExercise) {
      status = 'skipped';
    } else if (actualWorking < plannedWorking) {
      status = 'partial';
    } else {
      status = 'completed';
    }

    exercises.push({
      canonicalName,
      displayName: performedExercise ? nameOf(performedExercise) : plannedDisplayName,
      status,
      swappedFrom: performedExercise?.swappedFrom ?? null,
      planned: {
        workingSets: plannedWorking,
        totalSets: plannedSets.length,
        reps: sumReps(workingSets(plannedSets)),
        // Working sets only, symmetric with actual.topWeight — a warmup weight
        // must not inflate the planned top.
        topWeight: topWeight(workingSets(plannedSets))
      },
      actual: {
        workingSets: actualWorking,
        totalSets: (performedSets ?? []).filter((set) => set?.isComplete).length,
        reps: sumReps(completedWorkingSets(performedSets)),
        topWeight: topWeight(completedWorkingSets(performedSets))
      },
      setCompletionRatio: ratio(actualWorking, plannedWorking),
      repCompletionRatio: ratio(
        sumReps(completedWorkingSets(performedSets)),
        sumReps(workingSets(plannedSets))
      )
    });
  }

  // Added exercises, in session order: performed but not planned.
  for (const performedExercise of performed) {
    const canonicalName = canonicalize(nameOf(performedExercise));
    const swappedCanonicalName = performedExercise?.swappedFrom
      ? canonicalize(performedExercise.swappedFrom)
      : null;
    if (plannedCanonical.has(canonicalName) || (swappedCanonicalName && plannedCanonical.has(swappedCanonicalName))) continue;
    const performedSets = performedExercise.sets ?? [];
    const actualWorking = completedWorkingSets(performedSets).length;
    exercises.push({
      canonicalName,
      displayName: nameOf(performedExercise),
      status: 'added',
      swappedFrom: performedExercise.swappedFrom ?? null,
      planned: { workingSets: 0, totalSets: 0, reps: 0, topWeight: 0 },
      actual: {
        workingSets: actualWorking,
        totalSets: performedSets.filter((set) => set?.isComplete).length,
        reps: sumReps(completedWorkingSets(performedSets)),
        topWeight: topWeight(completedWorkingSets(performedSets))
      },
      setCompletionRatio: null,
      repCompletionRatio: null
    });
  }

  // Planned totals exclude added (unplanned) work; actual totals include it.
  // So setCompletionRatio can exceed 1.0 when a user does extra unplanned sets —
  // that is intentional: added work is real volume, but it was never "planned".
  const planned = exercises.filter((entry) => entry.status !== 'added');
  const plannedWorkingSets = planned.reduce((sum, entry) => sum + entry.planned.workingSets, 0);
  const actualWorkingSets = exercises.reduce((sum, entry) => sum + entry.actual.workingSets, 0);
  const plannedReps = planned.reduce((sum, entry) => sum + entry.planned.reps, 0);
  const actualReps = exercises.reduce((sum, entry) => sum + entry.actual.reps, 0);

  return {
    sessionId: session?.id ?? null,
    planSource,
    readinessAdapted: Boolean(readinessAdapted),
    exercises,
    rollup: {
      plannedWorkingSets,
      actualWorkingSets,
      plannedReps,
      actualReps,
      setCompletionRatio: ratio(actualWorkingSets, plannedWorkingSets),
      repCompletionRatio: ratio(actualReps, plannedReps),
      skipped: exercises.filter((entry) => entry.status === 'skipped').map((entry) => entry.displayName),
      added: exercises.filter((entry) => entry.status === 'added').map((entry) => entry.displayName),
      underCompleted: exercises
        .filter((entry) => entry.status === 'partial')
        .map((entry) => entry.displayName)
    }
  };
}

/**
 * Adapt the canonical model to the legacy `{ skipped, added, setsComparison }`
 * shape the AI workout-coach context and summary-evals consume. Behaviour is
 * identical to the previous inline buildPlanComparison (working-set counts,
 * planned-order, performed-only setsComparison).
 */
export function toLegacyPlanComparison(model) {
  if (!model) return undefined;
  return {
    skipped: model.rollup.skipped,
    added: model.rollup.added,
    setsComparison: model.exercises
      .filter((entry) => entry.status !== 'skipped' && entry.status !== 'added')
      .map((entry) => ({
        exercise: entry.displayName,
        planned: entry.planned.workingSets,
        completed: entry.actual.workingSets
      }))
  };
}
