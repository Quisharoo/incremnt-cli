// Program / strength-plan resolution and recovery-outcome derivation.
//
// Shared across the programs, sessions, and weekly domains (active-program
// resolution, phase lookup, recovery summaries), so it lives in internal/ with no
// back-imports from domain modules. Depends only on the external phase resolver
// and the shared date helper.
import { resolveProgramPhase } from '../../program-phase-resolver.js';
import { completionDateForSession } from './dates.js';

export function planFinishDate(plan) {
  if (!isResolvableStrengthPlan(plan)) return null;
  const durationWeeks = Number(plan.durationWeeks ?? plan.plannedWeeks?.length ?? 0);
  if (!Number.isFinite(durationWeeks) || durationWeeks <= 0) return null;
  const finish = new Date(plan.startDate);
  finish.setUTCDate(finish.getUTCDate() + (Math.floor(durationWeeks) * 7));
  return Number.isNaN(finish.getTime()) ? null : finish;
}

export function completedLinkedPlanHasEnded(snapshot, programId, date = new Date()) {
  if (!programId) return false;
  if (activeStrengthPlanForProgram(snapshot, programId)) return false;
  return (snapshot.strengthPlans ?? []).some((plan) => {
    if (plan.programId !== programId || plan.status !== 'completed' || plan.benchFocus?.continuesAsOngoing === true) return false;
    const finish = planFinishDate(plan);
    return finish !== null && date >= finish;
  });
}

export function effectiveActiveProgramId(snapshot, date = new Date()) {
  const activeProgramId = snapshot.activeProgramId ?? null;
  if (!activeProgramId) return null;
  return completedLinkedPlanHasEnded(snapshot, activeProgramId, date) ? null : activeProgramId;
}

export function resolveProgramForQuery(snapshot, programId) {
  const programs = snapshot.programs ?? [];
  if (programs.length === 0) return null;
  if (programId) {
    return programs.find((p) => p.id === programId) ?? null;
  }
  const activeId = effectiveActiveProgramId(snapshot);
  if (activeId) {
    return programs.find((p) => p.id === activeId) ?? programs[0];
  }
  if (snapshot.activeProgramId) return null;
  return programs[0];
}

export function activeStrengthPlanForProgram(snapshot, programId) {
  const plans = snapshot.strengthPlans ?? [];
  return plans.find((plan) => plan.status === 'active' && plan.programId === programId)
    ?? null;
}

// Mirror StrengthPlanStore.programForScheduledTraining without hiding the saved
// programme from read-only detail/history queries. Finishing the date window does
// not change plan.status; continuation is an explicit athlete choice.
export function benchBlockHasEnded(snapshot, programId, date = new Date()) {
  const plan = activeStrengthPlanForProgram(snapshot, programId)
    ?? (snapshot.strengthPlans ?? []).filter((candidate) => candidate.programId === programId)
      .sort((left, right) => Date.parse(right.startDate) - Date.parse(left.startDate))[0];
  if (!plan?.benchFocus || plan.benchFocus.continuesAsOngoing === true) return false;
  const finish = planFinishDate(plan);
  return finish !== null && date >= finish;
}

export function isResolvableStrengthPlan(plan) {
  return Boolean(plan?.startDate && Number.isFinite(Date.parse(plan.startDate)));
}

export function resolveCurrentProgramPhase(snapshot, program, date = new Date()) {
  if (!program) return null;
  const activePlan = activeStrengthPlanForProgram(snapshot, program.id);
  const plan = isResolvableStrengthPlan(activePlan) ? activePlan : null;
  try {
    return resolveProgramPhase(program, plan, date);
  } catch (err) {
    console.error('[resolveCurrentProgramPhase] unexpected resolver error', err);
    return null;
  }
}

export function currentProgramWeek(snapshot, program, today = new Date()) {
  if (!program) return null;
  return resolveCurrentProgramPhase(snapshot, program, today instanceof Date ? today : new Date(today))?.displayWeek
    ?? (Number(program.completedCyclesCount ?? 0) + 1);
}

export function recoveryOutcomeActionForRawValue(rawValue) {
  switch (rawValue) {
    case 'recoveryRearrangedMissedWorkouts':
      return 'rearrangeMissedWorkouts';
    case 'recoverySkipMissedWorkouts':
      return 'skipMissedWorkouts';
    case 'recoveryPauseHolidayMode':
      return 'pauseHolidayMode';
    default:
      return null;
  }
}

export function recoveryOutcomeActionForGoalAdjustment(action) {
  switch (action) {
    case 'skipMissedWorkouts':
      return 'skipMissedWorkouts';
    case 'pauseHolidayMode':
      return 'pauseHolidayMode';
    default:
      return null;
  }
}

