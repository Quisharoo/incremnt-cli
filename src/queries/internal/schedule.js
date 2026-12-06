import { createHash } from 'node:crypto';

import { dateOnly, isoWeekdayOf, shiftDate, WEEKDAY_NAMES } from './dates.js';
import { benchBlockHasEnded } from './program-resolution.js';

// Mirrors iOS ProgramScheduleMode: a rotation plan has no training weekdays, only an order.
// Absent or unknown values are the original calendar schedule.
export function isRotationPlan(program) {
  return program?.scheduleMode === 'rotation';
}

function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function contextDigest(value) {
  return `sha256:${createHash('sha256').update(stableStringify(value), 'utf8').digest('hex')}`;
}

export function weeklyCheckinContextDigest(context, { priorCommitment = null, coachCommitmentIds = [] } = {}) {
  if (!context || typeof context !== 'object') return null;
  const digestContext = { ...context };
  delete digestContext.digest;
  // Load multipliers in the activity tiles are presentation metadata.
  // The digest already covers the resulting volumes and the sampled lift evidence.
  for (const key of ['currentActivity', 'previousActivity']) {
    const activity = context[key];
    if (activity?.metrics && Object.hasOwn(activity.metrics, 'volumeLoadMultipliers')) {
      const metrics = { ...activity.metrics };
      delete metrics.volumeLoadMultipliers;
      digestContext[key] = { ...activity, metrics };
    }
  }
  // Later exports without changed training do not make a completed week stale.
  // Keep pre-end capture timestamps because they describe a real coverage gap.
  if (context.reviewEvidence?.dataCompleteness?.status === 'no_known_capture_gap') {
    digestContext.reviewEvidence = { ...context.reviewEvidence,
      dataCompleteness: { ...context.reviewEvidence.dataCompleteness, exportedAt: null } };
  }
  return contextDigest({
    ...digestContext,
    generationInputs: {
      priorCommitment: priorCommitment ? String(priorCommitment).trim() : null,
      coachCommitmentIds: Array.isArray(coachCommitmentIds)
        ? coachCommitmentIds.map(String).sort()
        : []
    }
  });
}

/**
 * Mirror of iOS DashboardSchedulingLogic for AI prompt builders.
 * Resolves the program's schedule position into one of:
 *   - 'catchUp'  — currentDayIndex's scheduled weekday already passed this week
 *                  and that index isn't in completedDayIndices.
 *   - 'today'    — currentDayIndex's scheduled weekday is today.
 *   - 'upcoming' — scheduled later this week or next.
 *   - 'rotation' — an any-day plan: currentDayIndex is up next whenever the
 *                  athlete trains. It has no date, weekday or missed state.
 *
 * Without this, the naive `(trainingWeekdays[currentDayIndex] - todayIso + 7) % 7`
 * surfaces a missed Friday session as "Friday (in 6 days)" the morning after.
 */
export function resolveProgramSchedule(program, now = new Date(), snapshot = null) {
  if (!program) return null;
  if (snapshot && benchBlockHasEnded(snapshot, program.id, now)) return null;
  if (isRotationPlan(program)) return resolveRotationSchedule(program);
  const resolved = resolveUnboundedProgramSchedule(program, now);
  if (!resolved || !snapshot) return resolved;
  // Do not advertise a next-week workout outside the block while still in its
  // last week. Catch-up within the window remains available.
  if (benchBlockHasEnded(snapshot, program.id, new Date(resolved.scheduledOn))) return null;
  if (resolved.nextScheduledSession && benchBlockHasEnded(snapshot, program.id,
    new Date(resolved.nextScheduledSession.scheduledOn))) {
    delete resolved.nextScheduledSession;
  }
  return resolved;
}

function resolveRotationSchedule(program) {
  const days = program.days ?? [];
  const dayIndex = program.currentDayIndex ?? 0;
  if (!Number.isInteger(dayIndex) || dayIndex < 0 || dayIndex >= days.length) return null;
  return { state: 'rotation', dayIndex, dayTitle: days[dayIndex]?.title ?? `Day ${dayIndex + 1}` };
}

