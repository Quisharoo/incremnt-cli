import { describeNextTimeChange, pendingNextTimeChange } from './next-time-changes.js';
import { isRotationPlan } from './internal/schedule.js';
import { workoutCalendarPlacements } from './internal/workout-calendar.js';

import {
  canonicalExerciseName,
  formatRecommendation,
  publicRecommendationResolution,
  recommendationForExercise
} from './internal/exercise-identity.js';

import {
  completionDateForSession,
  dateOnlyString,
  latestSourceTimestampFromDates
} from './internal/dates.js';

import {
  boundedInteger,
  buildExcludeNote,
  coachToolResult,
  uniqueArray
} from './internal/tool-result.js';

import {
  currentProgramWeek,
  programBlockView,
  deriveRecoveryOutcome,
  effectiveActiveProgramId,
  resolveProgramForQuery
} from './internal/program-resolution.js';

import { rankPrioritySignals } from './internal/signals.js';
import {
  effectiveProgressiveOverloadPreference,
  exerciseProgressionOverride
} from './internal/progression-preference.js';
import { getExerciseProgressSummary } from './records-progress.js';
import { completedSessionVolume } from './internal/session-processing.js';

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

function setRowForProgramDetail(set) {
  return {
    reps: set?.reps ?? null,
    weight: set?.weight ?? null,
    isWarmup: Boolean(set?.isWarmup)
  };
}

export function activeProgram(snapshot) {
  return resolveProgramForQuery(snapshot, null);
}

// Rotation plans keep weekdays only to order their workouts; they are not training days.
// Scheduled plans keep their existing shape, so only rotation adds a field.
function scheduleFacts(program) {
  return isRotationPlan(program)
    ? { scheduleMode: 'rotation', trainingWeekdays: [] }
    : { trainingWeekdays: program.trainingWeekdays ?? [] };
}

export function programList(snapshot) {
  const today = new Date();
  const activeId = effectiveActiveProgramId(snapshot, today);
  return (snapshot.programs ?? []).map((program) => {
    return {
      programId: program.id,
      programName: program.name,
      isActive: program.id === activeId,
      currentDayIndex: program.currentDayIndex ?? 0,
      currentDayTitle: program.days?.[program.currentDayIndex ?? 0]?.title ?? null,
      currentWeek: currentProgramWeek(snapshot, program),
      ...scheduleFacts(program),
      completedCyclesCount: program.completedCyclesCount ?? 0
    };
  });
}

export function programSummary(snapshot) {
  const program = activeProgram(snapshot);
  if (!program) {
    return null;
  }

  const currentWeek = currentProgramWeek(snapshot, program);
  const latestAdaptation = Array.isArray(program.adaptationEvents) && program.adaptationEvents.length > 0
    ? program.adaptationEvents[0]
    : null;

  return {
    programId: program.id,
    programName: program.name,
    currentDayIndex: program.currentDayIndex ?? 0,
    currentDayTitle: program.days?.[program.currentDayIndex ?? 0]?.title ?? null,
    currentWeek,
    ...scheduleFacts(program),
    completedCyclesCount: program.completedCyclesCount ?? 0,
    latestAdaptation,
    recoveryOutcome: deriveRecoveryOutcome(snapshot, program)
  };
}

// The programme's dated block and, for the active programme, a block queued to
// start later. Coach offers the next block when a block has finished.
function blockFacts(snapshot, program, activeId, today) {
  const block = programBlockView(program, today);
  const queued = program.id === activeId ? (snapshot.programs ?? [])
    .filter(item => item.id !== program.id)
    .map(item => ({ item, view: programBlockView(item, today) }))
    .filter(({ view }) => view?.status === 'queued')
    .sort((a, b) => a.view.startDate.localeCompare(b.view.startDate))[0] : null;
  // Guidance travels with the block only when it applies, not in every Coach turn.
  const todayDay = typeof today === 'string' ? today.slice(0, 10) : new Date(today).toISOString().slice(0, 10);
  const daysLeft = block ? Math.round((Date.parse(`${block.finishDate}T00:00:00Z`) - Date.parse(`${todayDay}T00:00:00Z`)) / 86400000) : null;
  if (block && (block.status === 'finished' || (block.status === 'running' && daysLeft <= 7))) {
    block.coachNote = block.status === 'finished'
      ? 'This block has finished and the programme continues unchanged. Say so and offer to draft the athlete\'s next block. Blocks have no goals or targets.'
      : `This block finishes in ${daysLeft} day${daysLeft === 1 ? '' : 's'}. Mention it and offer to draft the next block. Blocks have no goals or targets.`;
  }
  return { ...(block ? { block } : {}),
    ...(queued ? { queuedBlock: { programId: queued.item.id, programName: queued.item.name, startDate: queued.view.startDate, durationWeeks: queued.view.durationWeeks } } : {}) };
}