export function goalAdjustmentActionForRecoveryOutcome(action) {
  switch (action) {
    case 'rearrangeMissedWorkouts':
      return null;
    case 'skipMissedWorkouts':
      return 'skipMissedWorkouts';
    case 'pauseHolidayMode':
      return 'pauseHolidayMode';
    default:
      return null;
  }
}

export function latestTimestamp(values) {
  return values
    .map((value) => {
      const parsed = Date.parse(String(value));
      return Number.isNaN(parsed) ? null : parsed;
    })
    .filter((value) => value != null)
    .reduce((latest, value) => Math.max(latest, value), Number.NEGATIVE_INFINITY);
}

export function isRecoveryOutcomeFresh({ effectiveAt, latestProgramAdaptation, sessions }) {
  const effectiveAtMs = Date.parse(String(effectiveAt));
  if (Number.isNaN(effectiveAtMs)) return false;

  const latestAdaptationMs = latestProgramAdaptation?.occurredAt != null
    ? Date.parse(String(latestProgramAdaptation.occurredAt))
    : Number.NEGATIVE_INFINITY;
  if (!Number.isNaN(latestAdaptationMs) && latestAdaptationMs > effectiveAtMs) {
    return false;
  }

  const latestSessionMs = latestTimestamp((sessions ?? []).map((session) => completionDateForSession(session)));
  if (latestSessionMs !== Number.NEGATIVE_INFINITY && latestSessionMs > effectiveAtMs) {
    return false;
  }

  return true;
}

export function targetEffectForRecoveryOutcome(action, effectiveAt, adjustedGoals) {
  const expectedGoalAction = goalAdjustmentActionForRecoveryOutcome(action);
  if (!expectedGoalAction) {
    return 'unchanged';
  }

  const hasMatchingAdjustment = adjustedGoals.some((goal) =>
    goal.goalAdjustmentAction === expectedGoalAction && goal.goalAdjustedAt === effectiveAt
  );
  return hasMatchingAdjustment ? 'adjusted' : 'unchanged';
}

export function buildRecoveryOutcomeSummary({
  actionTaken,
  targetEffect,
  effectiveAt,
  currentDayIndex,
  currentDayTitle,
  plannedSessionsPerWeek
}) {
  const sessionCount = Math.max(Number(plannedSessionsPerWeek) || 0, 1);
  const workoutNumber = Math.min(Math.max(Number(currentDayIndex ?? 0) + 1, 1), sessionCount);

  const scheduleLine = (() => {
    switch (actionTaken) {
      case 'rearrangeMissedWorkouts':
        return 'Missed workouts were rearranged.';
      case 'skipMissedWorkouts':
        return 'Missed workouts were skipped.';
      case 'pauseHolidayMode':
        return 'Holiday mode cleared the missed workouts and kept your finish date fixed.';
      default:
        return 'Recovery updated.';
    }
  })();

  const targetLine = targetEffect === 'adjusted'
    ? 'Targets were adjusted for this block.'
    : 'Targets stayed the same.';

  const nextStepLine = (() => {
    switch (actionTaken) {
      case 'rearrangeMissedWorkouts':
        return currentDayTitle
          ? `Resume with your next unfinished day: ${currentDayTitle}.`
          : 'Resume with your next unfinished day.';
      case 'skipMissedWorkouts':
      case 'pauseHolidayMode':
        return currentDayTitle
          ? `Continue with this week's plan, starting with ${currentDayTitle}.`
          : "Continue with this week's plan.";
      default:
        return currentDayTitle
          ? `Continue with ${currentDayTitle}.`
          : "Continue with this week's plan.";
    }
  })();

  const compactScheduleLine = (() => {
    switch (actionTaken) {
      case 'rearrangeMissedWorkouts':
        return 'Missed workouts rearranged';
      case 'skipMissedWorkouts':
        return 'Missed workouts skipped';
      case 'pauseHolidayMode':
        return 'Holiday mode applied';
      default:
        return 'Recovery updated';
    }
  })();

  const compactTargetLine = targetEffect === 'adjusted'
    ? 'Targets adjusted for this block'
    : 'Targets unchanged';

  const compactNextStepLine = currentDayTitle
    ? `Resume with workout ${workoutNumber} of ${sessionCount}: ${currentDayTitle}`
    : `Resume with workout ${workoutNumber} of ${sessionCount} this week`;

  return {
    actionTaken,
    targetEffect,
    effectiveAt,
    scheduleLine,
    targetLine,
    nextStepLine,
    compactScheduleLine,
    compactTargetLine,
    compactNextStepLine
  };
}