function resolveUnboundedProgramSchedule(program, now) {
  const trainingWeekdays = program.trainingWeekdays ?? [];
  const days = program.days ?? [];
  const dayCount = days.length;
  if (dayCount === 0) return null;

  const currentDayIndex = program.currentDayIndex ?? 0;
  if (!Number.isInteger(currentDayIndex) || currentDayIndex < 0 || currentDayIndex >= dayCount) {
    return null;
  }
  const scheduledWeekday = trainingWeekdays[currentDayIndex];
  if (scheduledWeekday == null) return null;

  const todayIso = isoWeekdayOf(now);
  const completed = new Set(program.completedDayIndices ?? []);
  const dayTitle = days[currentDayIndex]?.title ?? `Day ${currentDayIndex + 1}`;

  // Mirror DashboardSchedulingLogic.shouldShowCatchUpWorkout: cycle has started
  // (some completions exist) and currentDayIndex itself isn't completed.
  const cycleStarted = completed.size > 0;
  const currentIncomplete = !completed.has(currentDayIndex);
  const nextScheduledSession = trainingWeekdays
    .map((weekday, dayIndex) => ({ weekday, dayIndex }))
    .filter(({ weekday, dayIndex }) => (
      dayIndex < dayCount
      && weekday > todayIso
      && !completed.has(dayIndex)
    ))
    .sort((a, b) => a.weekday - b.weekday)[0] ?? null;

  if (
    scheduledWeekday < todayIso
    && cycleStarted
    && currentIncomplete
  ) {
    const daysAgo = todayIso - scheduledWeekday;
    const resolved = {
      state: 'catchUp',
      dayIndex: currentDayIndex,
      dayTitle,
      scheduledWeekday,
      scheduledWeekdayName: WEEKDAY_NAMES[scheduledWeekday],
      scheduledOn: dateOnly(shiftDate(now, -daysAgo)),
      daysAgo
    };
    if (nextScheduledSession) {
      const daysUntil = nextScheduledSession.weekday - todayIso;
      resolved.nextScheduledSession = {
        state: 'upcoming',
        dayIndex: nextScheduledSession.dayIndex,
        dayTitle: days[nextScheduledSession.dayIndex]?.title ?? `Day ${nextScheduledSession.dayIndex + 1}`,
        scheduledWeekday: nextScheduledSession.weekday,
        scheduledWeekdayName: WEEKDAY_NAMES[nextScheduledSession.weekday],
        scheduledOn: dateOnly(shiftDate(now, daysUntil)),
        daysUntil
      };
    }
    return resolved;
  }

  let daysUntil = scheduledWeekday - todayIso;
  if (daysUntil < 0) daysUntil += 7;
  const state = daysUntil === 0 ? 'today' : 'upcoming';
  return {
    state,
    dayIndex: currentDayIndex,
    dayTitle,
    scheduledWeekday,
    scheduledWeekdayName: WEEKDAY_NAMES[scheduledWeekday],
    scheduledOn: dateOnly(shiftDate(now, daysUntil)),
    daysUntil
  };
}

export function formatScheduleLine(resolved) {
  if (!resolved) return null;
  if (resolved.state === 'rotation') {
    return `Up next: ${resolved.dayTitle}. This plan has no fixed training days: the athlete trains on any day and continues in order, so no session is missed or late.`;
  }
  if (resolved.state === 'catchUp') {
    const next = resolved.nextScheduledSession;
    const nextLine = next
      ? ` Next scheduled session: ${next.dayTitle} on ${next.scheduledWeekdayName} (${next.daysUntil === 1 ? 'tomorrow' : `in ${next.daysUntil} days`}).`
      : '';
    return `Missed scheduled session: ${resolved.dayTitle} (was ${resolved.scheduledWeekdayName} ${resolved.scheduledOn}, not completed). Available to catch up.${nextLine}`;
  }
  if (resolved.state === 'today') {
    return `Today's scheduled session: ${resolved.dayTitle} (${resolved.scheduledWeekdayName}).`;
  }
  const whenLabel = resolved.daysUntil === 1 ? 'tomorrow' : `in ${resolved.daysUntil} days`;
  return `Next scheduled session: ${resolved.dayTitle} on ${resolved.scheduledWeekdayName} (${whenLabel}).`;
}

export function completedThisCycleLines(program) {
  if (!program) return [];
  const completed = Array.from(new Set(program.completedDayIndices ?? []))
    .filter((idx) => Number.isInteger(idx))
    .sort((a, b) => a - b);
  if (completed.length === 0) return [];
  const days = program.days ?? [];
  const trainingWeekdays = isRotationPlan(program) ? [] : program.trainingWeekdays ?? [];
  const parts = completed.map((idx) => {
    const title = days[idx]?.title ?? `Day ${idx + 1}`;
    const wd = trainingWeekdays[idx];
    const wdName = wd != null ? WEEKDAY_NAMES[wd]?.slice(0, 3) : null;
    return wdName ? `${title} (${wdName})` : title;
  });
  return [`Completed this cycle: ${parts.join(', ')}.`];
}
