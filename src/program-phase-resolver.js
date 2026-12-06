// JS port of StrengthTrackerIOS/StrengthTrackerIOS/ProgramPhaseResolver.swift.
//
// Phase is resolved purely from (plan, date). Every cycle/checkpoint/weekly
// AI summary endpoint should ask this module for current/previous/next-week
// phase facts and attach them to the prompt context so the model never has
// to infer "is this a deload week" from session prose.
//
// The resolver duplicates the small Monday-normalisation math that the iOS
// `DashboardSchedulingLogic` uses internally rather than reusing wrapped
// week helpers — those take a `cycleWeek` argument that re-introduces the
// counter-vs-calendar leak the Swift refactor closed.

const MS_PER_DAY = 86_400_000;
const DEFAULT_TOTAL_WEEKS = 16;

const ProgramProgressionType = Object.freeze({
  build: 'build',
  deload: 'deload',
  peak: 'peak',
  benchmark: 'benchmark'
});

function startOfDay(date) {
  const copy = new Date(date.getTime());
  copy.setUTCHours(0, 0, 0, 0);
  return copy;
}

// ISO weekday: 1 (Mon) … 7 (Sun)
function isoWeekday(date) {
  const day = date.getUTCDay();
  return day === 0 ? 7 : day;
}

function normalizedPlanStartMonday(planStartDate) {
  const d = startOfDay(new Date(planStartDate));
  const iso = isoWeekday(d);
  const daysUntilMonday = (8 - iso) % 7;
  d.setUTCDate(d.getUTCDate() + daysUntilMonday);
  return d;
}

function mondayOf(date) {
  const d = startOfDay(new Date(date));
  const iso = isoWeekday(d);
  d.setUTCDate(d.getUTCDate() - (iso - 1));
  return d;
}

function weeksBetween(earlier, later) {
  const ms = later.getTime() - earlier.getTime();
  return Math.floor(ms / (7 * MS_PER_DAY));
}

function progressionTypeFromGenericRule(weekNumber, totalWeeks = DEFAULT_TOTAL_WEEKS) {
  if (weekNumber > 0 && weekNumber % 5 === 0) return ProgramProgressionType.deload;
  const normalized = Math.max(1, Math.min(weekNumber, totalWeeks));
  if (normalized === totalWeeks) return ProgramProgressionType.benchmark;
  if (totalWeeks >= 12 && normalized >= totalWeeks - 3) return ProgramProgressionType.peak;
  return ProgramProgressionType.build;
}

