import {
  applyNextTimeChange, describeNextTimeChange, nextTimeChangeUsedBy, pendingNextTimeChange, savedPrescriptionExerciseIds
} from './next-time-changes.js';
import { computePlanComparison, resolvePlannedExercises } from '../plan-comparison.js';
import {
  canonicalExerciseName,
  exerciseLoadBasisKey,
  databaseExerciseNames,
  formatRecommendation,
  publicRecommendationResolution,
  normalizeExerciseName,
  recommendationForExercise
} from './internal/exercise-identity.js';
import {
  completionDateForSession,
  dateOnlyString,
  dateOnlyUtcMs,
  latestSourceTimestampFromDates,
  recencyFields,
  relativeDateString,
  startOfCurrentIsoWeek
} from './internal/dates.js';
import {
  compareTopSets,
  completedWorkingSets,
  estimateE1RM,
  topCompletedSet,
  warmupSetCount
} from './internal/sets.js';
import {
  appendExcludeNote,
  buildExcludeNote,
  coachToolResult,
  uniqueArray
} from './internal/tool-result.js';
import {
  benchBlockHasEnded,
  deriveRecoveryOutcome,
  resolveProgramForQuery
} from './internal/program-resolution.js';
import { rankPrioritySignals } from './internal/signals.js';
import {
  adaptPlannedExercisesForReadiness,
  buildPlanComparison,
  buildReadinessContext,
  clippedUserNote,
  completedSessionVolume,
  noteSourceId,
  normalizedNote,
  plannedSetGroups,
  preSessionPrescriptionForExercise,
  previousComparableExerciseSession,
  sessionSummary,
  sortedSessionsNewestFirst
} from './internal/session-processing.js';
import {
  formatScheduleLine,
  resolveProgramSchedule
} from './internal/schedule.js';
import { workoutCalendarPlacements } from './internal/workout-calendar.js';
import { appendHealthMetricsContext } from './health.js';