// today is the query's date (the Coach turn's), not the snapshot's export time.
// Changes the app will make on a later date: plan edits waiting for their start
// date, and scheduled deload weeks. Applied, cancelled and skipped ones are history.
function scheduledChanges(program) {
  return (Array.isArray(program.scheduledActions) ? program.scheduledActions : [])
    .filter(action => action?.status === 'scheduled' && typeof action.startDate === 'string')
    .flatMap(action => {
      if (action.kind === 'schedule_deload_week') return [{ kind: 'deload_week', startDate: action.startDate, durationWeeks: action.durationWeeks ?? 1 }];
      if (action.kind !== 'apply_plan_change') return [];
      const edits = (action.planChangeset?.edits ?? []).map(edit => ({ op: edit.op, exercise: edit.exercise,
        ...(edit.replacement ? { replacement: edit.replacement } : {}), ...(edit.direction && edit.op !== 'swap' ? { direction: edit.direction } : {}),
        ...(edit.prescription ? { prescription: edit.prescription } : {}), ...(edit.day ? { day: edit.day } : {}) }));
      return [{ kind: 'plan_change', startDate: action.startDate, source: action.source ?? null, edits }];
    })
    .sort((left, right) => left.startDate.localeCompare(right.startDate));
}

export function programDetail(snapshot, programId, { today = new Date() } = {}) {
  const program = resolveProgramForQuery(snapshot, programId);
  const activeId = effectiveActiveProgramId(snapshot);
  if (!program) return null;

  return {
    programId: program.id,
    programName: program.name,
    isActive: program.id === activeId,
    currentWeek: currentProgramWeek(snapshot, program),
    ...blockFacts(snapshot, program, activeId, today),
    currentDayIndex: program.currentDayIndex ?? 0,
    ...scheduleFacts(program),
    completedCyclesCount: program.completedCyclesCount ?? 0,
    ...(scheduledChanges(program).length ? { scheduledChanges: scheduledChanges(program) } : {}),
    ...(workoutCalendarPlacements(program).length ? { workoutCalendarPlacements: workoutCalendarPlacements(program) } : {}),
    days: (program.days ?? []).map((day, index) => ({
      dayIndex: index,
      title: day.title ?? null,
      // A waiting one-time change: what the next time of this workout differs by.
      ...(pendingNextTimeChange(program, day) ? { nextTimeChange: describeNextTimeChange(day, pendingNextTimeChange(program, day)) } : {}),
      exercises: (day.exercises ?? []).map((exercise, exerciseIndex) => {
        const resolved = resolvedRecommendationForProgramExercise(snapshot, {
          programId: program.id,
          dayIndex: index,
          exerciseIndex,
          exerciseName: exercise.name
        });
        const rec = resolved
          ? (resolved.status === 'current' ? resolved.recommendation : null)
          : recommendationForExercise(snapshot.exerciseRecommendations, exercise.name);
        return {
          name: exercise.name,
          exerciseIndex,
          plannedRestSeconds: exercise.plannedRestSeconds ?? null,
          muscleGroup: exercise.muscleGroup ?? null,
          progressionOverride: exerciseProgressionOverride(exercise.progressionOverride),
          effectiveProgressiveOverloadPreference: effectiveProgressiveOverloadPreference(
            snapshot,
            exercise.progressionOverride
          ),
          supersetGroupId: exercise.supersetGroupId ?? null,
          supersetOrder: exercise.supersetOrder ?? null,
          sets: (exercise.sets ?? []).map(setRowForProgramDetail),
          workingSetCount: (exercise.sets ?? []).filter(set => !set.isWarmup).length,
          warmupSetCount: (exercise.sets ?? []).filter(set => set.isWarmup).length,
          ...(rec ? { recommendation: formatRecommendation(rec) } : {}),
          ...(resolved ? { recommendationResolution: publicRecommendationResolution(resolved) } : {})
        };
      })
    }))
  };
}

function programChangeValueText(value) {
  if (value == null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object') {
    if (value.value != null) return String(value.value);
    if (value.type && value.value == null) return null;
  }
  return JSON.stringify(value);
}

function compactProgramChangePatch(patch) {
  return {
    path: patch.path ?? null,
    field: patch.field ?? null,
    dayIndex: patch.dayIndex ?? null,
    dayTitle: patch.dayTitle ?? null,
    exerciseName: patch.exerciseName ?? null,
    exerciseSlug: patch.exerciseSlug ?? null,
    setIndex: patch.setIndex ?? null,
    before: programChangeValueText(patch.before),
    after: programChangeValueText(patch.after)
  };
}

function isInternalProgramChangePatch(patch) {
  return patch?.path === 'metadata.progressionReceipt' && patch?.field === 'progressionReceipt.v1';
}

