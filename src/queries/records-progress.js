import { normalizeMuscleLabel } from './internal/muscles.js';
import {
  canonicalExerciseName,
  exerciseLoadBasisKey,
  publicRecommendationResolution,
  recommendationForExercise
} from './internal/exercise-identity.js';

import {
  completionDateForSession,
  dateOnlyString,
  isoDateOffset,
  isoWeekStartOffset,
  latestSourceTimestamp,
  latestSourceTimestampFromDates,
  normalizeDateOnly,
  recencyFields,
  relativeDateString,
  startOfCurrentIsoWeek
} from './internal/dates.js';
import { progressiveOverloadPreference } from './internal/progression-preference.js';

import {
  compareTopSets,
  completedWorkingSets,
  estimateE1RM,
  round1,
  topCompletedSet,
  warmupSetCount
} from './internal/sets.js';

import {
  boundedInteger,
  coachToolResult,
  normalizeExcludeSet,
  uniqueArray
} from './internal/tool-result.js';

import { currentProgramWeek, resolveProgramForQuery } from './internal/program-resolution.js';

import {
  clippedUserNote,
  completedSessionVolume,
  noteSourceId,
  plannedSetGroups,
  preSessionPrescriptionForExercise,
  sessionsInDateRange,
  sortedSessionsNewestFirst
} from './internal/session-processing.js';

import {
  getBodyWeightSnapshot,
  getIncrementScore,
  getReadinessSnapshot,
  trainingLoad
} from './health.js';

import { getRecentSessions } from './sessions.js';

/** Returns true if every completed set has weight === 0 (bodyweight exercise). */
function isBodyweightExercise(sets) {
  const complete = (sets ?? []).filter((s) => s.isComplete !== false);
  return complete.length > 0 && complete.every((s) => Number(s.weight) === 0);
}

export function records(snapshot) {
  const bestByExercise = new Map();

  for (const session of snapshot.sessions ?? []) {
    for (const exercise of session.exercises ?? []) {
      for (const set of exercise.sets ?? []) {
        if (!set.isComplete) {
          continue;
        }

        const key = exerciseLoadBasisKey(exercise);
        const score = Number(set.weight) * (1 + Number(set.reps) / 30);
        const current = bestByExercise.get(key);

        if (!current || score > current.score) {
          bestByExercise.set(key, {
            score,
            exerciseName: exercise.name,
            sessionId: session.id,
            sessionDate: completionDateForSession(session),
            weight: set.weight,
            reps: set.reps,
            estimatedOneRM: score,
            historicalContext: session.historicalContext ?? null
          });
        }
      }
    }
  }

  return [...bestByExercise.values()].sort((lhs, rhs) => lhs.exerciseName.localeCompare(rhs.exerciseName));
}

function resolvedRecommendationForProgramExercise(snapshot, { programId, dayIndex, exerciseIndex, exerciseName }) {
  const rows = Array.isArray(snapshot?.resolvedProgramRecommendations)
    ? snapshot.resolvedProgramRecommendations
    : [];
  if (rows.length === 0) return null;

  const programKey = String(programId ?? '');
  const exact = rows.find((row) =>
    String(row?.programId ?? '') === programKey &&
    Number(row?.dayIndex) === Number(dayIndex) &&
    Number(row?.exerciseIndex) === Number(exerciseIndex)
  );
  if (exact) return exact;

  const canonical = canonicalExerciseName(exerciseName);
  return rows.find((row) =>
    String(row?.programId ?? '') === programKey &&
    Number(row?.dayIndex) === Number(dayIndex) &&
    canonicalExerciseName(row?.exerciseName ?? row?.exerciseSlug) === canonical
  ) ?? null;
}

function exerciseTargetRows(snapshot, exerciseCanonicals) {
  const program = resolveProgramForQuery(snapshot, null);
  const rows = [];
  for (const [dayIndex, day] of (program?.days ?? []).entries()) {
    for (const [exerciseIndex, exercise] of (day.exercises ?? []).entries()) {
      const canonical = canonicalExerciseName(exercise.name ?? exercise.exerciseName);
      if (!exerciseCanonicals.has(canonical)) continue;
      const resolved = resolvedRecommendationForProgramExercise(snapshot, {
        programId: program?.id,
        dayIndex,
        exerciseIndex,
        exerciseName: exercise.name ?? exercise.exerciseName
      });
      const plannedSets = Array.isArray(resolved?.nextPrescription) && resolved.nextPrescription.length > 0
        ? resolved.nextPrescription
        : (exercise.sets ?? exercise.targetSets ?? []);
      rows.push({
        programId: program?.id ?? snapshot.activeStrengthPlanId ?? null,
        dayTitle: day.title ?? 'Program day',
        exerciseName: exercise.name ?? exercise.exerciseName,
        plannedSets: plannedSetGroups(plannedSets),
        note: clippedUserNote(exercise.note),
        ...(resolved ? { recommendationResolution: publicRecommendationResolution(resolved) } : {})
      });
    }
  }
  return rows;
}

function comparisonSetAtWorkingWeight(sets, workingWeightKg) {
  return sets
    .filter((set) => set.weight === workingWeightKg)
    .sort((left, right) => right.reps - left.reps || right.volume - left.volume)[0] ?? null;
}

