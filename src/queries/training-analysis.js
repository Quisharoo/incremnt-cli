import { normalizeMuscleLabel } from './internal/muscles.js';
import { analysisExerciseMetadata } from '../analysis-exercise-metadata.js';
import { canonicalExerciseName, exerciseLoadBasisKey } from './internal/exercise-identity.js';
import { completionDateForSession, dateOnlyString, dateOnlyUtcMs, isoDateOffset, normalizeDateOnly } from './internal/dates.js';
import { completedWorkingSets, round1, topCompletedSet } from './internal/sets.js';
import { preSessionPrescriptionForExercise } from './internal/session-processing.js';
import { boundedInteger, coachToolResult } from './internal/tool-result.js';

function weekStart(date) {
  const ms = dateOnlyUtcMs(date);
  const weekday = new Date(ms).getUTCDay() || 7;
  return isoDateOffset(date, 1 - weekday);
}

// Fixed-load rep performance is evidence, not a pooled strength score or a
// calibrated probability. Require three distinct sessions, expose the method,
// and disclose prescription/effort uncertainty rather than claiming stability.
function summarizeLift(group) {
  const exposures = [...group.exposures.values()].sort((a, b) => b.date.localeCompare(a.date) || String(a.sessionId).localeCompare(String(b.sessionId)));
  const anchor = exposures[0];
  const weightKg = topCompletedSet(anchor.sets).weight;
  const matching = exposures.flatMap(exposure => {
    const sets = exposure.sets.filter(set => set.weight === weightKg);
    if (!sets.length) return [];
    const best = [...sets].sort((a, b) => b.reps - a.reps)[0];
    return [{ date: exposure.date, sessionId: exposure.sessionId, reps: best.reps, rir: best.rir, prescription: exposure.prescription }];
  }).slice(0, 20).reverse();
  const baselineCount = Math.max(1, Math.floor(matching.length / 2));
  const mean = rows => rows.reduce((sum, row) => sum + row.reps, 0) / rows.length;
  const delta = matching.length >= 3 ? mean(matching.slice(baselineCount)) - mean(matching.slice(0, baselineCount)) : null;
  const prescriptions = matching.map(row => row.prescription);
  const prescriptionStatus = prescriptions.some(value => value == null) ? 'unknown'
    : new Set(prescriptions).size > 1 ? 'changed' : 'same_recorded_targets';
  const effortValues = matching.map(row => row.rir);
  const effortStatus = effortValues.some(value => value == null) ? 'unknown'
    : new Set(effortValues).size > 1 ? 'changed' : 'same_recorded_rir';
  const latest = matching.at(-1);
  const first = matching[0];
  return {
    canonical: group.canonical.slice(0, 120),
    exerciseName: String(group.exerciseName ?? '').slice(0, 120),
    loadBasisKey: group.key.slice(0, 180),
    movementPattern: group.metadata?.movementPattern ?? 'unknown',
    metric: group.metadata?.isTimeBased ? 'unsupported_time_based' : 'best_working_set_reps_at_fixed_recorded_load',
    workingWeightKg: weightKg,
    status: group.metadata?.isTimeBased ? 'not_comparable' : delta == null ? 'insufficient_observations'
      : delta >= 1 ? 'improving' : delta <= -1 ? 'declining' : 'flat',
    exposureCount: exposures.length,
    comparableCount: matching.length,
    excludedDifferentWeightCount: exposures.length - exposures.filter(exposure => exposure.sets.some(set => set.weight === weightKg)).length,
    sampledExposureLimit: 20,
    meanRepDelta: delta == null || group.metadata?.isTimeBased ? null : round1(delta),
    first: { date: first.date, sessionId: first.sessionId, reps: first.reps },
    latest: { date: latest.date, sessionId: latest.sessionId, reps: latest.reps },
    prescriptionStatus,
    effortStatus,
    interpretation: 'Fixed-load rep performance only; targets, effort, equipment and recovery may differ. Flat is not a diagnosed plateau.',
    sessionIds: matching.map(row => row.sessionId).filter(Boolean)
  };
}