function splitProgramChangeList(value) {
  if (value == null || value === '') return [];
  return String(value).split('|').map((item) => item.trim()).filter(Boolean);
}

function affectedExercisesFromPatch(patch) {
  if (patch.exerciseName) return [patch.exerciseName];
  if (patch.field !== 'exerciseList') return [];

  const before = splitProgramChangeList(patch.before);
  const after = splitProgramChangeList(patch.after);
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  const changed = [
    ...before.filter((name) => !afterSet.has(name)),
    ...after.filter((name) => !beforeSet.has(name))
  ];
  return changed.length > 0 ? changed : after;
}

function compactProgramChangeRecord(record) {
  const patches = (record.patches ?? [])
    .filter((patch) => !isInternalProgramChangePatch(patch))
    .map(compactProgramChangePatch);
  return {
    id: record.id ?? null,
    createdAt: record.createdAt ?? null,
    source: record.source ?? null,
    kind: record.kind ?? null,
    status: record.status ?? null,
    summary: record.summary ?? null,
    rationale: record.rationale ?? null,
    relatedActionId: record.relatedActionId ?? null,
    relatedObservationId: record.relatedObservationId ?? null,
    beforeDigest: record.beforeDigest ?? null,
    afterDigest: record.afterDigest ?? null,
    affectedExercises: uniqueArray(patches.flatMap(affectedExercisesFromPatch)),
    affectedDays: uniqueArray(patches.map((patch) => patch.dayTitle).filter(Boolean)),
    affectedFields: uniqueArray(patches.map((patch) => patch.field).filter(Boolean)),
    patches
  };
}

export function programChangeHistory(snapshot, { programId = null, limit = 20 } = {}) {
  const program = resolveProgramForQuery(snapshot, programId);
  if (!program) return null;
  const boundedLimit = boundedInteger(limit, { defaultValue: 20, min: 1, max: 100 });
  const records = Array.isArray(program.changeHistory) ? program.changeHistory : [];
  const sortedRecords = records
    .slice()
    .sort((lhs, rhs) => String(rhs.createdAt ?? '').localeCompare(String(lhs.createdAt ?? '')));
  const changes = sortedRecords
    .slice(0, boundedLimit)
    .map(compactProgramChangeRecord);
  return {
    programId: program.id,
    programName: program.name,
    limit: boundedLimit,
    totalChanges: records.length,
    changes
  };
}

export function getProgramChangeHistory(snapshot, { programId = null, limit = 20 } = {}) {
  const payload = programChangeHistory(snapshot, { programId, limit });
  if (!payload) {
    return coachToolResult('get_program_change_history', { programId, limit }, {
      missingDataFlags: ['no_active_program']
    });
  }
  return coachToolResult('get_program_change_history', {
    programId: payload.programId,
    limit: payload.limit
  }, {
    rows: payload.changes,
    facts: {
      programId: payload.programId,
      programName: payload.programName,
      totalChanges: payload.totalChanges,
      returnedChanges: payload.changes.length,
      restoreAvailable: false
    },
    sourceIds: payload.changes.map((change) => change.id).filter(Boolean),
    sourceTimestamp: payload.changes[0]?.createdAt ?? null,
    missingDataFlags: payload.totalChanges === 0 ? ['no_program_change_history'] : []
  });
}


export function goalsList(snapshot) {
  return (snapshot.strengthPlans ?? []).map(plan => ({
    planId: plan.id,
    status: plan.status,
    strengthLevel: plan.strengthLevel,
    programId: plan.programId ?? null,
    startDate: plan.startDate,
    finishDate: plan.finishDate ?? null,
    durationWeeks: plan.durationWeeks,
    goalCount: (plan.liftGoals ?? []).length,
    goalsWithData: (plan.liftGoals ?? []).filter(g => g.hasLoggedData).length
  }));
}

export function goalDetail(snapshot, planId) {
  const plans = snapshot.strengthPlans ?? [];
  const plan = planId
    ? plans.find(p => p.id === planId)
    : plans.find(p => p.status === 'active') ?? plans[0];
  if (!plan) return null;

  return {
    planId: plan.id,
    status: plan.status,
    strengthLevel: plan.strengthLevel,
    programId: plan.programId ?? null,
    startDate: plan.startDate,
    finishDate: plan.finishDate ?? null,
    durationWeeks: plan.durationWeeks,
    liftGoals: (plan.liftGoals ?? []).map(g => {
      const range = g.targetE1RM - g.startingE1RM;
      const gained = g.currentBestE1RM - g.startingE1RM;
      const progressPct = range > 0 ? Math.round((gained / range) * 100) : null;
      return {
        exerciseId: g.exerciseId,
        exerciseName: g.exerciseDisplayName,
        startingE1RM: g.startingE1RM,
        targetE1RM: g.targetE1RM,
        currentBestE1RM: g.currentBestE1RM,
        currentBestWeight: g.currentBestWeight,
        currentBestReps: g.currentBestReps,
        progressPercent: progressPct,
        targetLevel: g.targetLevel,
        hasLoggedData: g.hasLoggedData,
        lastUpdatedDate: g.lastUpdatedDate ?? null,
        startingIsEstimated: g.startingE1RMIsEstimated,
        originalTargetE1RM: g.originalTargetE1RM ?? null,
        previousTargetE1RM: g.previousTargetE1RM ?? null,
        goalAdjustmentAction: g.goalAdjustmentAction ?? null,
        goalAdjustedAt: g.goalAdjustedAt ?? null
      };
    })
  };
}