/** Returns true if every completed set has weight === 0 (bodyweight exercise). */
function isBodyweightExercise(sets) {
  const complete = (sets ?? []).filter((s) => s.isComplete !== false);
  return complete.length > 0 && complete.every((s) => Number(s.weight) === 0);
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

function sessionHistoryWithPriorBests(snapshot) {
  const sessions = snapshot.sessions ?? [];
  const chronological = [...sessions].sort(
    (lhs, rhs) => String(completionDateForSession(lhs)).localeCompare(String(completionDateForSession(rhs)))
  );

  // priorBestBySession[sessionId] -> Map<loadBasis, bestEffectiveValue>
  // seen in strictly earlier sessions.
  const priorBestBySession = new Map();
  const runningBest = new Map();
  for (const session of chronological) {
    priorBestBySession.set(session.id, new Map(runningBest));
    for (const exercise of session.exercises ?? []) {
      const slug = exercise.exerciseSlug ?? canonicalExerciseName(exercise.name);
      if (!slug) continue;
      const loadBasisKey = exerciseLoadBasisKey(exercise);
      for (const set of exercise.sets ?? []) {
        if (!set.isComplete || set.isWarmup) continue;
        const ev = estimateE1RM(set.weight, set.reps);
        if (ev > 0) {
          runningBest.set(loadBasisKey, Math.max(runningBest.get(loadBasisKey) ?? 0, ev));
        }
      }
    }
  }

  return { chronological, priorBestBySession };
}

export function sessionInsights(snapshot, limit) {
  const { chronological, priorBestBySession } = sessionHistoryWithPriorBests(snapshot);
  return [...chronological]
    .reverse()
    .slice(0, limit)
    .map((session) => sessionSummary(session, {
      priorBest: priorBestBySession.get(session.id) ?? new Map(),
      snapshot
    }));
}

export function exerciseHistory(snapshot, exerciseName) {
  const searchNames = new Set(databaseExerciseNames(exerciseName));
  const sessions = [...(snapshot.sessions ?? [])]
    .sort((lhs, rhs) => String(completionDateForSession(lhs)).localeCompare(String(completionDateForSession(rhs))));

  return sessions.flatMap((session) =>
    (session.exercises ?? []).flatMap((exercise) => {
      if (!searchNames.has(normalizeExerciseName(exercise.name))) {
        return [];
      }

      return (exercise.sets ?? [])
        .filter((set) => set.isComplete)
        .map((set) => ({
          sessionId: session.id,
          sessionDate: completionDateForSession(session),
          exerciseName: exercise.name,
          muscleGroup: exercise.muscleGroup,
          weight: set.weight,
          reps: set.reps,
          estimatedOneRM: Number(set.weight) * (1 + Number(set.reps) / 30),
          exerciseNote: normalizedNote(exercise.note),
          sessionNote: normalizedNote(session.sessionNote),
          rir: exercise.rir ?? null,
          recommendation: recommendationForExercise(session.recommendations, exercise.name),
          historicalContext: session.historicalContext ?? null,
          volumeSemantics: exercise.volumeSemantics ?? null
        }));
    })
  );
}


function activeProgram(snapshot) {
  return resolveProgramForQuery(snapshot, null);
}


export function findSession(snapshot, sessionId) {
  return (snapshot.sessions ?? []).find((session) => session.id === sessionId) ?? null;
}

export function sessionDetails(snapshot, sessionId) {
  const session = findSession(snapshot, sessionId);
  if (!session) return null;

  const { priorBestBySession } = sessionHistoryWithPriorBests(snapshot);
  const summary = sessionSummary(session, { snapshot, priorBest: priorBestBySession.get(session.id) });
  summary.exercises = (session.exercises ?? []).map((exercise) => ({
    name: exercise.name,
    canonical: canonicalExerciseName(exercise.name),
    muscleGroup: exercise.muscleGroup ?? null,
    swappedFrom: exercise.swappedFrom ?? null,
    note: normalizedNote(exercise.note),
    rir: exercise.rir ?? null,
    warmupSetCount: warmupSetCount(exercise.sets ?? []),
    workingSetCount: completedWorkingSets(exercise.sets ?? [], exercise.volumeSemantics).length,
    preSessionPrescription: preSessionPrescriptionForExercise(session, exercise.name),
    recommendation: recommendationForExercise(session.recommendations, exercise.name),
    sets: (exercise.sets ?? []).filter((s) => s.isComplete).map((s) => ({
      weight: s.weight ?? null,
      reps: s.reps ?? null,
      rpe: s.rpe ?? null,
      rir: s.rir ?? null,
      isWarmup: s.isWarmup === true,
      ...(s.durationSeconds != null ? { durationSeconds: s.durationSeconds } : {}),
      ...(s.targetDurationSeconds != null ? { targetDurationSeconds: s.targetDurationSeconds } : {})
    }))
  }));
  summary.sessionNote = normalizedNote(session.sessionNote);
  return summary;
}

export function plannedVsActual(snapshot, sessionId) {
  const session = findSession(snapshot, sessionId);
  if (!session) {
    return null;
  }

  const resolvedPlan = resolvePlannedExercises(session, snapshot);
  const { planSource } = resolvedPlan;
  // A next-time change the workout started from was part of its plan. A recorded
  // prescription already includes it; the plan-day fallback applies it here.
  const used = nextTimeChangeUsedBy(snapshot, session);
  const plannedExercises = used && planSource === 'programDay'
    ? applyNextTimeChange(used.day, used.change).exercises : resolvedPlan.plannedExercises;
  // Legacy per-exercise fields stay prescription-derived (real weights/reps).
  // The program-day fallback's plan is count-based (template sets often carry
  // placeholder weights), so it is exposed only through the safe `comparison`
  // model below, never mixed into the weight-bearing `plannedSets` field.
  const prescriptionByExercise = new Map(
    (session.prescriptionSnapshot?.exercises ?? []).map((exercise) => [canonicalExerciseName(exercise.exerciseName), exercise])
  );

  return {
    sessionId: session.id,
    sessionDate: completionDateForSession(session),
    dayTitle: session.prescriptionSnapshot?.dayTitle ?? session.dayName ?? null,
    planSource,
    ...(used ? { nextTimeChange: describeNextTimeChange(used.day, used.change) } : {}),
    exercises: (session.exercises ?? []).map((exercise) => {
      const planned = prescriptionByExercise.get(canonicalExerciseName(exercise.name));
      return {
        exerciseName: exercise.name,
        muscleGroup: exercise.muscleGroup,
        swappedFrom: exercise.swappedFrom ?? null,
        supersetGroupId: exercise.supersetGroupId ?? planned?.supersetGroupId ?? null,
        supersetOrder: exercise.supersetOrder ?? planned?.supersetOrder ?? null,
        plannedSets: (planned?.targetSets ?? []).map(set => ({
          ...set, reps: set.reps ?? planned?.targetReps, weight: set.weight ?? planned?.targetWeight
        })),
        actualSets: (exercise.sets ?? []).filter((set) => set.isComplete),
        plannedRir: planned?.rir ?? null,
        actualRir: exercise.rir ?? null
      };
    }),
    // Additive consolidated view: the canonical working-set model (status,
    // working/total counts, completion ratios, rollup) shared with the coach.
    // Null for sessions with no resolvable plan (planSource 'none').
    comparison: computePlanComparison(session, plannedExercises, {
      canonicalize: canonicalExerciseName,
      planSource
    })
  };
}

export function whyDidThisChange(snapshot, sessionId) {
  const session = findSession(snapshot, sessionId);
  if (!session) {
    return null;
  }

  const used = nextTimeChangeUsedBy(snapshot, session);
  return {
    sessionId: session.id,
    sessionDate: completionDateForSession(session),
    // The one-time change this workout started from, when it used one.
    ...(used ? { nextTimeChange: describeNextTimeChange(used.day, used.change) } : {}),
    programWeekNumber: session.historicalContext?.programWeekNumber ?? null,
    programProgressionType: session.historicalContext?.programProgressionType ?? null,
    sessionIntent: session.historicalContext?.sessionIntent ?? null,
    latestAdaptationActionRawValue: session.historicalContext?.latestAdaptationActionRawValue ?? null,
    latestAdaptationSummary: session.historicalContext?.latestAdaptationSummary ?? null,
    effortScore: session.summary?.effortScore ?? null,
    averageHeartRate: session.summary?.averageHeartRate ?? null,
    maxHeartRate: session.summary?.maxHeartRate ?? null,
    recommendations: session.recommendations ?? {}
  };
}

export function workoutSummaryContext(snapshot, sessionId, { exclude = new Set() } = {}) {
  const sessions = snapshot.sessions ?? [];
  const session = sessions.find((s) => s.id === sessionId);
  if (!session) return null;
  const sortedSessions = sortedSessionsNewestFirst(snapshot);

  const today = new Date();
  const sessionDate = completionDateForSession(session);
  const dayName = session.dayName ?? 'Session';
  const earlierSessions = sessions
    .filter((s) => s.id !== sessionId && String(completionDateForSession(s)) < String(sessionDate))
    .sort((a, b) => String(completionDateForSession(b)).localeCompare(String(completionDateForSession(a))));
  const previousSession = earlierSessions[0] ?? null;
  const currentProgramLabel = session.programName ?? (session.programId ? 'Unnamed program' : null);
  const previousProgramLabel = previousSession?.programName ?? (previousSession?.programId ? 'Unnamed program' : null);
  const currentProgramKey = session.programId ?? currentProgramLabel;
  const previousProgramKey = previousSession ? (previousSession.programId ?? previousProgramLabel) : null;
  const programChange = previousSession && currentProgramKey !== previousProgramKey
    ? {
        previousSessionDate: completionDateForSession(previousSession),
        previousProgramName: previousProgramLabel,
        previousDayName: previousSession.dayName ?? 'Session',
        currentProgramName: currentProgramLabel,
        currentDayName: dayName
      }
    : null;

  // Build exercise details
  const exercises = (session.exercises ?? []).map((exercise) => {
    const completeSets = completedWorkingSets(exercise.sets ?? [], exercise.volumeSemantics);
    const bw = completeSets.length > 0 && completeSets.every((set) => Number(set.weight) === 0);
    const topSet = completeSets.length > 0
      ? bw
        // Bodyweight: best set is highest reps
        ? completeSets.reduce((best, s) =>
            Number(s.reps) > Number(best.reps) ? s : best)
        // Weighted: best set by e1RM
        : completeSets.reduce((best, s) => {
            const score = Number(s.weight) * (1 + Number(s.reps) / 30);
            const bestScore = Number(best.weight) * (1 + Number(best.reps) / 30);
            return score > bestScore ? s : best;
          })
      : null;

    return {
      exerciseName: exercise.name,
      muscleGroup: exercise.muscleGroup ?? null,
      completedSets: completeSets.length,
      isBodyweight: bw,
      note: normalizedNote(exercise.note),
      topSet: topSet ? { weight: topSet.weight, reps: topSet.reps } : null,
      allSets: completeSets.map((s) => ({ weight: Number(s.weight), reps: Number(s.reps) })),
      recommendation: formatRecommendation(recommendationForExercise(session.recommendations, exercise.name)),
      previousComparableSession: previousComparableExerciseSession(sortedSessions, session, exercise)
    };
  });

  const exerciseNotes = exercises
    .filter((exercise) => exercise.note)
    .map((exercise) => ({
      exerciseName: exercise.exerciseName,
      note: exercise.note
    }));

  // Find recent sessions with same dayName for comparison (up to 3, excluding current).
  // Match across programs so context survives program switches.
  const recentComparisons = sessions
    .filter(
      (s) =>
        s.id !== sessionId &&
        s.dayName === dayName
    )
    .sort((a, b) => String(completionDateForSession(b)).localeCompare(String(completionDateForSession(a))))
    .slice(0, 3)
    .map((s) => ({
      date: completionDateForSession(s),
      totalVolume: completedSessionVolume(s),
      effortScore: s.summary?.effortScore ?? null,
      programName: s.programName ?? null
    }));

  // Count prior sessions per exercise and track best e1RM scores + best reps per weight
  const priorBests = new Map();
  const priorBestBWReps = new Map(); // key -> best reps for bodyweight exercises
  const exerciseSessionCounts = new Map();
  const priorBestReps = new Map(); // key -> Map(weight -> bestReps)
  const exerciseRecentWeights = new Map(); // key -> [{date, topWeight}], last 3 sessions
  for (const s of sessions) {
    if (s.id === sessionId) continue;
    const sDate = String(completionDateForSession(s));
    const currentDate = String(sessionDate);
    if (sDate >= currentDate) continue;

    for (const exercise of s.exercises ?? []) {
      const key = canonicalExerciseName(exercise.name);
      exerciseSessionCounts.set(key, (exerciseSessionCounts.get(key) ?? 0) + 1);
      if (!priorBestReps.has(key)) priorBestReps.set(key, new Map());
      const repsMap = priorBestReps.get(key);
      for (const set of exercise.sets ?? []) {
        if (!set.isComplete) continue;
        const w = Number(set.weight);
        const r = Number(set.reps);
        if (w === 0) {
          // Bodyweight: track best reps
          const currentBW = priorBestBWReps.get(key) ?? 0;
          if (r > currentBW) priorBestBWReps.set(key, r);
        } else {
          const score = w * (1 + r / 30);
          const current = priorBests.get(key);
          if (!current || score > current) priorBests.set(key, score);
        }
        // Track best reps achieved at this exact weight
        const currentBest = repsMap.get(w);
        if (!currentBest || r > currentBest) repsMap.set(w, r);
      }
      // Track per-session top weight for recent weight history (non-bodyweight only)
      const exerciseCompleteSets = (exercise.sets ?? []).filter((s) => s.isComplete);
      const maxWeight = exerciseCompleteSets.reduce((max, s) => Math.max(max, Number(s.weight)), 0);
      if (maxWeight > 0) {
        if (!exerciseRecentWeights.has(key)) exerciseRecentWeights.set(key, []);
        const history = exerciseRecentWeights.get(key);
        if (!history.find((h) => h.date === sDate)) {
          history.push({ date: sDate, topWeight: maxWeight });
        }
      }
    }
  }

  // Sort recent weight histories by date descending, keep last 3 sessions
  for (const [, history] of exerciseRecentWeights) {
    history.sort((a, b) => b.date.localeCompare(a.date));
    if (history.length > 3) history.length = 3;
  }

  // Attach prior session count and recent weights to each exercise
  for (const ex of exercises) {
    const key = canonicalExerciseName(ex.exerciseName);
    ex.priorSessions = exerciseSessionCounts.get(key) ?? 0;
    if (!ex.isBodyweight) {
      ex.recentWeights = exerciseRecentWeights.get(key) ?? [];
    }
  }

  // Detect PRs — skip first-time exercises (every set is trivially a "PR")
  const prs = [];
  const bwPrs = [];
  for (const exercise of session.exercises ?? []) {
    const key = canonicalExerciseName(exercise.name);
    const bw = isBodyweightExercise(exercise.sets);
    if (bw) {
      // Bodyweight PR: most reps in a set
      if (!priorBestBWReps.has(key)) continue;
      for (const set of exercise.sets ?? []) {
        if (!set.isComplete) continue;
        const r = Number(set.reps);
        const prior = priorBestBWReps.get(key);
        if (r > prior) {
          bwPrs.push({ exerciseName: exercise.name, reps: r, previousBest: prior });
          priorBestBWReps.set(key, r);
        }
      }
    } else {
      if (!priorBests.has(key)) continue;
      for (const set of exercise.sets ?? []) {
        if (!set.isComplete) continue;
        const score = Number(set.weight) * (1 + Number(set.reps) / 30);
        const prior = priorBests.get(key);
        if (score > prior) {
          prs.push({
            exerciseName: exercise.name,
            weight: set.weight,
            reps: set.reps,
            estimatedOneRM: Math.round(score * 10) / 10
          });
          priorBests.set(key, score);
        }
      }
    }
  }

  // Detect rep PRs — most reps at this weight or higher, only for exercises with prior history
  const repPrs = [];
  for (const exercise of session.exercises ?? []) {
    const key = canonicalExerciseName(exercise.name);
    const repsMap = priorBestReps.get(key);
    if (!repsMap || repsMap.size === 0) continue;
    for (const set of exercise.sets ?? []) {
      if (!set.isComplete) continue;
      const w = Number(set.weight);
      const r = Number(set.reps);
      // Check if this is the most reps at this weight or any weight >= this weight
      let isRepPR = true;
      for (const [priorWeight, priorReps] of repsMap) {
        if (priorWeight >= w && priorReps >= r) {
          isRepPR = false;
          break;
        }
      }
      if (isRepPR) {
        repPrs.push({
          exerciseName: exercise.name,
          weight: set.weight,
          reps: set.reps
        });
        // Update the map so subsequent sets in same session don't double-count
        const currentBest = repsMap.get(w);
        if (!currentBest || r > currentBest) repsMap.set(w, r);
      }
    }
  }

  const readinessContext = buildReadinessContext(session, exclude);

  // Resolve planned exercise list via the shared resolver (prescriptionSnapshot →
  // program day → none) so the coach and the MCP tool agree on what was planned.
  const { plannedExercises: resolvedPlanned, planSource } = resolvePlannedExercises(session, snapshot, { dayName });
  // adaptPlannedExercisesForReadiness returns the same reference when it makes no
  // change and a new array when the readiness gate fires, so identity tells us
  // whether the plan was adapted.
  const plannedExerciseList = adaptPlannedExercisesForReadiness(resolvedPlanned, readinessContext);
  const readinessAdapted = plannedExerciseList !== resolvedPlanned;

  // Plan comparison
  const planComparison = plannedExerciseList.length > 0
    ? buildPlanComparison(session, plannedExerciseList, { planSource, readinessAdapted })
    : undefined;

  // Attach the full prescription to each exercise. A single first-set target
  // hides descending rep schemes and is not enough to judge the logged work.
  if (plannedExerciseList.length > 0) {
    const plannedByName = new Map(
      plannedExerciseList.map((ex) => [canonicalExerciseName(ex.exerciseName ?? ex.name), ex])
    );
    for (const ex of exercises) {
      const planned = plannedByName.get(canonicalExerciseName(ex.exerciseName));
      if (!planned) continue;
      const sets = planned.targetSets ?? planned.sets ?? [];
      ex.plannedSets = plannedSetGroups(sets);
    }
  }

  const isAdhoc = !session.programId;

  // Include cardio from the 3 days before this session — only the immediately preceding
  // window has meaningful acute recovery relevance.
  const sessionDateStr = String(sessionDate);
  const sessionCalendarDate = sessionDateStr.slice(0, 10);
  const threeDaysBefore = new Date(new Date(sessionDateStr).getTime() - 3 * 24 * 60 * 60 * 1000)
    .toISOString().slice(0, 10);
  const nearbyCardio = exclude.has('otherWorkouts') ? [] : (snapshot.healthMetrics?.otherWorkouts ?? [])
    .filter((w) => w.date >= threeDaysBefore && w.date <= sessionCalendarDate);

  const restingHROnDay = exclude.has('recovery') ? null : (snapshot.healthMetrics?.restingHR ?? [])
    .find((m) => m.date === sessionCalendarDate);
  const hrvOnDay = exclude.has('recovery') ? null : (snapshot.healthMetrics?.hrv ?? [])
    .find((m) => m.date === sessionCalendarDate);
  const sleepNight = exclude.has('recovery') ? null : (snapshot.healthMetrics?.sleep ?? [])
    .find((m) => m.date === sessionCalendarDate);

  // 14-day baselines for contextualising session-day vitals
  const fourteenDaysBefore = new Date(new Date(sessionDateStr).getTime() - 14 * 24 * 60 * 60 * 1000)
    .toISOString().slice(0, 10);
  const recentHRVReadings = exclude.has('recovery') ? [] : (snapshot.healthMetrics?.hrv ?? [])
    .filter((m) => m.date >= fourteenDaysBefore && m.date < sessionDateStr);
  const hrvBaseline = recentHRVReadings.length >= 3
    ? Math.round(recentHRVReadings.reduce((s, m) => s + m.value, 0) / recentHRVReadings.length)
    : null;
  const recentRestingHRReadings = exclude.has('recovery') ? [] : (snapshot.healthMetrics?.restingHR ?? [])
    .filter((m) => m.date >= fourteenDaysBefore && m.date < sessionDateStr);
  const restingHRBaseline = recentRestingHRReadings.length >= 3
    ? Math.round(recentRestingHRReadings.reduce((s, m) => s + m.value, 0) / recentRestingHRReadings.length)
    : null;

  const vo2MaxRecent = exclude.has('recovery') ? [] : (snapshot.healthMetrics?.vo2Max ?? [])
    .filter((m) => m.date >= threeDaysBefore && m.date <= sessionCalendarDate);
  const vo2MaxLatest = vo2MaxRecent.length > 0
    ? Math.round(vo2MaxRecent.at(-1).value * 10) / 10
    : null;
  const sevenDaysBefore = new Date(new Date(sessionDateStr).getTime() - 7 * 24 * 60 * 60 * 1000)
    .toISOString().slice(0, 10);
  const recentBodyWeight = exclude.has('bodyWeight') ? null : (snapshot.healthMetrics?.bodyWeight ?? [])
    .filter((m) => m.date >= sevenDaysBefore && m.date <= sessionCalendarDate)
    .sort((a, b) => b.date.localeCompare(a.date))[0] ?? null;
  const bodyWeightKg = recentBodyWeight
    ? Math.round(recentBodyWeight.value * 10) / 10
    : null;

  const isFirstWorkout = earlierSessions.length === 0;

  // Phase awareness from historicalContext
  const programWeekNumber = session.historicalContext?.programWeekNumber ?? null;
  const programProgressionType = session.historicalContext?.programProgressionType ?? null;
  const sessionIntent = session.historicalContext?.sessionIntent ?? null;

  // Consistency: how many sessions this program week
  const sessionsThisWeek = programWeekNumber && session.programId
    ? sessions.filter(s =>
        s.programId === session.programId &&
        s.historicalContext?.programWeekNumber === programWeekNumber
      ).length
    : null;

  // Next session info
  let nextSession = null;
  if (session.programId) {
    const program = (snapshot.programs ?? []).find(p => p.id === session.programId);
    if (program && !benchBlockHasEnded(snapshot, program.id, today)) {
      const currentDayIndex = program.currentDayIndex ?? 0;
      const nextDayTitle = (program.days ?? [])[currentDayIndex]?.title ?? null;
      const nextExercises = ((program.days ?? [])[currentDayIndex]?.exercises ?? [])
        .map(ex => ex.exerciseName ?? ex.name)
        .filter(Boolean);
      const schedule = resolveProgramSchedule(program, today, snapshot);
      if (nextDayTitle) {
        nextSession = {
          dayTitle: nextDayTitle,
          weekday: schedule?.scheduledWeekdayName ?? null,
          exerciseNames: nextExercises,
          state: schedule?.state ?? null,
          scheduledOn: schedule?.scheduledOn ?? null,
          nextScheduledSession: schedule?.nextScheduledSession ?? null
        };
      }
    }
  }

  const result = {
    sessionDate,
    completedAt: session.completedAt ?? null,
    dayName,
    programName: session.programName ?? null,
    isAdhoc,
    isFirstWorkout,
    programWeekNumber,
    programProgressionType,
    sessionIntent,
    sessionsThisWeek,
    nextSession,
    sessionNote: normalizedNote(session.sessionNote),
    exerciseNotes,
    totalVolume: completedSessionVolume(session),
    effortScore: session.summary?.effortScore ?? null,
    exercises,
    recentComparisons,
    prs,
    bwPrs: bwPrs.length > 0 ? bwPrs : [],
    repPrs: repPrs.length > 0 ? repPrs : [],
    nearbyCardio: nearbyCardio.length > 0 ? nearbyCardio : null,
    restingHROnDay: restingHROnDay?.value ?? null,
    restingHRBaseline,
    hrvOnDay: hrvOnDay?.value ?? null,
    hrvBaseline,
    vo2MaxLatest,
    sleepNight: sleepNight ?? null,
    bodyWeightKg,
    readiness: readinessContext
  };
  if (programChange) result.programChange = programChange;
  if (planComparison) result.planComparison = planComparison;

  // Include recent week skips from the program's adaptation events
  if (session.programId) {
    const program = (snapshot.programs ?? []).find(p => p.id === session.programId);
    const skips = (program?.adaptationEvents ?? [])
      .filter(e => e.actionRawValue === 'skipToNextWeek');
    if (skips.length > 0) {
      result.recentWeekSkips = skips.length;
      result.lastWeekSkip = skips[0].details ?? skips[0].summary ?? null;
    }
  }

  const workoutSignals = [];
  if (planComparison) {
    const incompleteSetExercises = planComparison.setsComparison
      .filter((sc) => sc.completed < sc.planned)
      .map((sc) => sc.exercise);
    if (planComparison.skipped.length > 0 || planComparison.added.length > 0 || incompleteSetExercises.length > 0) {
      const deviationCount = planComparison.skipped.length + planComparison.added.length + incompleteSetExercises.length;
      workoutSignals.push({
        id: 'plan-deviation',
        category: 'execution',
        summary: `Plan deviations: ${deviationCount}`,
        detail: [
          planComparison.skipped.length > 0 ? `skipped ${planComparison.skipped.join(', ')}` : null,
          planComparison.added.length > 0 ? `added ${planComparison.added.join(', ')}` : null,
          incompleteSetExercises.length > 0 ? `under-completed sets on ${incompleteSetExercises.join(', ')}` : null
        ].filter(Boolean).join('; '),
        impact: Math.min(10, 5 + deviationCount),
        confidence: 9,
        novelty: 6,
        actionability: 9
      });
    }
  }
  if (readinessContext?.adaptationApplied && readinessContext.adaptationApplied !== 'none' && readinessContext.adaptationApplied !== 'advisory') {
    const readinessSummary = readinessContext.adaptationApplied === 'suggestRest'
      ? 'Readiness flagged a lighter session with lower load'
      : 'Readiness flagged a lighter session with reduced volume';
    const readinessDetailParts = [];
    if (readinessContext.dominantSignal) {
      readinessDetailParts.push(`dominant signal ${readinessContext.dominantSignal}`);
    }
    if (readinessContext.tsbValue != null) {
      readinessDetailParts.push(`TSB ${readinessContext.tsbValue}`);
    }
    if (readinessContext.userOverrode) {
      readinessDetailParts.push('user overrode the lighter recommendation');
    } else {
      readinessDetailParts.push('lighter recommendation was applied');
    }
    workoutSignals.push({
      id: 'readiness-adaptation',
      category: 'readiness',
      summary: readinessSummary,
      detail: readinessDetailParts.join('; '),
      impact: readinessContext.adaptationApplied === 'suggestRest' ? 9 : 8,
      confidence: 9,
      novelty: 8,
      actionability: 9
    });
  } else if (
    readinessContext
    && (readinessContext.band === 'good' || readinessContext.band === 'optimal')
    && (readinessContext.adaptationApplied === 'none' || readinessContext.adaptationApplied == null)
  ) {
    const health = readinessContext.healthSignals;
    const positiveParts = [];
    if (typeof health?.hrvDeviation === 'number' && health.hrvDeviation >= 0.05) {
      positiveParts.push('HRV above baseline');
    }
    if (typeof health?.restingHRDeviation === 'number' && health.restingHRDeviation <= -0.03) {
      positiveParts.push('resting HR below baseline');
    }
    if (typeof health?.sleepHours === 'number' && health.sleepHours >= 7) {
      positiveParts.push('sleep was solid');
    }
    if (positiveParts.length > 0) {
      const detailParts = [...positiveParts];
      if (readinessContext.tsbValue != null) detailParts.push(`TSB ${readinessContext.tsbValue}`);
      workoutSignals.push({
        id: 'readiness-positive',
        category: 'readiness',
        summary: 'Recovery supports the day',
        detail: detailParts.join('; '),
        impact: 5,
        confidence: 8,
        novelty: 5,
        actionability: 4
      });
    }
  }
  if (programChange) {
    workoutSignals.push({
      id: 'program-change',
      category: 'context',
      summary: `Program transition from ${programChange.previousProgramName ?? 'adhoc'} to ${programChange.currentProgramName ?? 'adhoc'}`,
      detail: `${programChange.previousSessionDate} ${programChange.previousDayName} -> ${programChange.currentDayName}`,
      impact: 8,
      confidence: 10,
      novelty: 8,
      actionability: 6
    });
  }
  if (Array.isArray(nearbyCardio) && nearbyCardio.length > 0) {
    const TRAINING_CARDIO_TYPES = new Set(['running', 'cycling', 'swimming', 'rowing']);
    const normalizeCardioType = (workoutType) => {
      const normalized = String(workoutType ?? '').trim().toLowerCase().replace(/[_-]+/g, ' ');
      if (!normalized) return null;
      if (normalized.includes('run') || normalized.includes('jog')) return 'running';
      if (normalized.includes('cycl') || normalized.includes('bike')) return 'cycling';
      if (normalized.includes('swim')) return 'swimming';
      if (normalized.includes('row')) return 'rowing';
      return normalized;
    };
    const meaningful = nearbyCardio.filter((w) => {
      if (!TRAINING_CARDIO_TYPES.has(normalizeCardioType(w.workoutType))) return false;
      const sameDay = typeof w.date === 'string' && w.date === sessionCalendarDate;
      const dist = Number(w.distanceKm);
      const dur = Number(w.durationSecs);
      if (sameDay) return (Number.isFinite(dur) && dur >= 600) || (Number.isFinite(dist) && dist >= 1);
      return (Number.isFinite(dist) && dist >= 3) || (Number.isFinite(dur) && dur >= 1500);
    });
    if (meaningful.length > 0) {
      meaningful.sort((a, b) => String(b.date).localeCompare(String(a.date)));
      const top = meaningful.slice(0, 2).map((w) => {
        const bits = [];
        if (Number.isFinite(Number(w.distanceKm)) && Number(w.distanceKm) > 0) bits.push(`${Number(w.distanceKm).toFixed(1)} km`);
        if (Number.isFinite(Number(w.durationSecs))) bits.push(`${Math.round(Number(w.durationSecs) / 60)} min`);
        const label = w.date === sessionCalendarDate ? 'same day' : w.date;
        return `${label} ${String(w.workoutType ?? 'cardio').trim()} ${bits.join(' / ')}`.trim();
      }).join('; ');
      const hasSameDay = meaningful.some((w) => w.date === sessionCalendarDate);
      workoutSignals.push({
        id: 'cardio-context',
        category: 'context',
        summary: hasSameDay
          ? 'Notable same-day cardio or cardio in the last 3 days'
          : 'Notable cardio in the 3 days before this session',
        detail: top,
        impact: hasSameDay ? 4 : 3,
        confidence: 9,
        novelty: 5,
        actionability: 2
      });
    }
  }
  if (prs.length > 0) {
    workoutSignals.push({
      id: 'strength-prs',
      category: 'progress',
      summary: `${prs.length} strength PR${prs.length === 1 ? '' : 's'} in-session`,
      detail: prs.slice(0, 3).map((pr) => `${pr.exerciseName} ${pr.weight}x${pr.reps}`).join(', '),
      impact: Math.min(10, 5 + prs.length),
      confidence: 9,
      novelty: 7,
      actionability: 7
    });
  }
  if (repPrs.length > 0) {
    workoutSignals.push({
      id: 'rep-prs',
      category: 'progress',
      summary: `${repPrs.length} rep PR${repPrs.length === 1 ? '' : 's'} at current loads`,
      detail: repPrs.slice(0, 3).map((pr) => `${pr.exerciseName} ${pr.weight}x${pr.reps}`).join(', '),
      impact: Math.min(10, 4 + repPrs.length),
      confidence: 8,
      novelty: 6,
      actionability: 7
    });
  }
  if (isFirstWorkout) {
    workoutSignals.push({
      id: 'first-workout',
      category: 'baseline',
      summary: 'First logged workout baseline',
      detail: 'No earlier sessions available for direct comparisons.',
      impact: 7,
      confidence: 10,
      novelty: 7,
      actionability: 8
    });
  }
  if ((result.effortScore ?? 0) >= 8) {
    workoutSignals.push({
      id: 'high-effort',
      category: 'load',
      summary: `High session effort (${result.effortScore}/10)`,
      detail: 'Use this to anchor recovery and next-session load decisions.',
      impact: 6,
      confidence: 8,
      novelty: 5,
      actionability: 8
    });
  }
  result.prioritySignals = rankPrioritySignals(workoutSignals);
  result.excludeNote = buildExcludeNote(exclude);

  return result;
}

export function askContext(snapshot, { exclude = new Set(), today = new Date() } = {}) {
  const sessions = snapshot.sessions ?? [];
  const lines = [];
  const todayIso = dateOnlyString(today);
  const todayMs = dateOnlyUtcMs(todayIso);

  lines.push(`Today's date: ${todayIso}.`);
  lines.push(`Training overview: ${sessions.length} total workouts logged.`);

  // Recovery context — hours since last session
  const sortedRecent = sessions
    .slice()
    .sort((a, b) => String(completionDateForSession(b)).localeCompare(String(completionDateForSession(a))));
  const lastSessionDate = sortedRecent[0] ? completionDateForSession(sortedRecent[0]) : null;
  if (lastSessionDate && todayMs != null) {
    const lastSessionTime = dateOnlyUtcMs(lastSessionDate);
    const hoursSinceLast = lastSessionTime == null ? -1 : Math.round((todayMs - lastSessionTime) / (1000 * 60 * 60));
    if (hoursSinceLast >= 0 && hoursSinceLast < 72) {
      const recoveryLabel =
        hoursSinceLast < 12
          ? 'less than 12 hours ago'
          : hoursSinceLast < 24
            ? 'less than 24 hours ago'
            : `${Math.floor(hoursSinceLast / 24)} day${Math.floor(hoursSinceLast / 24) === 1 ? '' : 's'} ago`;
      lines.push(`Last session: ${recoveryLabel} (${lastSessionDate}).`);
    }
  }

  // Training frequency (last 4 weeks)
  const fourWeeksAgo = relativeDateString(today, -28);
  const recentCount = sessions.filter((s) => String(completionDateForSession(s)) >= fourWeeksAgo).length;
  if (recentCount > 0) {
    const perWeek = (recentCount / 4).toFixed(1);
    lines.push(`Recent frequency: ${perWeek} sessions/week (last 4 weeks).`);
  }

  // Current program context without plan-week or phase framing. Score is the
  // release progress model; program context is only for what the user trains.
  const program = activeProgram(snapshot);
  if (program) {
    const recoveryOutcome = exclude.has('recovery') ? null : deriveRecoveryOutcome(snapshot, program);
    const daysPerWeek = program.daysPerWeek ?? program.days?.length ?? 'unknown';
    lines.push(`Current program: ${program.name}, ${daysPerWeek} days/week, equipment: ${program.equipmentTier ?? 'unknown'}.`);

    const weekStart = startOfCurrentIsoWeek(today);
    const strengthSessionsThisWeek = sessions.filter((session) => {
      if (session.programId !== program.id) return false;
      const completed = String(completionDateForSession(session) ?? '').slice(0, 10);
      return completed >= weekStart && completed <= todayIso;
    });
    const lastStrengthSessionDate = sessions
      .filter((session) => session.programId === program.id)
      .map((session) => String(completionDateForSession(session) ?? '').slice(0, 10))
      .filter(Boolean)
      .sort((a, b) => b.localeCompare(a))[0];
    lines.push(`Strength sessions this week: ${strengthSessionsThisWeek.length}.`);
    if (strengthSessionsThisWeek.length === 0 && lastStrengthSessionDate) {
      lines.push(`Last strength session: ${lastStrengthSessionDate}.`);
    }

    // Days until next session — respects iOS catch-up semantics.
    const schedule = resolveProgramSchedule(program, today, snapshot);
    if (benchBlockHasEnded(snapshot, program.id, today)) {
      lines.push('Bench block finished. Review the recorded results and choose a next plan or explicitly continue as an ongoing programme.');
    }
    const scheduleLine = formatScheduleLine(schedule);
    if (scheduleLine) {
      // workout-summary historically uses "Next session:" lead — preserve when not catching up.
      if (schedule.state === 'catchUp' || schedule.state === 'rotation') {
        lines.push(scheduleLine);
      } else if (schedule.state === 'today') {
        lines.push(`Next session: ${schedule.dayTitle} (today).`);
      } else {
        const whenLabel = schedule.daysUntil === 1 ? 'tomorrow' : `in ${schedule.daysUntil} days`;
        lines.push(`Next session: ${schedule.dayTitle} on ${schedule.scheduledWeekdayName} (${whenLabel}).`);
      }
    }
    const currentDayIndex = program.currentDayIndex ?? 0;

    if (recoveryOutcome) {
      lines.push(`Recovery update: ${recoveryOutcome.scheduleLine} ${recoveryOutcome.targetLine} ${recoveryOutcome.nextStepLine}`);
    }

    // Program days with planned sets
    const days = program.days ?? [];
    if (days.length > 0) {
      lines.push('');
      lines.push('Program schedule (planned sets):');
      for (let i = 0; i < days.length; i++) {
        const day = days[i];
        const upNext = i === currentDayIndex ? ' [UP NEXT]' : '';
        lines.push(`  ${day.title ?? `Day ${i + 1}`}${upNext}:`);
        for (const [exerciseIndex, exercise] of (day.exercises ?? []).entries()) {
          const sets = exercise.sets ?? [];
          if (sets.length === 0) continue;
          const groups = plannedSetGroups(sets);
          const resolved = resolvedRecommendationForProgramExercise(snapshot, {
            programId: program.id,
            dayIndex: i,
            exerciseIndex,
            exerciseName: exercise.name
          });
          const rec = resolved
            ? (resolved.status === 'current' ? resolved.recommendation : null)
            : recommendationForExercise(snapshot.exerciseRecommendations, exercise.name);
          const recLabel = rec ? formatRecommendation(rec) : null;
          const recSuffix = recLabel ? ` → next: ${recLabel}` : '';
          lines.push(`    ${exercise.name}: ${groups}${recSuffix}`);
        }
      }
    }
  }

  // Best e1RM records (top 15)
  const bestByExercise = new Map();
  for (const session of sessions) {
    for (const exercise of session.exercises ?? []) {
      const key = exerciseLoadBasisKey(exercise);
      for (const set of exercise.sets ?? []) {
        if (!set.isComplete) continue;
        const e1rm = Number(set.weight) * (1 + Number(set.reps) / 30);
        const current = bestByExercise.get(key);
        if (!current || e1rm > current.e1rm) {
          bestByExercise.set(key, { name: exercise.name, e1rm, date: completionDateForSession(session) });
        }
      }
    }
  }

  const records = [...bestByExercise.values()]
    .filter((r) => r.e1rm > 0)
    .sort((a, b) => b.e1rm - a.e1rm)
    .slice(0, 15);

  if (records.length > 0) {
    lines.push('');
    lines.push('Best estimated 1RM records:');
    for (const r of records) {
      lines.push(`  ${r.name}: ${r.e1rm.toFixed(1)} kg (${r.date})`);
    }
  }

  const askSignals = [];
  const recentSignalSessions = sessions
    .slice()
    .sort((a, b) => String(completionDateForSession(b)).localeCompare(String(completionDateForSession(a))))
    .slice(0, 6);
  if (recentSignalSessions.length >= 4) {
    const recentVolume = recentSignalSessions.map(completedSessionVolume);
    const avg = (arr) => arr.reduce((s, v) => s + v, 0) / arr.length;
    const latestAvg = avg(recentVolume.slice(0, 2));
    const earliestAvg = avg(recentVolume.slice(-2));
    if (latestAvg > 0 && earliestAvg > 0) {
      const deltaPct = Math.round(((latestAvg - earliestAvg) / earliestAvg) * 100);
      askSignals.push({
        id: 'recent-volume-trend',
        category: 'trend',
        summary: `Recent volume trend ${deltaPct >= 0 ? '+' : ''}${deltaPct}%`,
        detail: `Latest 2-session avg ${Math.round(latestAvg)} kg vs earliest 2-session avg ${Math.round(earliestAvg)} kg across last ${recentSignalSessions.length} sessions`,
        impact: 7,
        confidence: 8,
        novelty: 6,
        actionability: 8
      });
    }
  }
  const rankedAskSignals = rankPrioritySignals(askSignals);
  if (rankedAskSignals.length > 0) {
    lines.push('');
    lines.push('Priority signals:');
    for (const signal of rankedAskSignals) {
      lines.push(`  [${signal.rank}] ${signal.summary} (score ${signal.score})`);
      if (signal.detail) lines.push(`    ${signal.detail}`);
    }
  }

  // Recent sessions (last 10)
  const recentSessions = sessions.slice(-10);
  if (recentSessions.length > 0) {
    lines.push('');
    lines.push('Recent sessions (newest last):');
    for (const session of recentSessions) {
      const dateStr = completionDateForSession(session);
      const dayLabel = session.dayName ?? session.programName ?? 'Workout';
      const exerciseNames = (session.exercises ?? []).map((e) => e.name).join(', ');
      const volume = completedSessionVolume(session);
      let line = `  ${dateStr} - ${dayLabel}: ${exerciseNames}`;
      if (volume > 0) line += ` (${volume} kg volume)`;
      lines.push(line);

      for (const exercise of session.exercises ?? []) {
        const completedSets = (exercise.sets ?? []).filter((s) => s.isComplete);
        if (completedSets.length === 0) continue;
        const topSet = completedSets.reduce((best, s) => {
          const score = Number(s.weight) * Number(s.reps);
          const bestScore = Number(best.weight) * Number(best.reps);
          return score > bestScore ? s : best;
        });
        lines.push(`    ${exercise.name}: ${completedSets.length} sets, top ${Number(topSet.weight).toFixed(1)}x${topSet.reps}`);
        const setsStr = completedSets.map((set) => {
          const weight = Number(set.weight) || 0;
          return weight > 0 ? `${weight.toFixed(1)}x${set.reps}` : `BWx${set.reps}`;
        }).join(', ');
        lines.push(`      Sets: ${setsStr}`);
      }
    }
  }

  // Exercise progression (last 4 sessions per exercise seen in recent 10)
  const recentExerciseKeys = new Set();
  for (const session of recentSessions) {
    for (const exercise of session.exercises ?? []) {
      recentExerciseKeys.add(canonicalExerciseName(exercise.name));
    }
  }

  if (recentExerciseKeys.size > 0) {
    // Collect last 4 top sets per exercise across ALL sessions
    const progressionByExercise = new Map();
    for (const session of sessions) {
      const dateStr = completionDateForSession(session);
      for (const exercise of session.exercises ?? []) {
        const key = canonicalExerciseName(exercise.name);
        if (!recentExerciseKeys.has(key)) continue;
        const completedSets = (exercise.sets ?? []).filter((s) => s.isComplete);
        if (completedSets.length === 0) continue;
        const topSet = completedSets.reduce((best, s) => {
          const score = Number(s.weight) * Number(s.reps);
          const bestScore = Number(best.weight) * Number(best.reps);
          return score > bestScore ? s : best;
        });
        if (!progressionByExercise.has(key)) {
          progressionByExercise.set(key, { name: exercise.name, entries: [] });
        }
        progressionByExercise.get(key).entries.push({
          date: dateStr,
          weight: Number(topSet.weight),
          reps: topSet.reps
        });
      }
    }

    const progressionLines = [];
    for (const [, data] of progressionByExercise) {
      const last4 = data.entries.slice(-4);
      if (last4.length < 2) continue;
      const parts = last4.map((e) => `${e.date} ${e.weight.toFixed(1)}x${e.reps}`);
      progressionLines.push(`  ${data.name}: ${parts.join(' → ')}`);
    }

    if (progressionLines.length > 0) {
      lines.push('');
      lines.push('Exercise progression (last 4 sessions per exercise):');
      lines.push(...progressionLines);
    }
  }

  appendHealthMetricsContext(lines, snapshot.healthMetrics, { recentDays: 14, exclude });
  appendExcludeNote(lines, exclude);

  return lines.join('\n');
}

export function getRecentSessions(snapshot, { limit = 3, today = new Date(), recencyCutoffDays = 14, includeStale = true } = {}) {
  const sortedSessions = sortedSessionsNewestFirst(snapshot);
  const rows = sortedSessions.map((session) => {
    const date = String(completionDateForSession(session) ?? '').slice(0, 10);
    return {
      sessionId: session.id ?? null,
      date,
      ...recencyFields(date, { today, recencyCutoffDays }),
      label: session.dayName ?? session.programName ?? 'Workout',
      volume: Math.round(completedSessionVolume(session)),
      sessionNote: clippedUserNote(session.sessionNote),
      exercises: (session.exercises ?? []).map((exercise) => {
        const sets = completedWorkingSets(exercise.sets ?? [], exercise.volumeSemantics);
        return {
          name: exercise.name,
          note: clippedUserNote(exercise.note),
          warmupSetCount: warmupSetCount(exercise.sets ?? []),
          workingSetCount: sets.length,
          topSet: topCompletedSet(sets),
          preSessionPrescription: preSessionPrescriptionForExercise(session, exercise.name),
          recommendation: recommendationForExercise(session.recommendations, exercise.name),
          previousComparableSession: previousComparableExerciseSession(sortedSessions, session, exercise),
          sets
        };
      })
    };
  }).filter((row) => includeStale || !row.isStale).slice(0, limit);

  return coachToolResult('get_recent_sessions', {
    limit,
    today: dateOnlyString(today),
    recencyCutoffDays,
    includeStale
  }, {
    rows,
    facts: {
      sessionCount: rows.length,
      staleSessionCount: rows.filter((row) => row.isStale).length,
      noteSourceIds: rows.flatMap((row) => [
        row.sessionNote ? noteSourceId(row.sessionId, 'session') : null,
        ...(row.exercises ?? []).map((exercise) => exercise.note ? noteSourceId(row.sessionId, exercise.name) : null)
      ]).filter(Boolean)
    },
    sourceIds: recentSessionSourceIds(rows),
    sourceTimestamp: latestSourceTimestampFromDates(rows.map((row) => row.date)),
    missingDataFlags: rows.length === 0 ? ['no_recent_strength_sessions'] : []
  });
}

function recentSessionSourceIds(rows) {
  return uniqueArray(rows.flatMap((row) => [
    row.sessionId,
    ...(row.exercises ?? []).map((exercise) => exercise.previousComparableSession?.sessionId)
  ]).filter(Boolean));
}

function exerciseTargetRows(snapshot, exerciseCanonicals) {
  const program = activeProgram(snapshot);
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

function getExerciseHistory(snapshot, { exercises = [], limit = 6, today = new Date(), recencyCutoffDays = 14 } = {}) {
  const exerciseCanonicals = new Set(exercises.map((exercise) => exercise.canonical ?? canonicalExerciseName(exercise)));
  const historyRows = [];
  for (const session of sortedSessionsNewestFirst(snapshot)) {
    for (const exercise of session.exercises ?? []) {
      const canonical = canonicalExerciseName(exercise.name);
      if (!exerciseCanonicals.has(canonical)) continue;
      const completedSets = completedWorkingSets(exercise.sets ?? [], exercise.volumeSemantics);
      if (completedSets.length === 0) continue;
      const date = String(completionDateForSession(session) ?? '').slice(0, 10);
      historyRows.push({
        sessionId: session.id ?? null,
        date,
        ...recencyFields(date, { today, recencyCutoffDays }),
        canonical,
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

  const olderTopSetByCanonical = new Map();
  for (let index = historyRows.length - 1; index >= 0; index--) {
    const row = historyRows[index];
    row.comparedToPreviousSession = compareTopSets(row.topSet, olderTopSetByCanonical.get(row.canonical) ?? null);
    olderTopSetByCanonical.set(row.canonical, row.topSet);
  }

  const targetRows = exerciseTargetRows(snapshot, exerciseCanonicals);
  const missingDataFlags = [];
  if (exercises.length === 0) missingDataFlags.push('no_named_exercise');
  if (targetRows.length === 0) missingDataFlags.push('no_current_plan_targets_for_exercise');
  if (historyRows.length === 0) missingDataFlags.push('no_recent_exercise_history');

  return coachToolResult('get_exercise_history', {
    exercises: exercises.map((exercise) => exercise.canonical ?? canonicalExerciseName(exercise)),
    limit,
    today: dateOnlyString(today),
    recencyCutoffDays
  }, {
    rows: historyRows,
    facts: {
      exerciseLabels: exercises.map((exercise) => exercise.displayName ?? String(exercise)),
      targets: targetRows,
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

// The sets the app opens this slot with: the resolved target the snapshot carries in
// `nextPrescription` (what Plan and the logger show), keeping the saved warm-ups, or
// the saved sets when the app sent none (older apps, saved prescriptions that stay
// authoritative) or the slot's prescription was reviewed: an exercise a next-time change
// sets opens exactly as saved.
function sessionTargetSets(savedSets, resolved, { savedPrescription = false } = {}) {
  const next = resolved?.nextPrescription;
  if (savedPrescription || !Array.isArray(next) || next.length === 0) return savedSets;
  if (next.some(set => set?.isWarmup === true)) return next;
  return [...savedSets.filter(set => set?.isWarmup === true), ...next.map(set => ({ ...set, isWarmup: false }))];
}

function exercisesForDay(day) {
  return new Set((day?.exercises ?? []).map((exercise) => canonicalExerciseName(exercise.name ?? exercise.exerciseName)));
}

export function getNextSession(snapshot, { historyLimit = 8, today = new Date(), recencyCutoffDays = 14 } = {}) {
  const active = activeProgram(snapshot);
  const blockEnded = active && benchBlockHasEnded(snapshot, active.id, today);
  const program = blockEnded ? null : active;
  const currentDayIndex = program?.currentDayIndex ?? 0;
  const planDay = program?.days?.[currentDayIndex];
  // A waiting next-time change is what the next start runs.
  const nextTimeChange = pendingNextTimeChange(program, planDay);
  const day = nextTimeChange ? applyNextTimeChange(planDay, nextTimeChange) : planDay;
  const savedExerciseIds = nextTimeChange ? savedPrescriptionExerciseIds(planDay, nextTimeChange) : new Set();
  const exerciseCanonicals = exercisesForDay(day);
  const exercises = (day?.exercises ?? []).map((exercise, exerciseIndex) => {
    const exerciseName = exercise.name ?? exercise.exerciseName;
    const savedSets = exercise.sets ?? exercise.targetSets ?? [];
    const templateIndex = nextTimeChange ? program.days[currentDayIndex]?.exercises?.findIndex(original =>
      original.id && original.id === exercise.id && canonicalExerciseName(original.name) === canonicalExerciseName(exerciseName)
    ) : exerciseIndex;
    const savedPrescription = savedExerciseIds.has(String(exercise.id ?? '').toUpperCase());
    const resolved = templateIndex >= 0 ? resolvedRecommendationForProgramExercise(snapshot, {
      programId: program?.id,
      dayIndex: currentDayIndex,
      exerciseIndex: templateIndex,
      exerciseName
    }) : null;
    const sets = sessionTargetSets(savedSets, resolved, { savedPrescription });
    return {
      name: exerciseName,
      exerciseIndex,
      plannedSets: plannedSetGroups(sets),
      workingSetCount: sets.filter(set => !set.isWarmup).length,
      prescription: sets.map(set => ({ weight: set.weight, reps: set.reps, isWarmup: set.isWarmup === true,
        ...(set.targetDurationSeconds != null ? { targetDurationSeconds: set.targetDurationSeconds } : {}) })),
      ...(exercise.tracking === 'duration' || sets.some(set => set.targetDurationSeconds != null)
        ? { hasTimedPrescription: true } : {}),
      note: clippedUserNote(exercise.note),
      recommendation: resolved
        ? (resolved.status === 'current' ? resolved.recommendation : null)
        : recommendationForExercise(snapshot.exerciseRecommendations, exerciseName),
      ...(resolved ? { recommendationResolution: publicRecommendationResolution(resolved) } : {})
    };
  });
  const history = getExerciseHistory(snapshot, {
    exercises: [...exerciseCanonicals].map((canonical) => ({ canonical, displayName: canonical })),
    limit: historyLimit,
    today,
    recencyCutoffDays
  });
  const missingDataFlags = [];
  if (blockEnded) missingDataFlags.push('bench_block_finished');
  if (!program) missingDataFlags.push('no_active_program');
  if (!day) missingDataFlags.push('no_next_session_plan');
  if (history.rows.length === 0) missingDataFlags.push('no_relevant_exercise_history');

  return coachToolResult('get_next_session', {
    historyLimit,
    today: dateOnlyString(today),
    recencyCutoffDays
  }, {
    rows: history.rows,
    facts: {
      ...history.facts,
      programId: program?.id ?? null,
      programName: program?.name ?? null,
      dayTitle: day?.title ?? null,
      ...(day?.id ? { dayId: day.id } : {}),
      dayIndex: day ? currentDayIndex : null,
      ...(day?.id && workoutCalendarPlacements(program).filter(placement => placement.dayId === day.id).length
        ? { workoutCalendarPlacements: workoutCalendarPlacements(program).filter(placement => placement.dayId === day.id) } : {}),
      ...(nextTimeChange ? { nextTimeChange: describeNextTimeChange(planDay, nextTimeChange) } : {}),
      exercises,
      exerciseCount: exercises.length,
      workingSetCount: exercises.reduce((count, exercise) => count + exercise.workingSetCount, 0),
      noteSourceIds: uniqueArray([
        ...(history.facts.noteSourceIds ?? []),
        ...exercises.map((exercise) => exercise.note ? noteSourceId(program?.id ?? 'program', exercise.name) : null)
      ])
    },
    sourceIds: uniqueArray([program?.id, ...history.sourceIds]),
    sourceTimestamp: latestSourceTimestampFromDates(history.rows.map((row) => row.date)),
    missingDataFlags
  });
}