function comparisonHistoryRows(snapshot, exerciseCanonical, {
  since,
  until,
  today,
  recencyCutoffDays,
  requestedCount,
  requestedWorkingWeightKg
}) {
  const candidates = [];
  let searchedSessionCount = 0;

  for (const session of sortedSessionsNewestFirst(snapshot)) {
    const date = String(completionDateForSession(session) ?? '').slice(0, 10);
    if (since && date < since) continue;
    if (until && date > until) continue;

    const matchingExercises = (session.exercises ?? []).filter((exercise) => (
      canonicalExerciseName(exercise.name) === exerciseCanonical
    ));
    if (matchingExercises.length === 0) continue;
    searchedSessionCount += 1;
    for (const exercise of matchingExercises) {
      const sets = completedWorkingSets(exercise.sets ?? [], exercise.volumeSemantics);
      if (sets.length === 0) continue;
      candidates.push({ session, exercise, date, sets });
    }
  }

  const anchor = requestedWorkingWeightKg == null
    ? candidates[0]
    : candidates.find((candidate) => comparisonSetAtWorkingWeight(candidate.sets, requestedWorkingWeightKg));
  if (!anchor) {
    return {
      rows: [],
      searchedSessionCount,
      workingWeightKg: requestedWorkingWeightKg ?? null,
      loadBasisKey: null,
      reasonCodes: ['no_matching_completed_working_set']
    };
  }

  const workingWeightKg = requestedWorkingWeightKg ?? topCompletedSet(anchor.sets)?.weight ?? null;
  const loadBasisKey = exerciseLoadBasisKey(anchor.exercise);
  const rows = [];
  const rowsBySession = new Map();
  let excludedDifferentLoadBasis = false;
  for (const candidate of candidates) {
    const comparisonSet = comparisonSetAtWorkingWeight(candidate.sets, workingWeightKg);
    if (!comparisonSet) continue;
    if (exerciseLoadBasisKey(candidate.exercise) !== loadBasisKey) {
      excludedDifferentLoadBasis = true;
      continue;
    }
    const sessionKey = candidate.session.id ?? candidate.session;
    const existing = rowsBySession.get(sessionKey);
    if (existing) {
      // Synced duplicates and repeated entries for one exercise are still one
      // exposure. Keep the best comparable set across that session's entries.
      if (comparisonSet.reps > existing.comparisonSet.reps) existing.comparisonSet = comparisonSet;
      continue;
    }
    const row = {
      sessionId: candidate.session.id ?? null,
      date: candidate.date,
      ...recencyFields(candidate.date, { today, recencyCutoffDays }),
      canonical: exerciseCanonical,
      loadBasisKey,
      exerciseName: candidate.exercise.name,
      sessionNote: clippedUserNote(candidate.session.sessionNote),
      exerciseNote: clippedUserNote(candidate.exercise.note),
      warmupSetCount: warmupSetCount(candidate.exercise.sets ?? []),
      workingSetCount: candidate.sets.length,
      topSet: topCompletedSet(candidate.sets),
      comparisonSet,
      preSessionPrescription: preSessionPrescriptionForExercise(candidate.session, candidate.exercise.name),
      recommendation: recommendationForExercise(candidate.session.recommendations, candidate.exercise.name),
      sets: candidate.sets
    };
    rowsBySession.set(sessionKey, row);
    rows.push(row);
  }
  const selectedRows = rows.slice(0, requestedCount);
  const reasonCodes = [];
  if (selectedRows.length < requestedCount) reasonCodes.push('insufficient_comparable_sessions');
  if (excludedDifferentLoadBasis) reasonCodes.push('incompatible_load_basis_excluded');
  return { rows: selectedRows, searchedSessionCount, workingWeightKg, loadBasisKey, reasonCodes };
}

function exerciseVariantsWithHistory(snapshot, requestedCanonicals) {
  const variants = new Map();
  for (const session of sortedSessionsNewestFirst(snapshot)) {
    for (const exercise of session.exercises ?? []) {
      const canonical = canonicalExerciseName(exercise.name);
      if (variants.has(canonical) || requestedCanonicals.has(canonical)) continue;
      const related = [...requestedCanonicals].some(requested => requested && (canonical.endsWith(` ${requested}`) || canonical.startsWith(`${requested} `)));
      if (!related || !completedWorkingSets(exercise.sets ?? [], exercise.volumeSemantics).length) continue;
      variants.set(canonical, { name: exercise.name, canonical, lastDate: String(completionDateForSession(session) ?? '').slice(0, 10) });
    }
  }
  return [...variants.values()].slice(0, 5);
}

export function getExerciseHistory(snapshot, {
  exercises = [],
  limit = 6,
  since = null,
  until = null,
  today = new Date(),
  recencyCutoffDays = 14,
  comparisonMode = null,
  comparisonCount = 5,
  workingWeightKg = null
} = {}) {
  const exerciseCanonicals = new Set(exercises.map((exercise) => exercise.canonical ?? canonicalExerciseName(exercise)));
  const sameWorkingWeightComparison = comparisonMode === 'same_working_weight';
  if (sameWorkingWeightComparison) {
    const requestedCount = boundedInteger(comparisonCount, { defaultValue: 5, min: 1, max: 20 });
    const explicitWorkingWeight = workingWeightKg != null && Number.isFinite(Number(workingWeightKg)) && Number(workingWeightKg) >= 0
      ? Number(workingWeightKg)
      : null;
    const comparison = exerciseCanonicals.size === 1
      ? comparisonHistoryRows(snapshot, [...exerciseCanonicals][0], {
          since, until, today, recencyCutoffDays, requestedCount, requestedWorkingWeightKg: explicitWorkingWeight
        })
      : {
          rows: [], searchedSessionCount: 0, workingWeightKg: explicitWorkingWeight,
          loadBasisKey: null, reasonCodes: ['comparison_requires_single_exercise']
        };
    const targetRows = exerciseCanonicals.size === 1 ? exerciseTargetRows(snapshot, exerciseCanonicals) : [];
    const missingDataFlags = [];
    if (exercises.length === 0) missingDataFlags.push('no_named_exercise');
    if (targetRows.length === 0) missingDataFlags.push('no_current_plan_targets_for_exercise');
    if (comparison.rows.length === 0) missingDataFlags.push('no_recent_exercise_history');
    return coachToolResult('get_exercise_history', {
      exercises: exercises.map((exercise) => exercise.canonical ?? canonicalExerciseName(exercise)),
      limit,
      since,
      until,
      today: dateOnlyString(today),
      recencyCutoffDays,
      comparisonMode,
      comparisonCount: requestedCount,
      workingWeightKg: explicitWorkingWeight
    }, {
      rows: comparison.rows,
      facts: {
        exerciseLabels: exercises.map((exercise) => exercise.displayName ?? String(exercise)),
        targets: targetRows,
        staleSessionCount: comparison.rows.filter((row) => row.isStale).length,
        comparison: {
          mode: 'same_working_weight',
          requestedCount,
          comparableCount: comparison.rows.length,
          workingWeightKg: comparison.workingWeightKg,
          loadBasisKey: comparison.loadBasisKey,
          metric: 'best_working_set_reps',
          searchedSessionCount: comparison.searchedSessionCount,
          exhausted: true,
          reasonCodes: comparison.reasonCodes
        },
        noteSourceIds: [
          ...comparison.rows.flatMap((row) => [
            row.sessionNote ? noteSourceId(row.sessionId, 'session') : null,
            row.exerciseNote ? noteSourceId(row.sessionId, row.exerciseName) : null
          ]),
          ...targetRows.map((row) => row.note ? noteSourceId(row.programId ?? 'program', row.exerciseName) : null)
        ].filter(Boolean)
      },
      sourceIds: comparison.rows.map((row) => row.sessionId),
      sourceTimestamp: latestSourceTimestampFromDates(comparison.rows.map((row) => row.date)),
      missingDataFlags
    });
  }
  const historyRows = [];
  for (const session of sortedSessionsNewestFirst(snapshot)) {
    for (const exercise of session.exercises ?? []) {
      const canonical = canonicalExerciseName(exercise.name);
      if (!exerciseCanonicals.has(canonical)) continue;
      const completedSets = completedWorkingSets(exercise.sets ?? [], exercise.volumeSemantics);
      if (completedSets.length === 0) continue;
      const date = String(completionDateForSession(session) ?? '').slice(0, 10);
      if (since && date < since) continue;
      if (until && date > until) continue;
      historyRows.push({
        sessionId: session.id ?? null,
        date,
        ...recencyFields(date, { today, recencyCutoffDays }),
        canonical,
        loadBasisKey: exerciseLoadBasisKey(exercise),
        exerciseName: exercise.name,
        sessionNote: clippedUserNote(session.sessionNote),
        exerciseNote: clippedUserNote(exercise.note),
        warmupSetCount: warmupSetCount(exercise.sets ?? []),
        workingSetCount: completedSets.length,
        topSet: topCompletedSet(completedSets),
        preSessionPrescription: preSessionPrescriptionForExercise(session, exercise.name),
        recommendation: recommendationForExercise(session.recommendations, exercise.name),
        sets: completedSets
      });
      if (historyRows.length >= limit) break;
    }
    if (historyRows.length >= limit) break;
  }

  const olderTopSetByLoadBasis = new Map();
  for (let index = historyRows.length - 1; index >= 0; index--) {
    const row = historyRows[index];
    row.comparedToPreviousSession = compareTopSets(
      row.topSet,
      olderTopSetByLoadBasis.get(row.loadBasisKey) ?? null
    );
    olderTopSetByLoadBasis.set(row.loadBasisKey, row.topSet);
  }

  const targetRows = exerciseTargetRows(snapshot, exerciseCanonicals);
  const missingDataFlags = [];
  if (exercises.length === 0) missingDataFlags.push('no_named_exercise');
  if (targetRows.length === 0) missingDataFlags.push('no_current_plan_targets_for_exercise');
  if (historyRows.length === 0) missingDataFlags.push('no_recent_exercise_history');
  // "Deadlift" with no history may be logged as Trap Bar Deadlift: name the
  // athlete's own variants so Coach can use one and say which, instead of
  // asking the athlete to send data the app already has.
  const loggedVariants = historyRows.length === 0 ? exerciseVariantsWithHistory(snapshot, exerciseCanonicals) : [];
  if (loggedVariants.length) missingDataFlags.push('history_logged_under_variant');

  return coachToolResult('get_exercise_history', {
    exercises: exercises.map((exercise) => exercise.canonical ?? canonicalExerciseName(exercise)),
    limit,
    since,
    until,
    today: dateOnlyString(today),
    recencyCutoffDays
  }, {
    rows: historyRows,
    facts: {
      exerciseLabels: exercises.map((exercise) => exercise.displayName ?? String(exercise)),
      targets: targetRows,
      ...(loggedVariants.length ? { loggedVariants } : {}),
      staleSessionCount: historyRows.filter((row) => row.isStale).length,
      noteSourceIds: [
        ...historyRows.flatMap((row) => [
          row.sessionNote ? noteSourceId(row.sessionId, 'session') : null,
          row.exerciseNote ? noteSourceId(row.sessionId, row.exerciseName) : null
        ]),
        ...targetRows.map((row) => row.note ? noteSourceId(row.programId ?? 'program', row.exerciseName) : null)
      ].filter(Boolean)
    },
    sourceIds: historyRows.map((row) => row.sessionId),
    sourceTimestamp: latestSourceTimestampFromDates(historyRows.map((row) => row.date)),
    missingDataFlags
  });
}