export function cycleSummaryList(snapshot, programId) {
  const summaries = snapshot.cycleSummaries ?? [];
  const filtered = programId
    ? summaries.filter((s) => s.programId === programId)
    : summaries;

  return [...filtered]
    .sort((a, b) => String(b.completedDate).localeCompare(String(a.completedDate)))
    .map((s) => ({
      id: s.id,
      programId: s.programId,
      programName: s.programName,
      completedDate: s.completedDate,
      totalSetsCompleted: s.totalSetsCompleted ?? 0,
      totalSetsPlanned: s.totalSetsPlanned ?? 0,
      progressionCount: (s.progressionUpdates ?? []).length,
      hasAISummary: !!s.aiSummary
    }));
}

export function cycleSummaryShow(snapshot, summaryId) {
  const summaries = snapshot.cycleSummaries ?? [];
  const summary = summaries.find((s) => s.id === summaryId);
  if (!summary) return null;

  return {
    id: summary.id,
    programId: summary.programId,
    programName: summary.programName,
    completedDate: summary.completedDate,
    totalSetsCompleted: summary.totalSetsCompleted ?? 0,
    totalSetsPlanned: summary.totalSetsPlanned ?? 0,
    progressionUpdates: summary.progressionUpdates ?? [],
    aiSummary: summary.aiSummary ?? null
  };
}

