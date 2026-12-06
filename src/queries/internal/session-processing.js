// Session-processing primitives: note normalization, readiness/plan adaptation,
// per-session summary/PR/vitals extraction, and date-range/volume helpers.
//
// Shared across the sessions and programs domains (session summaries, cycle
// context, weekly volume), so they live in internal/ with no back-imports from
// domain modules. Depends only on other internal helpers and the external
// plan-comparison model.
import { computePlanComparison, toLegacyPlanComparison } from '../../plan-comparison.js';
import { completionDateForSession, sessionDateKey } from './dates.js';
import { canonicalExerciseName, exerciseLoadBasisKey } from './exercise-identity.js';
import { canonicalDailyHealthObservations } from './health-observations.js';
import { completedWorkingSets, estimateE1RM, trainingVolumeMetrics } from './sets.js';

export function normalizedNote(note) {
  if (typeof note !== 'string') return null;
  const trimmed = note.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function clippedUserNote(note, maxLength = 280) {
  const trimmed = normalizedNote(note);
  if (!trimmed) return null;
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength)}...` : trimmed;
}

export function noteSourceId(sessionId, exerciseName = null) {
  return [sessionId, exerciseName].filter(Boolean).join(':note:');
}

export function buildReadinessContext(session, exclude = new Set()) {
  const snap = session.readinessBandSnapshot;
  if (!snap) return null;

  const dominantSignal = snap.dominantSignal ?? null;
  const hideTrainingLoadDetails = exclude.has('trainingLoad') && dominantSignal === 'trainingLoad';
  const hideRecoveryDetails = exclude.has('recovery') && dominantSignal !== 'trainingLoad';
  const healthSignals = exclude.has('recovery') ? null : (session.readinessHealthSignals ?? null);

  return {
    band: snap.band,
    dominantSignal: hideTrainingLoadDetails || hideRecoveryDetails ? null : dominantSignal,
    adaptationApplied: snap.adaptationApplied,
    userOverrode: snap.userOverrode ?? false,
    tsbValue: hideTrainingLoadDetails || hideRecoveryDetails ? null : (snap.tsbValue ?? null),
    healthSignals
  };
}

export function reducePlannedSetWeight(set) {
  const weight = Number(set?.weight);
  if (!Number.isFinite(weight) || weight <= 0) return set;

  const reduced = Math.max(0, Math.floor((weight * 0.9) * 10) / 10);
  if (reduced === weight) return set;

  return { ...set, weight: reduced };
}

export function adaptPlannedExercisesForReadiness(plannedExercises, readinessContext) {
  if (!Array.isArray(plannedExercises) || plannedExercises.length === 0) return plannedExercises;
  if (!readinessContext?.adaptationApplied || readinessContext.userOverrode) return plannedExercises;

  const level = readinessContext.adaptationApplied;
  if (level !== 'reduceVolume' && level !== 'suggestRest') return plannedExercises;

  let didChange = false;
  const adaptedExercises = plannedExercises.map((exercise) => {
    const sourceSets = Array.isArray(exercise.targetSets)
      ? exercise.targetSets
      : (Array.isArray(exercise.sets) ? exercise.sets : []);
    if (sourceSets.length <= 2) return exercise;

    const adaptedSets = sourceSets
      .slice(0, -1)
      .map((set) => level === 'suggestRest' ? reducePlannedSetWeight(set) : set);

    if (Array.isArray(exercise.targetSets)) {
      didChange = true;
      return { ...exercise, targetSets: adaptedSets };
    }
    if (Array.isArray(exercise.sets)) {
      didChange = true;
      return { ...exercise, sets: adaptedSets };
    }
    return exercise;
  });

  return didChange ? adaptedExercises : plannedExercises;
}

// Thin adapter over the shared plan-comparison model. The canonical computation
// (working-set semantics, status, rollup) lives in plan-comparison.js so the AI
// coach, the eval, and the analytics ETL cannot drift; this maps it back to the
// legacy { skipped, added, setsComparison } shape the workout context consumes.
export function buildPlanComparison(session, plannedExercises, planMeta = {}) {
  const model = computePlanComparison(session, plannedExercises, {
    canonicalize: canonicalExerciseName,
    planSource: planMeta.planSource ?? null,
    readinessAdapted: planMeta.readinessAdapted ?? false
  });
  return toLegacyPlanComparison(model);
}

export function sessionSummary(session, context = {}) {
  const priorBest = context.priorBest ?? new Map();
  const snapshot = context.snapshot ?? null;
  const actualExercises = buildActualExercises(session);
  const completion = buildCompletionSnapshot(session);
  const prsAchieved = detectSessionPRs(session, priorBest);

  return {
    sessionId: session.id,
    sessionDate: completionDateForSession(session),
    programId: session.programId ?? null,
    programName: session.programName ?? null,
    dayName: session.dayName ?? null,
    programDayIndex: session.programDayIndex ?? null,
    totalVolume: completedSessionVolume(session),
    durationSeconds: session.summary?.durationSeconds ?? null,
    averageHeartRate: session.summary?.averageHeartRate ?? null,
    maxHeartRate: session.summary?.maxHeartRate ?? null,
    activeCalories: session.summary?.activeCalories ?? null,
    effortScore: session.summary?.effortScore ?? null,
    exerciseCount: (session.exercises ?? []).length,
    recommendations: session.recommendations ?? {},
    historicalContext: session.historicalContext ?? null,
    prescriptionSnapshot: session.prescriptionSnapshot ?? null,
    sessionNote: normalizedNote(session.sessionNote),
    aiCoachNotes: session.summary?.aiCoachNotes ?? null,
    aiCoachModel: session.summary?.aiCoachModel ?? null,
    actualExercises,
    completion,
    prsAchieved,
    vitalsSnapshot: sessionVitalsSnapshot(snapshot?.healthMetrics, sessionDateKey(session))
  };
}

export function sessionVitalsSnapshot(metrics, sessionDate) {
  if (!metrics || !sessionDate) return null;

  const end = sessionDate;
  const startDate = new Date(`${end}T00:00:00Z`);
  if (Number.isNaN(startDate.getTime())) return null;

  startDate.setUTCDate(startDate.getUTCDate() - 6);
  const start = startDate.toISOString().slice(0, 10);
  const round = (value) => Math.round(value * 10) / 10;

  const metricSnapshot = (entries) => {
    const values = canonicalDailyHealthObservations(entries, {
      asOf: end,
      isValid: (entry) => Number.isFinite(entry?.value),
      toRow: (entry, date) => ({ date, value: entry.value })
    }).filter((entry) => entry.date >= start);
    if (values.length === 0) return null;

    const latest = values.at(-1);
    const average = values.reduce((acc, entry) => acc + entry.value, 0) / values.length;
    return {
      latestValue: latest.value,
      averageValue: round(average),
      readings: values.length
    };
  };

  const sleepSnapshot = (entries) => {
    const values = canonicalDailyHealthObservations(entries, {
      asOf: end,
      isValid: (entry) => Number.isFinite(entry?.durationMins) && entry.durationMins >= 0,
      toRow: (entry, date) => ({ date, durationMins: entry.durationMins })
    }).filter((entry) => entry.date >= start);
    if (values.length === 0) return null;

    const latest = values.at(-1);
    const average = values.reduce((acc, entry) => acc + entry.durationMins, 0) / values.length;
    return {
      latestDurationMins: latest.durationMins,
      averageDurationMins: round(average),
      readings: values.length
    };
  };

  const vitals = {
    windowStartDate: start,
    windowEndDate: end,
    restingHR: metricSnapshot(metrics.restingHR),
    hrv: metricSnapshot(metrics.hrv),
    sleep: sleepSnapshot(metrics.sleep),
    respiratoryRate: metricSnapshot(metrics.respiratoryRate),
    bodyTemperature: metricSnapshot(metrics.bodyTemperature)
  };

  return [
    vitals.restingHR,
    vitals.hrv,
    vitals.sleep,
    vitals.respiratoryRate,
    vitals.bodyTemperature
  ].some(Boolean) ? vitals : null;
}

export function buildActualExercises(session) {
  return (session.exercises ?? []).map((exercise) => {
    const sets = (exercise.sets ?? []).map((set) => ({
      weight: Number(set.weight ?? 0),
      reps: Number(set.reps ?? 0),
      isComplete: Boolean(set.isComplete),
      isWarmup: Boolean(set.isWarmup)
    }));
    const actualVolume = trainingVolumeMetrics(sets, exercise.volumeSemantics).totalVolume;
    const topSetEffectiveValue = sets
      .filter((s) => s.isComplete && !s.isWarmup)
      .reduce((max, s) => Math.max(max, estimateE1RM(s.weight, s.reps)), 0) || null;
    return {
      exerciseName: exercise.name ?? null,
      exerciseSlug: exercise.exerciseSlug ?? null,
      muscleGroup: exercise.muscleGroup ?? null,
      completedSets: sets.filter((s) => s.isComplete),
      actualVolume,
      topSetEffectiveValue,
      rir: exercise.rir ?? null
    };
  });
}

export function buildCompletionSnapshot(session) {
  const prescription = session.prescriptionSnapshot;
  if (!prescription || !Array.isArray(prescription.exercises)) return null;

  const plannedSets = prescription.exercises.reduce(
    (acc, ex) => acc + (Array.isArray(ex.targetSets) ? ex.targetSets.length : 0),
    0
  );
  const completedSets = (session.exercises ?? []).reduce(
    (acc, ex) => acc + (ex.sets ?? []).filter((s) => s.isComplete).length,
    0
  );

  const completedByName = new Map();
  for (const exercise of session.exercises ?? []) {
    const key = canonicalExerciseName(exercise.name);
    const count = (exercise.sets ?? []).filter((s) => s.isComplete).length;
    completedByName.set(key, (completedByName.get(key) ?? 0) + count);
  }

  const skippedExercises = prescription.exercises
    .filter((ex) => (completedByName.get(canonicalExerciseName(ex.exerciseName)) ?? 0) === 0)
    .map((ex) => ex.exerciseName);
  const skippedSets = Math.max(0, plannedSets - completedSets);

  return {
    plannedSets,
    completedSets,
    skippedSets,
    skippedExercises,
    wasTruncated: skippedSets > 0 || skippedExercises.length > 0
  };
}

export function detectSessionPRs(session, priorBest) {
  const prs = [];
  for (const exercise of session.exercises ?? []) {
    const slug = exercise.exerciseSlug ?? canonicalExerciseName(exercise.name);
    if (!slug) continue;
    const loadBasisKey = exerciseLoadBasisKey(exercise);
    const completedSets = (exercise.sets ?? []).filter((s) => s.isComplete && !s.isWarmup);
    if (completedSets.length === 0) continue;

    let topSet = null;
    let topEV = 0;
    for (const set of completedSets) {
      const ev = estimateE1RM(set.weight, set.reps);
      if (ev > topEV) {
        topEV = ev;
        topSet = set;
      }
    }
    if (!topSet || topEV <= 0) continue;

    const prior = priorBest.get(loadBasisKey);
    if (prior === undefined) {
      prs.push({
        exerciseName: exercise.name ?? null,
        exerciseSlug: slug,
        weight: Number(topSet.weight ?? 0),
        reps: Number(topSet.reps ?? 0),
        effectiveValue: Math.round(topEV * 10) / 10,
        priorEffectiveValue: null,
        delta: null,
        isFirstAttempt: true
      });
    } else if (topEV > prior + 0.01) {
      prs.push({
        exerciseName: exercise.name ?? null,
        exerciseSlug: slug,
        weight: Number(topSet.weight ?? 0),
        reps: Number(topSet.reps ?? 0),
        effectiveValue: Math.round(topEV * 10) / 10,
        priorEffectiveValue: Math.round(prior * 10) / 10,
        delta: Math.round((topEV - prior) * 10) / 10,
        isFirstAttempt: false
      });
    }
  }
  return prs;
}

export function sortedSessionsNewestFirst(snapshot) {
  return (snapshot.sessions ?? [])
    .slice()
    .sort((a, b) => String(completionDateForSession(b)).localeCompare(String(completionDateForSession(a))));
}

export function completedSessionVolume(session) {
  if (Array.isArray(session?.exercises) && session.exercises.length > 0) {
    return session.exercises.reduce(
      (total, exercise) => total
        + trainingVolumeMetrics(exercise.sets ?? [], exercise.volumeSemantics).totalVolume,
      0
    );
  }
  return Number(session.summary?.totalVolume ?? session.volume ?? 0) || 0;
}

// The explicit month comparison uses equal calendar-day windows, including short months.
export function matchedMonthTrainingComparison(snapshot, question, today = new Date()) {
  const text = String(question ?? '');
  const shorthand = /\bcompare\s+this\s+month\s+(?:vs\.?|versus|with|to)\s+last\b/i.test(text);
  const explicitPeriods = /\bcompare\s+(?:my\s+)?(?:training|workouts|progress)\s+(?:so\s+far\s+)?this\s+month\b/i.test(text)
    && /\b(?:last|previous)\s+month\b/i.test(text)
    && /\b(?:compare|compared|comparison|versus|vs|same\s+number\s+of\s+days)\b/i.test(text);
  // Only whole-training summaries use this shortcut. Exercise, body-weight,
  // and full-month comparisons need their own evidence and must not be stolen.
  const otherScope = /\b(?:body\s*weight|weight\s+loss|bench|squat|deadlift|sleep|nutrition|cardio|full\s+month|whole\s+month)\b/i.test(text);
  if ((!shorthand && !explicitPeriods) || otherScope) return null;
  const anchor = new Date(today);
  if (!Number.isFinite(anchor.getTime())) return null;
  const day = Math.min(anchor.getUTCDate(), new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), 0)).getUTCDate());
  const period = (offset) => {
    const start = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() + offset, 1)).toISOString().slice(0, 10);
    const end = start.slice(0, 8) + String(day).padStart(2, '0');
    const sessions = (snapshot.sessions ?? []).filter(session => {
      const date = String(completionDateForSession(session) ?? '').slice(0, 10);
      return date >= start && date <= end;
    });
    return { start, end, sessionCount: sessions.length, volumeKg: Math.round(sessions.reduce((sum, session) => sum + completedSessionVolume(session), 0)) };
  };
  const current = period(0);
  const previous = period(-1);
  return { current, previous, volumeChangePercent: previous.volumeKg > 0 ? Math.round((current.volumeKg - previous.volumeKg) / previous.volumeKg * 1000) / 10 : null };
}

export function preSessionPrescriptionForExercise(session, exerciseName) {
  const canonical = canonicalExerciseName(exerciseName);
  if (!canonical) return null;
  const planned = (session.prescriptionSnapshot?.exercises ?? [])
    .find((exercise) => canonicalExerciseName(exercise.exerciseName ?? exercise.name) === canonical);
  const plannedSets = plannedSetGroups((planned?.targetSets ?? planned?.sets ?? []).map(set => ({
    ...set, reps: set.reps ?? planned?.targetReps, weight: set.weight ?? planned?.targetWeight
  })));
  if (!plannedSets) return null;
  return {
    dayTitle: session.prescriptionSnapshot?.dayTitle ?? session.dayName ?? null,
    plannedSets
  };
}

export function plannedSetGroups(sets = []) {
  if (sets.length === 0) return '';
  const groups = [];
  let run = 1;
  for (let i = 1; i <= sets.length; i++) {
    const prev = sets[i - 1];
    const curr = sets[i];
    if (curr && curr.weight === prev.weight && curr.reps === prev.reps && Boolean(curr.isWarmup) === Boolean(prev.isWarmup)) {
      run++;
    } else {
      const prefix = prev.isWarmup ? 'warmup ' : '';
      groups.push(`${prefix}${run}×${prev.reps ?? '?'}${Number(prev.weight) > 0 ? ` @ ${prev.weight}kg` : ''}`);
      run = 1;
    }
  }
  return groups.join(', ');
}

export function sessionsInDateRange(snapshot, startDate, endDate) {
  return (snapshot.sessions ?? []).filter((session) => {
    const completed = String(completionDateForSession(session) ?? '').slice(0, 10);
    return completed >= startDate && completed <= endDate;
  });
}

export function previousComparableExerciseSession(sortedSessions, currentSession, exercise) {
  const canonical = canonicalExerciseName(exercise?.name);
  if (!canonical) return null;
  const currentIndex = sortedSessions.findIndex((session) => session === currentSession || session.id === currentSession?.id);
  const olderSessions = sortedSessions.slice(currentIndex >= 0 ? currentIndex + 1 : 0);
  const candidates = olderSessions
    .map((session) => {
      const matchedExercise = (session.exercises ?? []).find((candidate) => canonicalExerciseName(candidate.name) === canonical);
      if (!matchedExercise) return null;
      const sets = completedWorkingSets(matchedExercise.sets ?? [], matchedExercise.volumeSemantics);
      if (sets.length === 0) return null;
      return {
        sessionId: session.id ?? null,
        date: String(completionDateForSession(session) ?? '').slice(0, 10),
        label: session.dayName ?? session.programName ?? 'Workout',
        sameSessionLabel: Boolean(currentSession?.dayName && session.dayName === currentSession.dayName),
        sets
      };
    })
    .filter(Boolean);

  return candidates.find((candidate) => candidate.sameSessionLabel) ?? candidates[0] ?? null;
}