export function deriveRecoveryOutcome(snapshot, program) {
  if (!program) return null;

  const sessions = snapshot.sessions ?? [];
  const activePlan = activeStrengthPlanForProgram(snapshot, program.id);
  const adjustedGoals = (activePlan?.liftGoals ?? [])
    .filter((goal) => goal.goalAdjustmentAction && goal.goalAdjustedAt)
    .sort((left, right) => Date.parse(String(right.goalAdjustedAt)) - Date.parse(String(left.goalAdjustedAt)));

  const latestProgramAdaptation = Array.isArray(program.adaptationEvents) && program.adaptationEvents.length > 0
    ? program.adaptationEvents[0]
    : null;
  const recoveryEvent = (program.adaptationEvents ?? []).find((event) => recoveryOutcomeActionForRawValue(event.actionRawValue));

  if (recoveryEvent) {
    const actionTaken = recoveryOutcomeActionForRawValue(recoveryEvent.actionRawValue);
    if (
      actionTaken &&
      isRecoveryOutcomeFresh({
        effectiveAt: recoveryEvent.occurredAt,
        latestProgramAdaptation,
        sessions
      })
    ) {
      return buildRecoveryOutcomeSummary({
        actionTaken,
        targetEffect: targetEffectForRecoveryOutcome(actionTaken, recoveryEvent.occurredAt, adjustedGoals),
        effectiveAt: recoveryEvent.occurredAt,
        currentDayIndex: program.currentDayIndex ?? 0,
        currentDayTitle: program.days?.[program.currentDayIndex ?? 0]?.title ?? null,
        plannedSessionsPerWeek: program.daysPerWeek ?? program.days?.length ?? 0
      });
    }
  }

  const latestAdjustedGoal = adjustedGoals[0];
  if (
    latestAdjustedGoal?.goalAdjustedAt &&
    latestAdjustedGoal?.goalAdjustmentAction &&
    isRecoveryOutcomeFresh({
      effectiveAt: latestAdjustedGoal.goalAdjustedAt,
      latestProgramAdaptation,
      sessions
    })
  ) {
    const actionTaken = recoveryOutcomeActionForGoalAdjustment(latestAdjustedGoal.goalAdjustmentAction);
    if (actionTaken) {
      return buildRecoveryOutcomeSummary({
        actionTaken,
        targetEffect: 'adjusted',
        effectiveAt: latestAdjustedGoal.goalAdjustedAt,
        currentDayIndex: program.currentDayIndex ?? 0,
        currentDayTitle: program.days?.[program.currentDayIndex ?? 0]?.title ?? null,
        plannedSessionsPerWeek: program.daysPerWeek ?? program.days?.length ?? 0
      });
    }
  }

  return null;
}

// A Coach block: the programme runs durationWeeks from its start, then keeps
// running unchanged. Weeks are Monday-start calendar weeks counted from the week
// containing the start day, as the app counts them. startDay is the athlete's
// local day; older payloads only carry the startDate instant.
const DAY_MS = 86400000;
const dayNumber = isoDay => Date.parse(`${isoDay}T00:00:00Z`) / DAY_MS;
const isoFromDayNumber = day => new Date(day * DAY_MS).toISOString().slice(0, 10);

export function programBlockView(program, today = new Date()) {
  const block = program?.block;
  const ongoing = block != null && block.durationWeeks == null;
  const weeks = ongoing ? null : Number(block?.durationWeeks);
  const startDay = typeof block?.startDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(block.startDay) ? block.startDay
    : block?.startDate && Number.isFinite(new Date(block.startDate).getTime()) ? new Date(block.startDate).toISOString().slice(0, 10) : null;
  if (!startDay || !Number.isFinite(dayNumber(startDay)) || (!ongoing && (!Number.isInteger(weeks) || weeks < 1))) return null;
  const todayDay = typeof today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(today) ? today : new Date(today).toISOString().slice(0, 10);
  const start = dayNumber(startDay);
  const firstMonday = start - ((new Date(start * DAY_MS).getUTCDay() + 6) % 7);
  const finish = firstMonday + weeks * 7;
  const now = dayNumber(todayDay);
  if (ongoing) return { startDate: startDay, durationWeeks: null, status: block.pendingStart === true || now < start ? 'queued' : 'ongoing' };
  const status = block.pendingStart === true || now < start ? 'queued' : now >= finish ? 'finished' : 'running';
  return { startDate: startDay, durationWeeks: weeks, finishDate: isoFromDayNumber(finish), status,
    ...(status === 'running' ? { week: Math.min(weeks, Math.floor((now - firstMonday) / 7) + 1) } : {}) };
}