export function cycleSummaryContext(snapshot, programId, { exclude = new Set() } = {}) {
  const program = resolveProgramForQuery(snapshot, programId);
  if (!program) return null;

  const completedCycles = Number(program.completedCyclesCount ?? 0);
  if (completedCycles === 0) return null;

  const cycleWeekNumber = completedCycles;

  const cycleSessions = (snapshot.sessions ?? [])
    .filter(
      (s) =>
        s.programId === program.id &&
        s.historicalContext?.programWeekNumber === cycleWeekNumber
    )
    .sort((a, b) =>
      String(completionDateForSession(a)).localeCompare(
        String(completionDateForSession(b))
      )
    );

  if (cycleSessions.length === 0) return null;

  const firstSession = cycleSessions[0];
  const cycleIntent = firstSession?.historicalContext?.programProgressionType ?? null;
  const adaptationNote = firstSession?.historicalContext?.latestAdaptationSummary ?? null;

  const priorSessions = (snapshot.sessions ?? []).filter(
    (s) =>
      s.programId === program.id &&
      (s.historicalContext?.programWeekNumber ?? 0) < cycleWeekNumber
  );

  const priorBests = new Map();
  const priorBestBWReps = new Map();
  for (const session of priorSessions) {
    for (const exercise of session.exercises ?? []) {
      for (const set of exercise.sets ?? []) {
        if (!set.isComplete) continue;
        const key = canonicalExerciseName(exercise.name);
        const w = Number(set.weight);
        const r = Number(set.reps);
        if (w === 0) {
          const currentBW = priorBestBWReps.get(key) ?? 0;
          if (r > currentBW) priorBestBWReps.set(key, r);
        } else {
          const score = w * (1 + r / 30);
          const current = priorBests.get(key);
          if (!current || score > current) {
            priorBests.set(key, score);
          }
        }
      }
    }
  }

  const prsThisCycle = [];
  const bwPrsThisCycle = [];

  const sessions = cycleSessions.map((session) => {
    const plannedByExercise = new Map(
      (session.prescriptionSnapshot?.exercises ?? []).map((e) => [
        canonicalExerciseName(e.exerciseName),
        e
      ])
    );

    const exercises = (session.exercises ?? []).map((exercise) => {
      const key = canonicalExerciseName(exercise.name);
      const planned = plannedByExercise.get(key);
      const completeSets = (exercise.sets ?? []).filter((s) => s.isComplete);
      const bw = isBodyweightExercise(exercise.sets);

      if (bw) {
        // Bodyweight PR: most reps
        for (const set of completeSets) {
          const r = Number(set.reps);
          const prior = priorBestBWReps.get(key);
          if (prior != null && r > prior) {
            bwPrsThisCycle.push({ exerciseName: exercise.name, reps: r, previousBest: prior });
            priorBestBWReps.set(key, r);
          }
        }
      } else {
        for (const set of completeSets) {
          const score = Number(set.weight) * (1 + Number(set.reps) / 30);
          const prior = priorBests.get(key);
          if (!prior || score > prior) {
            prsThisCycle.push({
              exerciseName: exercise.name,
              weight: set.weight,
              reps: set.reps,
              estimatedOneRM: Math.round(score * 10) / 10
            });
            priorBests.set(key, score);
          }
        }
      }

      const topSet = completeSets.length > 0
        ? bw
          ? completeSets.reduce((best, s) =>
              Number(s.reps) > Number(best.reps) ? s : best)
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
        plannedSets: planned?.targetSets?.length ?? null,
        isBodyweight: bw,
        topSet
      };
    });

    return {
      sessionDate: completionDateForSession(session),
      dayName: session.dayName ?? null,
      totalVolume: completedSessionVolume(session),
      effortScore: session.summary?.effortScore ?? null,
      averageHeartRate: session.summary?.averageHeartRate ?? null,
      exercises
    };
  });

  // Group prior sessions by week number for multi-cycle data
  const sessionsByWeek = new Map();
  for (const s of priorSessions) {
    const wk = s.historicalContext?.programWeekNumber;
    if (wk == null) continue;
    if (!sessionsByWeek.has(wk)) sessionsByWeek.set(wk, []);
    sessionsByWeek.get(wk).push(s);
  }

  // Build previous cycle summaries (last 2 weeks before current, most recent first)
  const priorWeeks = [...sessionsByWeek.keys()].sort((a, b) => b - a).slice(0, 2);
  const cycleSummariesArr = snapshot.cycleSummaries ?? [];
  const programCycleSummaries = cycleSummariesArr
    .filter((cs) => cs.programId === program.id)
    .sort((a, b) => String(b.completedDate).localeCompare(String(a.completedDate)));

  const previousCycles = priorWeeks.map((wk, idx) => {
    const weekSessions = sessionsByWeek.get(wk);
    const totalVolume = weekSessions.reduce((sum, session) => sum + completedSessionVolume(session), 0);
    const matchingCycleSummary = programCycleSummaries[idx] ?? null;

    const sessionVolumes = weekSessions.map((s) => ({
      dayName: s.dayName ?? null,
      volume: completedSessionVolume(s)
    }));

    return {
      weekNumber: wk,
      sessionCount: weekSessions.length,
      totalVolume: Math.round(totalVolume),
      sessionVolumes,
      previousAISummary: matchingCycleSummary?.aiSummary ?? null
    };
  });

  // Build exercise e1RM trends across last 3 cycles (including current)
  const currentExerciseKeys = new Set();
  const exerciseDisplayNames = new Map();
  for (const s of cycleSessions) {
    for (const ex of s.exercises ?? []) {
      const key = canonicalExerciseName(ex.name);
      currentExerciseKeys.add(key);
      if (!exerciseDisplayNames.has(key)) exerciseDisplayNames.set(key, ex.name);
    }
  }

  const allWeeks = [...new Set([...priorWeeks, cycleWeekNumber])].sort((a, b) => a - b);
  const trendWeeks = allWeeks.slice(-3);
  const allSessions = [...priorSessions, ...cycleSessions];

  const exerciseTrends = [];
  for (const exKey of currentExerciseKeys) {
    const trend = [];
    let everBW = false;
    for (const wk of trendWeeks) {
      let bestE1RM = 0;
      let bestReps = 0;
      let weekHasBW = false;
      for (const s of allSessions) {
        if ((s.historicalContext?.programWeekNumber ?? 0) !== wk) continue;
        for (const ex of s.exercises ?? []) {
          if (canonicalExerciseName(ex.name) !== exKey) continue;
          const bw = isBodyweightExercise(ex.sets);
          if (bw) { everBW = true; weekHasBW = true; }
          for (const set of ex.sets ?? []) {
            if (!set.isComplete) continue;
            if (bw) {
              const r = Number(set.reps);
              if (r > bestReps) bestReps = r;
            } else {
              const score = Number(set.weight) * (1 + Number(set.reps) / 30);
              if (score > bestE1RM) bestE1RM = score;
            }
          }
        }
      }
      // Each entry carries both metrics; formatter picks the right one
      if (weekHasBW && bestReps > 0) {
        trend.push({ week: wk, bestReps });
      } else if (bestE1RM > 0) {
        trend.push({ week: wk, e1RM: Math.round(bestE1RM * 10) / 10 });
      }
    }
    if (trend.length >= 2) {
      exerciseTrends.push({ exerciseName: exerciseDisplayNames.get(exKey), isBodyweight: everBW, trend });
    }
  }

  const swapCounts = new Map();
  for (const session of cycleSessions) {
    for (const exercise of session.exercises ?? []) {
      if (exercise.swappedFrom) {
        const key = `${exercise.swappedFrom}\u2192${exercise.name}`;
        swapCounts.set(key, (swapCounts.get(key) ?? 0) + 1);
      }
    }
  }
  const swapPatterns = [...swapCounts.entries()].map(([key, count]) => {
    const [original, replacement] = key.split('\u2192');
    return { original, replacement, count };
  });

  const matchingSummary = programCycleSummaries[0] ?? null;

  const progressionDecisions = (matchingSummary?.progressionUpdates ?? []).map((u) => ({
    exerciseName: u.exerciseName,
    action: u.action ?? u.change ?? null,
    detail: u.detail ?? null,
    kind: u.kind ?? null
  }));

  const setCompletionRate = matchingSummary
    ? { completed: matchingSummary.totalSetsCompleted ?? 0, planned: matchingSummary.totalSetsPlanned ?? 0 }
    : null;

  // Health metrics spanning the cycle
  const cycleStart = String(cycleSessions[0] ? completionDateForSession(cycleSessions[0]) : '');
  const cycleEnd = String(cycleSessions[cycleSessions.length - 1]
    ? completionDateForSession(cycleSessions[cycleSessions.length - 1]) : '');
  const cycleCardio = exclude.has('otherWorkouts') ? [] : (snapshot.healthMetrics?.otherWorkouts ?? [])
    .filter((w) => w.date >= cycleStart && w.date <= cycleEnd);
  const cycleRestingHR = exclude.has('recovery') ? [] : (snapshot.healthMetrics?.restingHR ?? [])
    .filter((m) => m.date >= cycleStart && m.date <= cycleEnd);
  const cycleHRV = exclude.has('recovery') ? [] : (snapshot.healthMetrics?.hrv ?? [])
    .filter((m) => m.date >= cycleStart && m.date <= cycleEnd);
  const cycleVO2Max = exclude.has('recovery') ? [] : (snapshot.healthMetrics?.vo2Max ?? [])
    .filter((m) => m.date >= cycleStart && m.date <= cycleEnd);
  const cycleSleep = exclude.has('recovery') ? [] : (snapshot.healthMetrics?.sleep ?? [])
    .filter((m) => m.date >= cycleStart && m.date <= cycleEnd);

  const avgRestingHR = cycleRestingHR.length > 0
    ? Math.round(cycleRestingHR.reduce((s, m) => s + m.value, 0) / cycleRestingHR.length)
    : null;
  const avgHRV = cycleHRV.length > 0
    ? Math.round(cycleHRV.reduce((s, m) => s + m.value, 0) / cycleHRV.length)
    : null;
  const latestVO2Max = cycleVO2Max.length > 0
    ? Math.round(cycleVO2Max.at(-1).value * 10) / 10
    : null;
  const avgSleepMins = cycleSleep.length > 0
    ? Math.round(cycleSleep.reduce((s, m) => s + m.durationMins, 0) / cycleSleep.length)
    : null;
  const cycleBodyWeight = exclude.has('bodyWeight') ? [] : (snapshot.healthMetrics?.bodyWeight ?? [])
    .filter((m) => m.date >= cycleStart && m.date <= cycleEnd);
  const latestBodyWeightKg = cycleBodyWeight.length > 0
    ? Math.round(cycleBodyWeight.at(-1).value * 10) / 10
    : null;

  const cycleSignals = [];
  if (setCompletionRate?.planned > 0) {
    const completionPct = Math.round((setCompletionRate.completed / setCompletionRate.planned) * 100);
    const completionImpact = completionPct < 90 ? 9 : completionPct > 105 ? 7 : 6;
    cycleSignals.push({
      id: 'set-completion',
      category: 'execution',
      summary: `Set completion ${completionPct}%`,
      detail: `${setCompletionRate.completed}/${setCompletionRate.planned} sets completed`,
      impact: completionImpact,
      confidence: 9,
      novelty: 6,
      actionability: 9
    });
  }
  const allPRCount = prsThisCycle.length + bwPrsThisCycle.length;
  if (allPRCount > 0) {
    const prDetails = [
      ...prsThisCycle.slice(0, 4).map((pr) => `${pr.exerciseName} ${pr.weight}x${pr.reps}`),
      ...bwPrsThisCycle.slice(0, 2).map((pr) => `${pr.exerciseName} BW×${pr.reps}`)
    ];
    cycleSignals.push({
      id: 'cycle-prs',
      category: 'progress',
      summary: `${allPRCount} PR${allPRCount === 1 ? '' : 's'} this cycle`,
      detail: prDetails.join(', '),
      impact: Math.min(10, 5 + allPRCount),
      confidence: 9,
      novelty: 7,
      actionability: 8
    });
  }
  if (progressionDecisions.length > 0) {
    cycleSignals.push({
      id: 'progression-decisions',
      category: 'programming',
      summary: `${progressionDecisions.length} progression decisions auto-generated`,
      detail: progressionDecisions.slice(0, 3).map((d) => `${d.exerciseName}: ${d.action}`).join(', '),
      impact: 8,
      confidence: 8,
      novelty: 7,
      actionability: 9
    });
  }
  const recurringSwaps = swapPatterns.filter((sp) => sp.count >= 2);
  if (recurringSwaps.length > 0) {
    cycleSignals.push({
      id: 'exercise-swaps',
      category: 'adherence',
      summary: `${recurringSwaps.length} recurring exercise swap pattern${recurringSwaps.length === 1 ? '' : 's'}`,
      detail: recurringSwaps.slice(0, 2).map((sp) => `${sp.original} -> ${sp.replacement} (${sp.count}/${cycleSessions.length})`).join(', '),
      impact: 8,
      confidence: 8,
      novelty: 8,
      actionability: 9
    });
  }
  return {
    programName: program.name,
    cycleNumber: cycleWeekNumber,
    totalSessions: cycleSessions.length,
    sessions,
    prsThisCycle,
    bwPrsThisCycle,
    progressionDecisions,
    setCompletionRate,
    swapPatterns,
    cycleIntent,
    adaptationNote,
    previousCycles,
    exerciseTrends,
    cycleCardio: cycleCardio.length > 0 ? cycleCardio : null,
    avgRestingHR,
    avgHRV,
    latestVO2Max,
    avgSleepMins,
    latestBodyWeightKg,
    prioritySignals: rankPrioritySignals(cycleSignals),
    excludeNote: buildExcludeNote(exclude)
  };
}