export function getWeeklyVolume(snapshot, { today = new Date() } = {}) {
  const todayIso = dateOnlyString(today);
  const weekStart = startOfCurrentIsoWeek(today);
  const currentWeekEnd = isoDateOffset(weekStart, 6);
  const previousWeekEnd = new Date(new Date(`${weekStart}T00:00:00.000Z`).getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const previousWeekStart = new Date(new Date(`${weekStart}T00:00:00.000Z`).getTime() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const thisWeek = sessionsInDateRange(snapshot, weekStart, todayIso);
  const previousWeek = sessionsInDateRange(snapshot, previousWeekStart, previousWeekEnd);
  const thisWeekVolume = thisWeek.reduce((sum, session) => sum + completedSessionVolume(session), 0);
  const previousWeekVolume = previousWeek.reduce((sum, session) => sum + completedSessionVolume(session), 0);
  const rows = [
    ...thisWeek.map((session) => ({
      week: 'current',
      sessionId: session.id ?? null,
      date: completionDateForSession(session),
      label: session.dayName ?? session.programName ?? 'Workout',
      volume: Math.round(completedSessionVolume(session))
    })),
    ...previousWeek.map((session) => ({
      week: 'previous',
      sessionId: session.id ?? null,
      date: completionDateForSession(session),
      label: session.dayName ?? session.programName ?? 'Workout',
      volume: Math.round(completedSessionVolume(session))
    }))
  ];
  const missingDataFlags = [];
  if (thisWeek.length === 0) missingDataFlags.push('no_current_week_strength_sessions');
  if (previousWeek.length === 0) missingDataFlags.push('no_previous_week_strength_sessions');

  return coachToolResult('get_weekly_volume', {
    weekStart,
    today: todayIso,
    previousWeekStart,
    previousWeekEnd
  }, {
    rows,
    facts: {
      currentWeekVolume: Math.round(thisWeekVolume),
      currentWeekSessionCount: thisWeek.length,
      previousWeekVolume: Math.round(previousWeekVolume),
      previousWeekSessionCount: previousWeek.length,
      currentWeekEnd,
      currentWeekIsPartial: todayIso <= currentWeekEnd,
      currentWeekObservedThrough: todayIso,
      deltaPct: previousWeekVolume > 0 ? Math.round(((thisWeekVolume - previousWeekVolume) / previousWeekVolume) * 100) : null
    },
    sourceIds: rows.map((row) => row.sessionId),
    sourceTimestamp: latestSourceTimestampFromDates(rows.map((row) => row.date)),
    missingDataFlags
  });
}

// Light muscle-label normalizer: keys synonymous groups together without pulling
// in the sync-service movement-family map (CLI stays self-contained). Display
// label is the canonical group name.
// Per-muscle strength volume (weight×reps over completed working sets) and
// effective sets for the last N ISO weeks, plus each muscle's share of that
// week's total. Effective sets match the iOS muscle sheet: primary muscles get
// 1.0 set and secondary muscles get 0.5 set.
export function getMuscleVolumeTrend(snapshot, { today = new Date(), weeks = 4 } = {}) {
  const todayIso = dateOnlyString(today);
  const currentWeekStart = startOfCurrentIsoWeek(today);
  const currentWeekEnd = isoDateOffset(currentWeekStart, 6);
  const boundedWeeks = Math.max(1, Math.min(12, Math.round(Number(weeks) || 4)));

  // Oldest -> newest so downstream arrays read chronologically.
  const weekStarts = [];
  for (let i = boundedWeeks - 1; i >= 0; i -= 1) {
    weekStarts.push(isoWeekStartOffset(currentWeekStart, i));
  }

  const sourceIds = [];
  const sourceDates = [];
  const muscleAccum = new Map(); // key -> { label, weeklyVolume: number[], weeklySets: number[] }
  const weeklyTotals = weekStarts.map(() => 0);
  const weeklySetTotals = weekStarts.map(() => 0);

  weekStarts.forEach((weekStart, weekIndex) => {
    const isCurrent = weekStart === currentWeekStart;
    const weekEnd = isCurrent ? todayIso : isoDateOffset(weekStart, 6);
    const sessions = sessionsInDateRange(snapshot, weekStart, weekEnd);
    for (const session of sessions) {
      let contributed = false;
      for (const exercise of session.exercises ?? []) {
        const sets = completedWorkingSets(exercise.sets, exercise.volumeSemantics);
        if (sets.length === 0) continue;

        const volume = sets.reduce((sum, set) => sum + set.volume, 0);
        const contributions = [{ muscle: exercise.muscleGroup, setFactor: 1, volumeFactor: 1 }];
        for (const secondary of exercise.secondary ?? exercise.secondaryMuscles ?? []) {
          contributions.push({ muscle: secondary, setFactor: 0.5, volumeFactor: 0 });
        }

        for (const contribution of contributions) {
          const { key, label } = normalizeMuscleLabel(contribution.muscle);
          const effectiveSets = sets.length * contribution.setFactor;
          const attributedVolume = volume * contribution.volumeFactor;
          if (effectiveSets <= 0 && attributedVolume <= 0) continue;
          if (!muscleAccum.has(key)) {
            muscleAccum.set(key, {
              label,
              weeklyVolume: weekStarts.map(() => 0),
              weeklySets: weekStarts.map(() => 0)
            });
          }
          const row = muscleAccum.get(key);
          row.weeklyVolume[weekIndex] += attributedVolume;
          row.weeklySets[weekIndex] += effectiveSets;
          weeklySetTotals[weekIndex] += effectiveSets;
        }
        weeklyTotals[weekIndex] += volume;
        contributed = true;
      }
      if (contributed) {
        if (session.id) sourceIds.push(session.id);
        sourceDates.push(completionDateForSession(session));
      }
    }
  });

  const latestIndex = boundedWeeks - 1;
  const priorIndices = weekStarts.map((_, i) => i).filter((i) => i !== latestIndex);
  const muscles = [...muscleAccum.values()].map(({ label, weeklyVolume, weeklySets }) => {
    const rounded = weeklyVolume.map((value) => Math.round(value));
    const roundedSets = weeklySets.map((value) => Math.round(value * 10) / 10);
    const latestVolume = rounded[latestIndex];
    const latestSets = roundedSets[latestIndex];
    const latestTotal = weeklyTotals[latestIndex];
    const latestSetTotal = weeklySetTotals[latestIndex];
    const priorVolumes = priorIndices.map((i) => weeklyVolume[i]);
    const priorSets = priorIndices.map((i) => weeklySets[i]);
    const priorAvg = priorVolumes.length > 0
      ? priorVolumes.reduce((sum, value) => sum + value, 0) / priorVolumes.length
      : 0;
    const priorAvgSets = priorSets.length > 0
      ? priorSets.reduce((sum, value) => sum + value, 0) / priorSets.length
      : 0;
    const sharePct = (volume, total) => (total > 0 ? Math.round((volume / total) * 100) : 0);
    return {
      muscle: label,
      weeklyVolume: rounded,
      weeklySets: roundedSets,
      latestVolume,
      latestSets,
      latestSharePct: sharePct(weeklyVolume[latestIndex], latestTotal),
      latestSetSharePct: sharePct(weeklySets[latestIndex], latestSetTotal),
      priorAvgVolume: Math.round(priorAvg),
      priorAvgSets: Math.round(priorAvgSets * 10) / 10,
      deltaVsPriorAvgPct: priorAvg > 0 ? Math.round(((weeklyVolume[latestIndex] - priorAvg) / priorAvg) * 100) : null,
      deltaVsPriorAvgSetsPct: priorAvgSets > 0 ? Math.round(((weeklySets[latestIndex] - priorAvgSets) / priorAvgSets) * 100) : null
    };
  }).sort((a, b) => b.latestVolume - a.latestVolume);

  // Coverage compares complete ISO weeks using effective sets, including secondary
  // muscle work. The current partial week is descriptive, never a decline signal.
  const completedIndices = weekStarts.map((_, i) => i).filter(i => isoDateOffset(weekStarts[i], 6) < todayIso);
  const coverage = {
    metric: 'effective_sets',
    completedWeekStarts: completedIndices.map(i => weekStarts[i]),
    currentWeekIsPartial: todayIso <= currentWeekEnd,
    interpretation: 'Recorded effective sets measure muscle coverage, not relative kilograms moved. Zero attributed load does not mean no training. Compare complete weeks; the current week is still in progress. Lower coverage is not by itself a reason to change the programme.',
    muscles: muscles.map(muscle => {
      const sets = completedIndices.map(i => muscle.weeklySets[i]);
      const total = sets.reduce((sum, value) => sum + value, 0);
      return { muscle: muscle.muscle, completedWeekSets: sets,
        averageCompletedWeekSets: sets.length ? Math.round(total / sets.length * 10) / 10 : null,
        currentWeekSets: muscle.latestSets };
    }).sort((a, b) => (a.averageCompletedWeekSets ?? 0) - (b.averageCompletedWeekSets ?? 0))
  };

  const rows = muscles.flatMap((row) => weekStarts.map((weekStart, i) => ({
    week: weekStart,
    muscle: row.muscle,
    volume: row.weeklyVolume[i],
    sets: row.weeklySets[i],
    sharePct: weeklyTotals[i] > 0 ? Math.round((row.weeklyVolume[i] / weeklyTotals[i]) * 100) : 0,
    setSharePct: weeklySetTotals[i] > 0 ? Math.round((row.weeklySets[i] / weeklySetTotals[i]) * 100) : 0
  })));

  const missingDataFlags = [];
  if (muscles.length === 0) missingDataFlags.push('no_muscle_volume_in_window');
  if (muscleAccum.has('unattributed')) missingDataFlags.push('some_volume_unattributed_to_muscle');

  return coachToolResult('get_muscle_volume_trend', {
    today: todayIso,
    weeks: boundedWeeks,
    weekStarts
  }, {
    rows,
    facts: {
      weekStarts,
      currentWeek: {
        start: currentWeekStart,
        end: currentWeekEnd,
        observedThrough: todayIso,
        isPartial: todayIso <= currentWeekEnd
      },
      weeklyTotals: weeklyTotals.map((value) => Math.round(value)),
      weeklySetTotals: weeklySetTotals.map((value) => Math.round(value * 10) / 10),
      muscleCount: muscles.length,
      coverage,
      muscles
    },
    sourceIds,
    sourceTimestamp: latestSourceTimestampFromDates(sourceDates),
    missingDataFlags
  });
}

function priorBestSetBefore(sets, recordDateIso) {
  let prior = null;
  for (const set of sets) {
    const setDate = normalizeDateOnly(set.date);
    if (setDate == null || recordDateIso == null || setDate >= recordDateIso) continue;
    if (!prior || set.e1rm > prior.e1rm) prior = set;
  }
  return prior;
}

function classifyRecordKind(record, priorBest) {
  if (!priorBest) return 'first';
  // A PR achieved by adding reps at the same (or even lower) load reads as a
  // stall to anything reasoning on bar weight, so distinguish it explicitly.
  return record.weight > priorBest.weight ? 'load_pr' : 'rep_pr';
}

export function getRecords(snapshot, { exercises = [], limit = 15, recentSince = null, today = new Date() } = {}) {
  const filter = exercises.length > 0 ? new Set(exercises.map((exercise) => exercise.canonical ?? canonicalExerciseName(exercise))) : null;
  const setsByExercise = new Map();
  for (const session of snapshot.sessions ?? []) {
    for (const exercise of session.exercises ?? []) {
      const canonical = canonicalExerciseName(exercise.name);
      if (filter && !filter.has(canonical)) continue;
      const key = exerciseLoadBasisKey(exercise);
      for (const set of completedWorkingSets(exercise.sets ?? [], exercise.volumeSemantics)) {
        const e1rm = Number(set.weight) * (1 + Number(set.reps) / 30);
        if (!(e1rm > 0)) continue;
        let entry = setsByExercise.get(key);
        if (!entry) {
          entry = { sets: [] };
          setsByExercise.set(key, entry);
        }
        entry.sets.push({
          name: exercise.name,
          e1rm,
          weight: Number(set.weight),
          reps: Number(set.reps),
          date: completionDateForSession(session),
          sessionId: session.id ?? null
        });
      }
    }
  }

  const records = [];
  for (const entry of setsByExercise.values()) {
    let best = null;
    for (const set of entry.sets) {
      const setTimestamp = Date.parse(set.date);
      const bestTimestamp = Date.parse(best?.date);
      const earlierAchievement = set.e1rm === best?.e1rm
        && Number.isFinite(setTimestamp)
        && (!Number.isFinite(bestTimestamp) || setTimestamp < bestTimestamp);
      if (!best || set.e1rm > best.e1rm || earlierAchievement) best = set;
    }
    if (!best) continue;
    records.push({
      name: best.name,
      e1rm: best.e1rm,
      weight: best.weight,
      reps: best.reps,
      date: best.date,
      sessionId: best.sessionId,
      sets: entry.sets
    });
  }

  const allRows = records
    .map((record) => ({
      name: record.name,
      e1rm: record.e1rm,
      weight: record.weight,
      reps: record.reps,
      date: record.date,
      sessionId: record.sessionId
    }))
    .sort((a, b) => b.e1rm - a.e1rm);

  const todayIso = dateOnlyString(today);
  const recentSinceIso = recentSince ? normalizeDateOnly(recentSince) : null;
  const recentRecords = recentSinceIso
    ? records
      .filter((record) => {
        const recordDate = normalizeDateOnly(record.date);
        return recordDate != null && recordDate >= recentSinceIso && recordDate <= todayIso;
      })
      .sort((a, b) => b.e1rm - a.e1rm)
      .map((record) => {
        const recordDateIso = normalizeDateOnly(record.date);
        const priorBest = priorBestSetBefore(record.sets, recordDateIso);
        const delta = priorBest ? round1(record.e1rm - priorBest.e1rm) : null;
        const deltaPct = priorBest && priorBest.e1rm > 0
          ? round1(((record.e1rm - priorBest.e1rm) / priorBest.e1rm) * 100)
          : null;
        return {
          name: record.name,
          e1rm: record.e1rm,
          weight: record.weight,
          reps: record.reps,
          date: record.date,
          sessionId: record.sessionId,
          priorBest: priorBest
            ? { e1rm: priorBest.e1rm, weight: priorBest.weight, reps: priorBest.reps, date: priorBest.date }
            : null,
          delta,
          deltaPct,
          kind: classifyRecordKind(record, priorBest)
        };
      })
    : [];
  const rows = allRows.slice(0, limit);

  return coachToolResult('get_records', {
    exercises: exercises.map((exercise) => exercise.canonical ?? canonicalExerciseName(exercise)),
    limit,
    recentSince,
    today: todayIso
  }, {
    rows,
    facts: {
      recordCount: rows.length,
      totalRecordCount: allRows.length,
      recentRecordCount: recentRecords.length,
      recentRecordNames: recentRecords.map((record) => record.name),
      recentRecords
    },
    sourceIds: rows.map((row) => row.sessionId),
    sourceTimestamp: latestSourceTimestampFromDates(rows.map((row) => row.date)),
    missingDataFlags: rows.length === 0 ? ['no_weighted_completed_sets'] : []
  });
}


function programExerciseMap(program) {
  const map = new Map();
  for (const day of program?.days ?? []) {
    for (const exercise of day.exercises ?? []) {
      const name = exercise.name ?? exercise.exerciseName;
      const canonical = canonicalExerciseName(name);
      if (!canonical) continue;
      if (!map.has(canonical)) {
        map.set(canonical, {
          canonical,
          displayName: name,
          muscleGroup: exercise.muscleGroup ?? null
        });
      }
    }
  }
  return map;
}

function progressExerciseFilter(snapshot, { exercises = [], programId = null } = {}) {
  if (exercises.length > 0) {
    return new Map(exercises.map((exercise) => [
      exercise.canonical ?? canonicalExerciseName(exercise),
      {
        canonical: exercise.canonical ?? canonicalExerciseName(exercise),
        displayName: exercise.displayName ?? String(exercise),
        muscleGroup: null
      }
    ]).filter(([canonical]) => canonical));
  }
  const program = resolveProgramForQuery(snapshot, programId);
  const programMap = programExerciseMap(program);
  if (programMap.size > 0) return programMap;

  const map = new Map();
  for (const session of snapshot.sessions ?? []) {
    for (const exercise of session.exercises ?? []) {
      const canonical = canonicalExerciseName(exercise.name);
      if (!canonical || map.has(canonical)) continue;
      map.set(canonical, {
        canonical,
        displayName: exercise.name,
        muscleGroup: exercise.muscleGroup ?? null
      });
    }
  }
  return map;
}

function progressTopSet(sets = [], progressMetric = isBodyweightExercise(sets) ? 'reps' : 'e1rm') {
  return sets
    .map((set) => {
      const weight = Number(set.weight) || 0;
      const reps = Number(set.reps) || 0;
      const e1rm = estimateE1RM(weight, reps);
      return {
        weight,
        reps,
        e1rm,
        progressMetric,
        progressValue: progressMetric === 'reps' ? reps : e1rm
      };
    })
    .filter((set) => set.reps > 0)
    .sort((a, b) => b.progressValue - a.progressValue || b.e1rm - a.e1rm || b.reps - a.reps)[0] ?? null;
}

function progressPoint(session, exercise, sets, progressMetric) {
  const top = progressTopSet(sets, progressMetric);
  if (!top) return null;
  return {
    sessionId: session.id ?? null,
    date: String(completionDateForSession(session) ?? '').slice(0, 10),
    exerciseName: exercise.name,
    weight: top.weight,
    reps: top.reps,
    e1rm: Number(top.e1rm.toFixed(1)),
    progressMetric: top.progressMetric,
    progressValue: Number(top.progressValue.toFixed(1)),
    volume: Math.round(sets.reduce((sum, set) => sum + set.volume, 0)),
    setCount: sets.length
  };
}

function progressPointValue(point) {
  return point.progressValue ?? point.e1rm;
}

export function getExerciseProgressSummary(snapshot, {
  exercises = [],
  since = null,
  until = null,
  programId = null,
  sessionProgramId = null,
  limit = 12,
  today = new Date()
} = {}) {
  const sinceDate = normalizeDateOnly(since);
  const untilDate = normalizeDateOnly(until);
  const sessionProgram = sessionProgramId ? String(sessionProgramId) : null;
  const exerciseFilter = progressExerciseFilter(snapshot, { exercises, programId });
  const byExercise = new Map();
  const sortedSessions = [...(snapshot.sessions ?? [])]
    .sort((lhs, rhs) => String(completionDateForSession(lhs)).localeCompare(String(completionDateForSession(rhs))));

  for (const session of sortedSessions) {
    const date = String(completionDateForSession(session) ?? '').slice(0, 10);
    if (sinceDate && date && date < sinceDate) continue;
    if (untilDate && date && date > untilDate) continue;
    if (sessionProgram && String(session.programId ?? '') !== sessionProgram) continue;
    for (const exercise of session.exercises ?? []) {
      const canonical = canonicalExerciseName(exercise.name);
      if (!exerciseFilter.has(canonical)) continue;
      const sets = completedWorkingSets(exercise.sets ?? [], exercise.volumeSemantics);
      if (sets.length === 0) continue;
      const list = byExercise.get(canonical) ?? [];
      list.push({ session, exercise, sets });
      byExercise.set(canonical, list);
    }
  }

  const allRows = [...byExercise.entries()].map(([canonical, entries]) => {
    const progressMetric = entries.every((entry) => isBodyweightExercise(entry.sets)) ? 'reps' : 'e1rm';
    const points = entries
      .map((entry) => progressPoint(entry.session, entry.exercise, entry.sets, progressMetric))
      .filter(Boolean);
    if (points.length === 0) return null;
    const first = points[0];
    const latest = points.at(-1);
    const best = points.reduce((winner, point) => progressPointValue(point) > progressPointValue(winner) ? point : winner, first);
    const meta = exerciseFilter.get(canonical);
    return {
      canonical,
      exerciseName: meta?.displayName ?? latest.exerciseName,
      muscleGroup: meta?.muscleGroup ?? null,
      sessionCount: points.length,
      setCount: points.reduce((sum, point) => sum + point.setCount, 0),
      first,
      best,
      latest,
      bestDeltaFromFirst: Number((progressPointValue(best) - progressPointValue(first)).toFixed(1)),
      latestDeltaFromFirst: Number((progressPointValue(latest) - progressPointValue(first)).toFixed(1)),
      latestDeltaFromBest: Number((progressPointValue(latest) - progressPointValue(best)).toFixed(1))
    };
  }).filter(Boolean).sort((lhs, rhs) => {
    return rhs.latestDeltaFromFirst - lhs.latestDeltaFromFirst
      || rhs.bestDeltaFromFirst - lhs.bestDeltaFromFirst
      || lhs.exerciseName.localeCompare(rhs.exerciseName);
  });
  const rows = allRows.slice(0, limit);

  const missingDataFlags = [];
  if (exerciseFilter.size === 0) missingDataFlags.push('no_exercise_scope');
  if (rows.length === 0) missingDataFlags.push('no_progress_history');

  return coachToolResult('get_exercise_progress_summary', {
    exercises: exercises.map((exercise) => exercise.canonical ?? canonicalExerciseName(exercise)),
    since: sinceDate,
    ...(untilDate ? { until: untilDate } : {}),
    programId,
    sessionProgramId: sessionProgram,
    limit,
    today: dateOnlyString(today)
  }, {
    rows,
    facts: {
      since: sinceDate,
      ...(untilDate ? { until: untilDate } : {}),
      exerciseScopeCount: exerciseFilter.size,
      rowCount: rows.length,
      totalRowCount: allRows.length,
      truncated: allRows.length > rows.length
    },
    sourceIds: uniqueArray(rows.flatMap((row) => [row.first.sessionId, row.best.sessionId, row.latest.sessionId]).filter(Boolean)),
    sourceTimestamp: latestSourceTimestampFromDates(rows.map((row) => row.latest.date)),
    missingDataFlags
  });
}

export function favoriteExercises(snapshot) {
  const preferences = snapshot.user?.exercisePreferences;
  if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences)) return [];
  return Object.entries(preferences).filter(([identity, preference]) =>
    identity && preference?.isFavorite === true && typeof preference.name === 'string' && preference.name.trim())
    .map(([identity, preference]) => ({ identity, name: preference.name.trim() }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

export function getTrainingProfile(snapshot, { since = null, today = new Date() } = {}) {
  const sinceDate = normalizeDateOnly(since);
  const program = resolveProgramForQuery(snapshot, null);
  const sessions = sortedSessionsNewestFirst(snapshot)
    .filter((session) => {
      if (!sinceDate) return true;
      const date = String(completionDateForSession(session) ?? '').slice(0, 10);
      return !date || date >= sinceDate;
    });
  const exerciseNameByCanonical = new Map();
  for (const session of sessions) {
    for (const exercise of session.exercises ?? []) {
      const canonical = canonicalExerciseName(exercise.name);
      if (!canonical || exerciseNameByCanonical.has(canonical)) continue;
      exerciseNameByCanonical.set(canonical, exercise.name);
    }
  }
  const exerciseNames = [...exerciseNameByCanonical.values()];
  const notes = sessions
    .flatMap((session) => [
      session.sessionNote ? {
        sessionId: session.id ?? null,
        date: String(completionDateForSession(session) ?? '').slice(0, 10),
        note: clippedUserNote(session.sessionNote)
      } : null
    ])
    .filter(Boolean)
    .slice(0, 5);

  return coachToolResult('get_training_profile', {
    since: sinceDate,
    today: dateOnlyString(today)
  }, {
    rows: notes,
    facts: {
      currentProgram: program ? {
        id: program.id ?? null,
        name: program.name ?? null,
        daysPerWeek: program.daysPerWeek ?? program.days?.length ?? null,
        equipmentTier: program.equipmentTier ?? null,
        currentWeek: currentProgramWeek(snapshot, program, today),
        currentDayIndex: program.currentDayIndex ?? null,
        completedCyclesCount: Number(program.completedCyclesCount ?? 0)
      } : null,
      trainingWeekdays: program?.trainingWeekdays ?? [],
      loggedSessionCount: sessions.length,
      trainedExerciseCount: exerciseNames.length,
      trainedExercises: exerciseNames.slice(0, 20),
      favoriteExercises: favoriteExercises(snapshot),
      progressiveOverloadPreference: progressiveOverloadPreference(snapshot),
      recentNotes: notes
    },
    sourceIds: uniqueArray([
      program?.id,
      ...sessions.slice(0, 10).map((session) => session.id)
    ].filter(Boolean)),
    sourceTimestamp: latestSourceTimestampFromDates(sessions.map((session) => completionDateForSession(session))),
    missingDataFlags: [
      ...(program ? [] : ['no_active_program']),
      ...(sessions.length > 0 ? [] : ['no_logged_sessions'])
    ]
  });
}

function compactRecordRow(row) {
  if (!row) return null;
  return {
    exercise: row.name ?? null,
    e1rm: round1(Number(row.e1rm ?? 0)),
    weight: Number(row.weight ?? 0),
    reps: Number(row.reps ?? 0),
    date: dateOnlyString(row.date),
    sessionId: row.sessionId ?? null
  };
}

function compactRecentRecord(record) {
  const base = compactRecordRow(record);
  if (!base) return null;
  return {
    ...base,
    ...(record.priorBest
      ? { priorBest: {
        e1rm: round1(Number(record.priorBest.e1rm ?? 0)),
        weight: Number(record.priorBest.weight ?? 0),
        reps: Number(record.priorBest.reps ?? 0),
        date: dateOnlyString(record.priorBest.date)
      } }
      : {}),
    delta: record.delta ?? null,
    deltaPct: record.deltaPct ?? null,
    kind: record.kind ?? null
  };
}

function compactSessionHighlights(row, limit = 2) {
  return (row.exercises ?? [])
    .map((exercise) => {
      const topSet = exercise.topSet ?? null;
      if (!topSet) return null;
      const weight = Number(topSet.weight ?? 0);
      const reps = Number(topSet.reps ?? 0);
      if (!(reps > 0)) return null;
      return {
        exercise: exercise.name ?? null,
        weight,
        reps,
        e1rm: weight > 0 ? round1(estimateE1RM(weight, reps)) : null
      };
    })
    .filter(Boolean)
    .slice(0, limit);
}

function compactSessionRow(row) {
  return {
    date: row.date ?? null,
    label: row.label ?? 'Workout',
    volume: Math.round(Number(row.volume ?? 0)),
    highlights: compactSessionHighlights(row)
  };
}

function compactReadinessFacts(readinessFacts, load) {
  const compact = {
    status: load?.status ?? null,
    loadReadiness: load?.readiness?.band ?? load?.readiness?.status ?? null,
    loadRatio: load?.readiness?.loadRatio ?? null,
    last7DayLoad: load?.last7Days?.totalLoad ?? null,
    last28DayLoad: load?.last28Days?.totalLoad ?? null,
    hrv: readinessFacts.latestHRV?.value ?? null,
    hrvDelta: readinessFacts.hrvDelta ?? null,
    restingHR: readinessFacts.latestRestingHR?.value ?? null,
    restingHRDelta: readinessFacts.restingHRDelta ?? null,
    sleepHrs: readinessFacts.latestSleep?.value ?? null,
    sleepDelta: readinessFacts.sleepDelta ?? null
  };
  const sleepStatus = readinessFacts.sleepStatus ?? 'missing';
  if (sleepStatus !== 'current') {
    compact.sleepStatus = sleepStatus;
    compact.sleepAgeDays = readinessFacts.latestSleepAgeDays ?? null;
  }
  return compact;
}

function compactPreferredName(snapshot) {
  const trimmed = String(snapshot?.user?.name ?? '').replace(/\s+/g, ' ').trim();
  return trimmed ? trimmed.slice(0, 80) : null;
}

export function getAthleteSnapshot(snapshot, { today = new Date(), windowDays = 35, exclude = [] } = {}) {
  const asOf = dateOnlyString(today);
  const boundedWindowDays = boundedInteger(windowDays, { defaultValue: 35, min: 1, max: 365 });
  const since = relativeDateString(asOf, -boundedWindowDays);
  const excluded = normalizeExcludeSet(exclude);
  const profile = getTrainingProfile(snapshot, { since, today: asOf });
  const preferredName = compactPreferredName(snapshot);
  const sourceIds = [...profile.sourceIds];
  const sourceTimestamps = [profile.sourceTimestamp];
  const missingDataFlags = [...profile.missingDataFlags];
  const facts = {
    asOf,
    windowDays: boundedWindowDays,
    healthAvailability: {
      bodyweight: { status: 'excluded' },
      recovery: { status: 'excluded' }
    },
    profile: {
      ...(preferredName ? { preferredName } : {}),
      ...(profile.facts.favoriteExercises.length ? { favoriteExercises: profile.facts.favoriteExercises } : {}),
      program: profile.facts.currentProgram?.name ?? null,
      programId: profile.facts.currentProgram?.id ?? null,
      daysPerWeek: profile.facts.currentProgram?.daysPerWeek ?? null,
      trainingWeekdays: profile.facts.trainingWeekdays ?? [],
      loggedSessionCount: profile.facts.loggedSessionCount ?? 0,
      trainedExerciseCount: profile.facts.trainedExerciseCount ?? 0,
      completedCycles: profile.facts.currentProgram?.completedCyclesCount ?? 0
    }
  };

  if (!excluded.has('score')) {
    const score = getIncrementScore(snapshot, { historyDays: Math.min(boundedWindowDays, 60) });
    // Gate on the score's own availability flag, not on whether facts is
    // non-empty. A real snapshot whose latest entry has a non-numeric score
    // comes back available:false with facts:{}, and an available snapshot
    // always carries available:true. Keying off Object.keys(facts) conflated
    // these two and could null out a legitimately scored athlete.
    facts.score = score.facts?.available === true ? {
      value: score.facts.score ?? null,
      band: score.facts.scoreBand ?? null,
      dayOverDayDelta: score.facts.dayOverDayDelta ?? null,
      positiveDrivers: score.facts.topPositiveDrivers ?? [],
      negativeDrivers: score.facts.topNegativeDrivers ?? []
    } : null;
    sourceIds.push(...score.sourceIds);
    sourceTimestamps.push(score.sourceTimestamp);
    missingDataFlags.push(...score.missingDataFlags);
  }

  if (!excluded.has('volume')) {
    const volume = getWeeklyVolume(snapshot, { today: asOf });
    facts.volume = {
      currentWeek: volume.facts.currentWeekVolume ?? 0,
      currentWeekSessions: volume.facts.currentWeekSessionCount ?? 0,
      previousWeek: volume.facts.previousWeekVolume ?? 0,
      previousWeekSessions: volume.facts.previousWeekSessionCount ?? 0,
      currentWeekIsPartial: volume.facts.currentWeekIsPartial ?? false,
      deltaPct: volume.facts.deltaPct ?? null
    };
    sourceIds.push(...volume.sourceIds);
    sourceTimestamps.push(volume.sourceTimestamp);
    missingDataFlags.push(...volume.missingDataFlags);
  }

  if (!excluded.has('muscleVolume')) {
    const trendWeeks = Math.max(2, Math.min(5, Math.round(boundedWindowDays / 7)));
    const muscleTrend = getMuscleVolumeTrend(snapshot, { today: asOf, weeks: trendWeeks });
    const currentWeek = muscleTrend.facts.currentWeek;
    facts.muscleVolume = {
      weekStarts: muscleTrend.facts.weekStarts,
      currentWeek: currentWeek
        ? {
            isPartial: currentWeek.isPartial === true
          }
        : null,
      muscles: (muscleTrend.facts.muscles ?? []).slice(0, 6).map((row) => ({
        muscle: row.muscle,
        weeklyVolume: row.weeklyVolume,
        latestSets: row.latestSets,
        latestSharePct: row.latestSharePct,
        deltaVsPriorAvgPct: row.deltaVsPriorAvgPct
      }))
    };
    sourceIds.push(...muscleTrend.sourceIds);
    sourceTimestamps.push(muscleTrend.sourceTimestamp);
    missingDataFlags.push(...muscleTrend.missingDataFlags);
  }

  if (!excluded.has('bodyweight')) {
    const bw = getBodyWeightSnapshot(snapshot, { recentDays: Math.max(boundedWindowDays, 30), today: asOf });
    facts.healthAvailability.bodyweight = {
      status: bw.facts.latestBodyWeightDate
        ? (bw.facts.latestReadingAgeDays > 7 ? 'stale' : 'available')
        : (bw.facts.profileWeightKg != null ? 'profile_only' : 'missing'),
      source: bw.facts.latestBodyWeightDate ? 'healthkit' : bw.facts.profileWeightKg != null ? 'profile' : null,
      latestDate: bw.facts.latestBodyWeightDate,
      ageDays: bw.facts.latestReadingAgeDays,
      readingCount: bw.facts.readingCount,
      average7DayStatus: bw.facts.average7DayBodyWeightKg == null ? 'insufficient_observations' : 'available',
      average30DayStatus: bw.facts.average30DayBodyWeightKg == null ? 'insufficient_observations' : 'available',
      missingDataFlags: bw.missingDataFlags
    };
    if (bw.facts?.latestBodyWeightKg != null) {
      facts.bodyweight = {
        latestKg: bw.facts.latestBodyWeightKg ?? null,
        latestDate: bw.facts.latestBodyWeightDate ?? null,
        trendKg: bw.facts.trendKg ?? null,
        trendDirection: bw.facts.trendDirection ?? null,
        avg7DayKg: bw.facts.average7DayBodyWeightKg ?? null,
        avg30DayKg: bw.facts.average30DayBodyWeightKg ?? null
      };
    }
    sourceIds.push(...bw.sourceIds);
    sourceTimestamps.push(bw.sourceTimestamp);
    missingDataFlags.push(...bw.missingDataFlags);
  }

  if (!excluded.has('recovery')) {
    const readiness = getReadinessSnapshot(snapshot, {
      recentDays: Math.min(boundedWindowDays, 60),
      today: asOf
    });
    const baselineTrendStatus = baseline => baseline?.status === 'insufficient'
      ? 'insufficient_observations' : baseline?.status ?? 'missing';
    facts.healthAvailability.recovery = {
      metrics: Object.fromEntries(Object.entries(readiness.facts.coverage ?? {}).map(([name, coverage]) => [name, {
        status: name === 'sleep_duration' && readiness.facts.sleepStatus === 'stale'
          ? 'stale' : coverage.status,
        observedDays: coverage.observedDays,
        latestDate: coverage.latestDate,
        ageDays: coverage.latestAgeDays,
        trendStatus: name === 'resting_heart_rate' ? baselineTrendStatus(readiness.facts.restingHRBaseline)
          : name === 'hrv' ? baselineTrendStatus(readiness.facts.hrvBaseline)
          : coverage.observedDays >= 2 ? 'available' : 'insufficient_observations'
      }])),
      missingDataFlags: readiness.missingDataFlags
    };
    const load = trainingLoad(snapshot, { asOf });
    facts.readiness = compactReadinessFacts(readiness.facts, load);
    sourceIds.push(...readiness.sourceIds);
    sourceTimestamps.push(readiness.sourceTimestamp, load?.asOf);
    missingDataFlags.push(...readiness.missingDataFlags);
  }

  if (!excluded.has('records')) {
    const records = getRecords(snapshot, { limit: 6, recentSince: since, today: asOf });
    facts.records = {
      topPRs: records.rows.map(compactRecordRow).filter(Boolean).slice(0, 6),
      recentRecords: (records.facts.recentRecords ?? []).map(compactRecentRecord).filter(Boolean).slice(0, 5)
    };
    sourceIds.push(...records.sourceIds);
    sourceTimestamps.push(records.sourceTimestamp);
    missingDataFlags.push(...records.missingDataFlags);
  }

  const recentSessions = getRecentSessions(snapshot, {
    limit: 4,
    today: asOf,
    recencyCutoffDays: boundedWindowDays,
    includeStale: false
  });
  facts.recentSessions = recentSessions.rows.map(compactSessionRow).slice(0, 4);
  sourceIds.push(...recentSessions.sourceIds);
  sourceTimestamps.push(recentSessions.sourceTimestamp);
  missingDataFlags.push(...recentSessions.missingDataFlags);

  if (!excluded.has('notes')) {
    facts.notes = (profile.facts.recentNotes ?? []).map((note) => ({
      date: note.date ?? null,
      text: note.note ?? ''
    })).slice(0, 5);
  }

  return coachToolResult('get_athlete_snapshot', {
    today: asOf,
    windowDays: boundedWindowDays,
    exclude: [...excluded]
  }, {
    rows: [],
    facts,
    sourceIds,
    sourceTimestamp: latestSourceTimestamp(sourceTimestamps),
    missingDataFlags
  });
}