function planDurationWeeks(plan) {
  // plannedWeeks.length fallback covers snapshots from older iOS builds that omit durationWeeks
  const raw = Number(plan?.durationWeeks ?? plan?.plannedWeeks?.length ?? DEFAULT_TOTAL_WEEKS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_TOTAL_WEEKS;
}

function plannedPhase(plan, weekNumber) {
  if (!plan?.plannedWeeks?.length) {
    return progressionTypeFromGenericRule(weekNumber, planDurationWeeks(plan));
  }
  const safeDuration = planDurationWeeks(plan);
  const clamped = Math.max(1, Math.min(weekNumber, safeDuration));
  const found = plan.plannedWeeks.find((w) => Number(w.weekNumber) === clamped);
  return found?.phase ?? progressionTypeFromGenericRule(clamped, safeDuration);
}

function resolveGuided(program, plan, date) {
  const durationWeeks = planDurationWeeks(plan);
  const planMonday = normalizedPlanStartMonday(plan.startDate);
  const dateMonday = mondayOf(date);
  const offset = weeksBetween(planMonday, dateMonday);
  const unboundedWeek = Math.max(1, offset + 1);
  const displayWeek = unboundedWeek > durationWeeks
    ? durationWeeks
    : ((unboundedWeek - 1) % durationWeeks) + 1;
  const phase = plannedPhase(plan, displayWeek);
  const isDeload = phase === ProgramProgressionType.deload && unboundedWeek <= durationWeeks;
  return {
    phaseInstanceId: `plan:${plan.id}:week:${unboundedWeek}`,
    unboundedWeek,
    displayWeek,
    phase,
    isDeload,
    source: 'planned'
  };
}

function resolveFallback(program) {
  const durationWeeks = DEFAULT_TOTAL_WEEKS;
  const completedCycles = Number(program?.completedCyclesCount ?? 0);
  const unboundedWeek = Math.max(1, completedCycles + 1);
  const displayWeek = ((unboundedWeek - 1) % durationWeeks) + 1;
  const phase = progressionTypeFromGenericRule(displayWeek, durationWeeks);
  const isDeload = phase === ProgramProgressionType.deload && unboundedWeek <= durationWeeks;
  return {
    phaseInstanceId: `unguided:${program?.id ?? 'unknown'}:week:${unboundedWeek}`,
    unboundedWeek,
    displayWeek,
    phase,
    isDeload,
    source: 'fallback'
  };
}

/**
 * Resolve the program's phase as of `date`. Returns a `ProgramPhaseResolution`
 * with the same shape as the Swift struct.
 */
export function resolveProgramPhase(program, plan, date = new Date()) {
  if (!program) return null;
  if (plan && plan.benchFocus?.continuesAsOngoing !== true) return resolveGuided(program, plan, date);
  return resolveFallback(program);
}

/**
 * Build a phase-window context for AI prompts. Mirrors the Swift
 * `ProgramPhaseWindowContext`. Use the `programPhase` payload it returns as
 * a structured field on AI request bodies / prompt contexts so the model
 * never has to infer phase from session prose.
 */
export function programPhaseWindowContext(program, plan, summarizedRange, today = new Date()) {
  if (!program) return null;
  const current = resolveProgramPhase(program, plan, today);
  if (!current) return null;

  const offsetByDays = (date, days) => {
    const d = new Date(date);
    d.setUTCDate(d.getUTCDate() + days);
    return d;
  };

  const previous = resolveProgramPhase(program, plan, offsetByDays(today, -7));
  const next = resolveProgramPhase(program, plan, offsetByDays(today, 7));

  const stride = (range) => {
    if (!range) return [];
    const start = new Date(range.start);
    const end = new Date(range.end);
    if (end <= start) return [];
    const out = [];
    const seen = new Set();
    let cursor = mondayOf(start);
    let safety = 0;
    while (cursor <= end && safety < 1024) {
      const r = resolveProgramPhase(program, plan, cursor);
      if (r && !seen.has(r.phaseInstanceId)) {
        seen.add(r.phaseInstanceId);
        out.push(r);
      }
      cursor = offsetByDays(cursor, 7);
      safety += 1;
    }
    return out;
  };

  const phasesInRange = stride(summarizedRange);

  let priorRangePhases = [];
  if (summarizedRange) {
    // Use exact millisecond duration (mirrors Swift's DateInterval.duration)
    // so non-day-aligned ranges don't shift the prior window by a fractional
    // day via setUTCDate quirks.
    const summarizedStart = new Date(summarizedRange.start);
    const summarizedEnd = new Date(summarizedRange.end);
    const durationMs = summarizedEnd.getTime() - summarizedStart.getTime();
    if (durationMs > 0) {
      const priorEnd = summarizedStart;
      const priorStart = new Date(priorEnd.getTime() - durationMs);
      priorRangePhases = stride({ start: priorStart, end: priorEnd });
    }
  }

  const isPostDeloadReturn = !current.isDeload && previous?.phase === ProgramProgressionType.deload;

  return {
    current,
    previousWeek: previous,
    nextWeek: next,
    summarizedRange: summarizedRange
      ? { start: new Date(summarizedRange.start).toISOString(), end: new Date(summarizedRange.end).toISOString() }
      : null,
    phasesInRange,
    previousRangePhases: priorRangePhases,
    isPostDeloadReturn: Boolean(isPostDeloadReturn)
  };
}