export function checkpointContext(snapshot, programId, checkpointWeek, { exclude = new Set() } = {}) {
  const program = resolveProgramForQuery(snapshot, programId);
  if (!program) return null;

  const plans = snapshot.strengthPlans ?? [];
  const plan = plans.find(
    (p) => (p.status === 'active' || p.status === 'completed') && p.programId === program.id
  );
  if (!plan) return null;

  const totalWeeks = plan.durationWeeks ?? 8;
  const programExerciseNames = new Set(
    (program.days ?? [])
      .flatMap((day) => day.exercises ?? [])
      .map((exercise) => canonicalExerciseName(exercise.name ?? exercise.exerciseName))
  );

  const exercises = (plan.liftGoals ?? [])
    .filter((g) => {
      if (programExerciseNames.size === 0) {
        return true;
      }
      return programExerciseNames.has(canonicalExerciseName(g.exerciseDisplayName));
    })
    .map((g) => {
    const range = g.targetE1RM - g.startingE1RM;
    const gained = g.currentBestE1RM - g.startingE1RM;
    const progressPct = range > 0 ? Math.round((gained / range) * 100) : null;

    // Expected linear progress at this checkpoint
    const expectedE1RM = g.startingE1RM + range * (checkpointWeek / totalWeeks);
    const expectedGain = expectedE1RM - g.startingE1RM;

    let status;
    if (g.currentBestE1RM >= g.targetE1RM) {
      status = 'Goal Hit';
    } else if (expectedGain > 0) {
      const ratio = gained / expectedGain;
      if (ratio >= 1.1) status = 'Ahead';
      else if (ratio >= 0.9) status = 'On Track';
      else status = 'Behind';
    } else {
      status = 'On Track';
    }

    const entry = {
      name: g.exerciseDisplayName,
      startingE1RM: g.startingE1RM,
      currentE1RM: g.currentBestE1RM,
      targetE1RM: g.targetE1RM,
      progressPercent: progressPct,
      status
    };

    // If week 6 checkpoint, look up week 3 checkpoint data for delta
    if (checkpointWeek === 6 && Array.isArray(plan.checkpoints)) {
      const week3 = plan.checkpoints.find((cp) => cp.weekNumber === 3);
      if (week3) {
        const week3Lift = (week3.liftSnapshots ?? []).find(
          (ls) => ls.exerciseId === g.exerciseId
        );
        if (week3Lift && week3Lift.e1rmAtCheckpoint != null) {
          entry.deltaFromLastCheckpoint = g.currentBestE1RM - week3Lift.e1rmAtCheckpoint;
        }
      }
    }
      return entry;
    });

  // Gather recent cycle AI summaries
  const cycleSummariesArr = snapshot.cycleSummaries ?? [];
  const programCycleSummaries = cycleSummariesArr
    .filter((cs) => cs.programId === program.id && cs.aiSummary)
    .sort((a, b) => String(b.completedDate).localeCompare(String(a.completedDate)))
    .slice(0, 3);
  const previousCycleNotes = programCycleSummaries.map((cs) => cs.aiSummary);

  return {
    programName: program.name,
    checkpointWeek,
    totalWeeks,
    exercises,
    previousCycleNotes,
    excludeNote: buildExcludeNote(exclude)
  };
}