export function getTrainingAnalysisSummary(snapshot, { today = new Date(), weeks = 8, limitExercises = 12 } = {}) {
  const asOf = dateOnlyString(today);
  const currentStart = weekStart(asOf);
  const boundedWeeks = boundedInteger(weeks, { defaultValue: 8, min: 2, max: 12 });
  const start = isoDateOffset(currentStart, -7 * boundedWeeks);
  const end = isoDateOffset(currentStart, -1);
  const weekly = Array.from({ length: boundedWeeks }, (_, index) => ({ weekStart: isoDateOffset(start, index * 7), sessionCount: 0, workingSets: 0 }));
  const weekByStart = new Map(weekly.map(row => [row.weekStart, row]));
  const groups = new Map();
  const movements = new Map();
  const muscles = new Map();
  const seenSessions = new Set();
  let currentWeekSessions = 0;
  let unclassifiedSets = 0;
  let invalidSetCount = 0;
  const sessions = [...(snapshot.sessions ?? [])].sort((a, b) => String(completionDateForSession(b) ?? '').localeCompare(String(completionDateForSession(a) ?? '')));
  for (const session of sessions) {
    const date = normalizeDateOnly(completionDateForSession(session));
    const dateMs = dateOnlyUtcMs(date);
    if (dateMs == null || new Date(dateMs).toISOString().slice(0, 10) !== date) continue;
    if (!date || date > asOf || date < start) continue;
    // A repeated synced ID is one workout. Missing IDs cannot be proven duplicates.
    const identity = session.id ?? session;
    if (seenSessions.has(identity)) continue;
    seenSessions.add(identity);
    if (date >= currentStart) { currentWeekSessions += 1; continue; }
    const week = weekByStart.get(weekStart(date));
    week.sessionCount += 1;
    const sessionGroups = new Map();
    for (const exercise of session.exercises ?? []) {
      const validSets = (exercise.sets ?? []).filter(set => {
        if (!set?.isComplete || set.isWarmup) return false;
        const valid = typeof set.weight === 'number' && Number.isFinite(set.weight) && set.weight >= 0
          && typeof set.reps === 'number' && Number.isFinite(set.reps) && set.reps > 0;
        if (!valid) invalidSetCount += 1;
        return valid;
      });
      const sets = completedWorkingSets(validSets, exercise.volumeSemantics).map((set, index) => ({ ...set, rir: typeof validSets[index].rir === 'number' && Number.isFinite(validSets[index].rir) ? validSets[index].rir : null }));
      if (!sets.length) continue;
      const canonical = canonicalExerciseName(exercise.name);
      const metadata = Object.hasOwn(analysisExerciseMetadata, canonical) ? analysisExerciseMetadata[canonical] : null;
      const pattern = metadata?.movementPattern ?? 'unknown';
      if (!metadata) unclassifiedSets += sets.length;
      week.workingSets += sets.length;
      const movement = movements.get(pattern) ?? { movementPattern: pattern, workingSets: 0, sessions: new Set(), weeks: new Set() };
      movement.workingSets += sets.length;
      movement.sessions.add(identity);
      movement.weeks.add(week.weekStart);
      movements.set(pattern, movement);
      const primary = normalizeMuscleLabel(exercise.muscleGroup ?? metadata?.primaryMuscle).key;
      const secondary = (exercise.secondary ?? exercise.secondaryMuscles ?? metadata?.secondaryMuscles ?? []).map(muscle => normalizeMuscleLabel(muscle).key);
      for (const [name, factor] of [[primary, 1], ...[...new Set(secondary)].filter(muscle => muscle !== primary).map(muscle => [muscle, 0.5])]) {
        muscles.set(name, (muscles.get(name) ?? 0) + sets.length * factor);
      }
      const repMultiplier = Math.max(1, Number(exercise.volumeSemantics?.repMultiplier) || 1);
      const key = `${exerciseLoadBasisKey(exercise)}|reps:${repMultiplier}`;
      const group = groups.get(key) ?? { key, canonical, exerciseName: exercise.name, metadata, exposures: new Map() };
      const prescription = preSessionPrescriptionForExercise(session, exercise.name);
      const recordedTargets = prescription?.plannedSets ?? null;
      const previous = sessionGroups.get(key);
      const exposure = previous ?? { date, sessionId: session.id ?? null, sets: [], prescription: recordedTargets };
      exposure.sets.push(...sets);
      if (exposure.prescription !== recordedTargets) exposure.prescription = null;
      sessionGroups.set(key, exposure);
      groups.set(key, group);
    }
    for (const [key, exposure] of sessionGroups) groups.get(key).exposures.set(identity, exposure);
  }
  const limit = boundedInteger(limitExercises, { defaultValue: 12, min: 1, max: 20 });
  const selected = [...groups.values()].sort((a, b) => b.exposures.size - a.exposures.size || a.key.localeCompare(b.key)).slice(0, limit);
  const rows = selected.map(summarizeLift);
  const midpoint = Math.floor(weekly.length / 2);
  const period = weeks => {
    const sessionCount = weeks.reduce((sum, week) => sum + week.sessionCount, 0);
    return { start: weeks[0].weekStart, end: isoDateOffset(weeks.at(-1).weekStart, 6), weekCount: weeks.length, sessionCount, averageSessionsPerWeek: round1(sessionCount / weeks.length), activeWeeks: weeks.filter(week => week.sessionCount > 0).length };
  };
  return coachToolResult('get_training_analysis_summary', { today: asOf, weeks: boundedWeeks, limitExercises: limit }, {
    rows,
    facts: {
      window: { start, end, partialWeeksExcluded: true },
      consistency: { metric: 'recorded_sessions_not_scheduled_adherence', weeks: weekly, previous: period(weekly.slice(0, midpoint)), recent: period(weekly.slice(midpoint)) },
      currentWeek: { start: currentStart, through: asOf, isPartial: true, sessionCount: currentWeekSessions, excludedFromTrends: true },
      movementCoverage: [...movements.values()].map(row => ({ movementPattern: row.movementPattern, workingSets: row.workingSets, sessionCount: row.sessions.size, activeWeeks: row.weeks.size })).sort((a, b) => b.workingSets - a.workingSets),
      muscleCoverage: [...muscles].map(([muscle, effectiveSets]) => ({ muscle, effectiveSets: round1(effectiveSets) })).sort((a, b) => b.effectiveSets - a.effectiveSets).slice(0, 30),
      unclassifiedWorkingSets: unclassifiedSets,
      invalidSetCount,
      exerciseGroupCount: groups.size,
      omittedExerciseGroups: Math.max(0, groups.size - limit),
      trendMethod: { minimumDistinctSessions: 3, sampleLimit: 20, method: 'recent_half_mean_reps_minus_prior_half_at_latest_working_load', directionThresholdReps: 1, confidence: 'not_calibrated', prescriptionComparability: 'recorded_targets_only_not_full_equipment_or_effort_equivalence' },
      notes: ['Coverage uses working sets: primary muscle 1, secondary muscle 0.5. It is not kilograms moved.', 'Different exercise variants and load bases remain separate. Family coverage is not a family strength score.', 'No historical schedule denominator, plateau diagnosis, note themes or health correlations are inferred.']
    },
    sourceIds: rows.flatMap(row => row.sessionIds),
    sourceTimestamp: rows.map(row => row.latest.date).sort().at(-1) ?? null,
    missingDataFlags: [...(groups.size ? [] : ['no_completed_working_sets_in_complete_weeks']), ...(unclassifiedSets ? ['some_movement_patterns_unknown'] : [])]
  });
}