export function getGoalStatus(snapshot, { limit = 5 } = {}) {
  const activePlan = (snapshot.strengthPlans ?? []).find((plan) => plan.id === snapshot.activeStrengthPlanId)
    ?? (snapshot.strengthPlans ?? []).at(-1)
    ?? null;
  const rows = (activePlan?.liftGoals ?? []).slice(0, limit).map((goal) => ({
    exerciseName: goal.exerciseDisplayName ?? goal.exerciseName ?? goal.name,
    progressPercent: goal.progressPercent ?? null,
    currentBestE1RM: goal.currentBestE1RM ?? null,
    targetE1RM: goal.targetE1RM ?? null,
    hasLoggedData: goal.hasLoggedData ?? null
  }));

  return coachToolResult('get_goal_status', { limit }, {
    rows,
    facts: {
      planId: activePlan?.id ?? null,
      goalCount: activePlan?.liftGoals?.length ?? 0
    },
    sourceIds: activePlan?.id ? [activePlan.id] : [],
    sourceTimestamp: latestSourceTimestampFromDates([activePlan?.updatedAt, activePlan?.createdAt]),
    missingDataFlags: rows.length === 0 ? ['no_active_goal_status'] : []
  });
}

export function getCycleProgressionSummary(snapshot, { programId = null, limit = 8 } = {}) {
  const rows = cycleSummaryList(snapshot, programId).slice(0, limit);
  return coachToolResult('get_cycle_progression_summary', { programId, limit }, {
    rows,
    facts: {
      cycleCount: rows.length,
      coverageNote: 'Legacy cycle-summary archive only. Missing summaries do not mean no completed cycles.',
      totalProgressions: rows.reduce((sum, row) => sum + (row.progressionCount ?? 0), 0),
      totalSetsCompleted: rows.reduce((sum, row) => sum + (row.totalSetsCompleted ?? 0), 0),
      totalSetsPlanned: rows.reduce((sum, row) => sum + (row.totalSetsPlanned ?? 0), 0)
    },
    sourceIds: rows.map((row) => row.id),
    sourceTimestamp: latestSourceTimestampFromDates(rows.map((row) => row.completedDate)),
    missingDataFlags: rows.length === 0 ? ['no_cycle_summaries'] : []
  });
}

export function getProgramProgress(snapshot, {
  programId = null,
  since = null,
  today = new Date(),
  limitExercises = 10
} = {}) {
  const program = resolveProgramForQuery(snapshot, programId);
  const exerciseProgress = getExerciseProgressSummary(snapshot, {
    since,
    programId: program?.id ?? programId,
    sessionProgramId: program?.id ?? programId,
    limit: limitExercises,
    today
  });
  const cycles = getCycleProgressionSummary(snapshot, {
    programId: program?.id ?? programId,
    limit: 6
  });
  const trainingLoad = snapshot.healthMetrics?.trainingLoad ?? null;
  const rows = exerciseProgress.rows;
  const missingDataFlags = [];
  if (!program) missingDataFlags.push('no_active_program');
  missingDataFlags.push(...exerciseProgress.missingDataFlags, ...cycles.missingDataFlags);

  return coachToolResult('get_program_progress', {
    programId: program?.id ?? programId,
    since: exerciseProgress.facts.since,
    today: dateOnlyString(today),
    limitExercises
  }, {
    rows,
    facts: {
      programId: program?.id ?? null,
      programName: program?.name ?? null,
      currentWeek: currentProgramWeek(snapshot, program, today),
      currentDayIndex: program?.currentDayIndex ?? null,
      daysPerWeek: program?.daysPerWeek ?? program?.days?.length ?? null,
      completedCyclesCount: Number(program?.completedCyclesCount ?? 0),
      cycleSummary: cycles.facts,
      trainingLoad: trainingLoad ? {
        status: trainingLoad.status ?? null,
        last7Days: trainingLoad.last7Days ?? null,
        last28Days: trainingLoad.last28Days ?? null,
        readiness: trainingLoad.readiness ?? null
      } : null,
      exerciseCount: rows.length
    },
    sourceIds: uniqueArray([
      program?.id,
      ...exerciseProgress.sourceIds,
      ...cycles.sourceIds
    ].filter(Boolean)),
    sourceTimestamp: latestSourceTimestampFromDates([
      exerciseProgress.sourceTimestamp,
      cycles.sourceTimestamp
    ]),
    missingDataFlags: uniqueArray(missingDataFlags)
  });
}
