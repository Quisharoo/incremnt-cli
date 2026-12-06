import { weeklyReviewEvidence } from './internal/weekly-review-evidence.js';
import { selectWeeklyReviewHeadline } from './internal/weekly-review-headline.js';
import { completionDateForSession, isIsoDateOnly, isoDateOffset } from './internal/dates.js';
import { scoreComponentNumber } from './internal/score.js';
import { weeklyCheckinContextDigest } from './internal/schedule.js';
import { completedSessionVolume } from './internal/session-processing.js';
import { contributingLoadMultiplier } from './internal/sets.js';

export function weeklyCheckinContext(
  snapshot,
  accountId,
  {
    now: providedNow,
    todayIso: providedTodayIso,
    weekStartIso: providedWeekStartIso,
    previousCutoff: providedPreviousCutoff,
    cutoff: providedCutoff,
    timezoneId
  } = {}
) {
  if (!snapshot) return null;
  const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
  const now = providedNow instanceof Date && !Number.isNaN(providedNow.getTime())
    ? providedNow
    : new Date();
  const isoDatePattern = /^\d{4}-\d{2}-\d{2}$/;
  const todayIso = isoDatePattern.test(String(providedTodayIso ?? ''))
    ? String(providedTodayIso)
    : now.toISOString().slice(0, 10);
  const explicitCutoff = providedCutoff instanceof Date && !Number.isNaN(providedCutoff.getTime())
    ? new Date(providedCutoff)
    : null;
  const cutoff = explicitCutoff ?? new Date(now);
  if (!explicitCutoff) {
    cutoff.setUTCHours(0, 0, 0, 0);
    cutoff.setUTCDate(cutoff.getUTCDate() - 7);
  }
  const weekStartIso = isoDatePattern.test(String(providedWeekStartIso ?? ''))
    ? String(providedWeekStartIso)
    : cutoff.toISOString().slice(0, 10);
  const previousCutoff = providedPreviousCutoff instanceof Date
    ? providedPreviousCutoff : new Date(cutoff.getTime() - 7 * 86400000);
  const previousStartIso = isoDateOffset(weekStartIso, -7);
  const weekSessions = [];
  const priorSessions = [];
  const previousWeekSessions = [];
  const observedSessions = [];
  for (const session of sessions) {
    const completion = completionDateForSession(session);
    if (!completion) continue;
    const dt = new Date(completion);
    if (Number.isNaN(dt.getTime())) continue;

    // Legacy completions already encode a local day. Compare them with the
    // report's calendar dates so a UTC offset cannot move them across weeks.
    const dateOnly = isIsoDateOnly(completion);
    const beforeWeek = dateOnly ? completion < weekStartIso : dt < cutoff;
    if (beforeWeek) {
      priorSessions.push(session);
      if (dateOnly ? completion >= previousStartIso : dt >= previousCutoff) {
        previousWeekSessions.push(session);
      }
    }
    if (dateOnly ? completion <= todayIso : dt < now) {
      observedSessions.push({ session, dt });
      if (!beforeWeek) weekSessions.push(session);
    }
  }
  const currentActivity = weeklyActivity(weekSessions);
  const previousActivity = weeklyActivity(previousWeekSessions);

  // Volume + adherence
  let totalVolume = 0;
  let completedSets = 0;
  let plannedSets = 0;
  for (const s of weekSessions) {
    const v = completedSessionVolume(s);
    if (Number.isFinite(v)) totalVolume += v;
    for (const ex of s.exercises ?? []) {
      const sets = ex.sets ?? [];
      plannedSets += sets.length;
      completedSets += sets.filter((st) => st.isComplete).length;
    }
  }
  const adherencePct = plannedSets > 0 ? Math.round((completedSets / plannedSets) * 100) : null;

  // PRs this week: best e1RM per exercise in the week vs prior best.
  const estE1RM = (w, r) => (w > 0 && r > 0 ? w * (1 + r / 30) : 0);
  const priorBest = new Map();
  for (const s of priorSessions) {
    for (const ex of s.exercises ?? []) {
      const name = ex.name;
      if (!name) continue;
      let best = priorBest.get(name) ?? 0;
      for (const set of ex.sets ?? []) {
        if (!set.isComplete || set.isWarmup) continue;
        const e = estE1RM(Number(set.weight ?? 0), Number(set.reps ?? 0));
        if (e > best) best = e;
      }
      priorBest.set(name, best);
    }
  }
  const prs = [];
  const weekBest = new Map();
  for (const s of weekSessions) {
    for (const ex of s.exercises ?? []) {
      const name = ex.name;
      if (!name) continue;
      let best = weekBest.get(name) ?? { e1RM: 0, weight: 0, reps: 0 };
      for (const set of ex.sets ?? []) {
        if (!set.isComplete || set.isWarmup) continue;
        const weight = Number(set.weight ?? 0);
        const reps = Number(set.reps ?? 0);
        const e = estE1RM(weight, reps);
        if (e > best.e1RM) best = { e1RM: e, weight, reps };
      }
      weekBest.set(name, best);
    }
  }
  // Debut vs PR: an exercise with no prior completed-set history (prior <= 0)
  // is a first-ever baseline, not a personal record. Counting debuts as PRs
  // inflates progress and masks genuine stalls, so we surface them separately.
  // (Bodyweight exercises have e1RM 0 and never enter this loop.)
  const debuts = [];
  for (const [name, best] of weekBest) {
    if (best.e1RM <= 0) continue;
    const prior = priorBest.get(name) ?? 0;
    if (prior <= 0) {
      debuts.push({ exerciseName: name, weight: best.weight, reps: best.reps, estimatedOneRM: Math.round(best.e1RM * 10) / 10, isDebut: true });
      continue;
    }
    if (best.e1RM > prior + 0.01) {
      prs.push({ exerciseName: name, weight: best.weight, reps: best.reps, estimatedOneRM: Math.round(best.e1RM * 10) / 10 });
    }
  }

  // Stalled exercises: e1RM hasn't increased in 3+ consecutive weeks.
  // Use the same end boundary as the current week.
  const stalled = [];
  const byExercise = new Map();
  for (const { session, dt } of observedSessions) {
    for (const ex of session.exercises ?? []) {
      if (!ex.name) continue;
      let top = 0;
      for (const set of ex.sets ?? []) {
        if (!set.isComplete || set.isWarmup) continue;
        const e = estE1RM(Number(set.weight ?? 0), Number(set.reps ?? 0));
        if (e > top) top = e;
      }
      if (top <= 0) continue;
      if (!byExercise.has(ex.name)) byExercise.set(ex.name, []);
      byExercise.get(ex.name).push({ dt, e1RM: top });
    }
  }
  for (const [name, points] of byExercise) {
    if (points.length < 3) continue;
    points.sort((a, b) => a.dt - b.dt);
    const recent = points.slice(-6); // last 6 data points across weeks
    if (recent.length < 3) continue;
    const maxEarly = Math.max(...recent.slice(0, Math.max(1, recent.length - 2)).map((p) => p.e1RM));
    const maxLate = Math.max(...recent.slice(-2).map((p) => p.e1RM));
    if (maxLate <= maxEarly + 0.01) {
      stalled.push({ exerciseName: name, recentE1RM: Math.round(maxLate * 10) / 10 });
    }
  }

  // Bodyweight slope (7-day) from exported HealthKit metrics, with legacy fallback.
  let bodyweightDelta = null;
  const log = Array.isArray(snapshot.healthMetrics?.bodyWeight)
    ? snapshot.healthMetrics.bodyWeight
    : Array.isArray(snapshot.bodyWeightLog)
      ? snapshot.bodyWeightLog
      : [];
  if (log.length >= 2) {
    const sorted = log
      .slice()
      .filter((e) => e && e.date && Number.isFinite(Number(e.value ?? e.weight)))
      .sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const recent = sorted.filter((e) => {
      const dt = new Date(e.date);
      return !Number.isNaN(dt.getTime()) && dt >= cutoff && dt < now;
    });
    if (recent.length >= 2) {
      const first = Number(recent[0].value ?? recent[0].weight);
      const last = Number(recent[recent.length - 1].value ?? recent[recent.length - 1].weight);
      bodyweightDelta = Math.round((last - first) * 10) / 10;
    }
  }

  // Prior commitment from typed coach_commitments storage (caller may inject).
  const context = {
    accountId,
    todayIso,
    weekRangeIso: { start: weekStartIso, end: todayIso },
    sessionCount: weekSessions.length,
    currentActivity,
    previousActivity,
    reviewEvidence: weeklyReviewEvidence(snapshot, weekSessions, priorSessions, now, timezoneId),
    comparisonWindow: { startDate: previousStartIso, endDate: isoDateOffset(weekStartIso, -1) },
    totalVolume: Math.round(totalVolume),
    adherencePct,
    plannedSets,
    completedSets,
    prsThisWeek: prs.sort(compareWeeklyExerciseEvidence),
    debutsThisWeek: debuts.sort(compareWeeklyExerciseEvidence),
    stalledExercises: stalled.sort(compareWeeklyExerciseEvidence).slice(0, 5),
    bodyweightDeltaKg: bodyweightDelta,
    // Placeholder for injection by the handler; not a secret, just coherent.
    priorCommitment: null,
  };
  context.digest = weeklyCheckinContextDigest(context);
  return context;
}

// A stable, factual weekly artifact. Coach prose can discuss this report, but
// neither the facts nor the takeaway depend on parsing generated text.
/**
 * @typedef {'capture_gap' | 'repeated_decline' | 'invalid_comparison' | 'unmarked_opener' | 'comparable_progress' | 'logged_count'} WeeklyReviewHeadlineKind
 * @typedef {{date: string, exerciseName?: string, sets?: {weight: number, reps: number}[], warnings?: string[], sessionCount?: number, sessionId?: string}} WeeklyReviewHeadlineProof
 * @typedef {{kind: WeeklyReviewHeadlineKind, line: string, proofRows: WeeklyReviewHeadlineProof[], referenceStep?: string, captureCutoff?: string}} WeeklyReviewHeadline
 * Proof is oldest-first. Lift rows carry the source timestamp and ordered sets
 * with recorded kg. Count proof carries the inclusive review end and workout
 * count. Capture proof carries the inclusive review end and exact ISO cutoff.
 * `headline` is additive in v1. Earlier saved reports may omit it.
 */
export function buildWeeklyReviewReport(context, {
  timezoneId = 'UTC',
  generatedAt = new Date().toISOString(),
} = {}) {
  if (!context?.weekRangeIso?.start || !context?.weekRangeIso?.end) return null;
  const prs = (context.prsThisWeek ?? []).slice(0, 3).map((pr) => ({
    exerciseName: pr.exerciseName,
    weight: pr.weight,
    reps: pr.reps,
  }));
  const stalledExercises = (context.stalledExercises ?? [])
    .slice(0, 3).map((exercise) => exercise.exerciseName);
  const sessionCount = Number(context.sessionCount) || 0;
  const volumeLoadMultipliers = context.currentActivity?.metrics?.volumeLoadMultipliers;
  const takeaway = sessionCount === 0
    ? 'No workouts were logged in this training week.'
    : prs.length > 0
      ? `${prs[0].exerciseName} reached a new estimated best this week.`
      : stalledExercises.length > 0
        ? `${stalledExercises[0]} is worth watching next week.`
        : `${sessionCount} workout${sessionCount === 1 ? '' : 's'} logged this week.`;

  const report = {
    version: 1,
    window: {
      startDate: context.weekRangeIso.start,
      endDate: context.weekRangeIso.end,
      timezoneId,
    },
    generatedAt,
    sourceDigest: context.digest ?? weeklyCheckinContextDigest(context),
    metrics: {
      sessionCount,
      completedSets: Number(context.completedSets) || 0,
      plannedSetsInLoggedWorkouts: Number(context.plannedSets) || 0,
      totalVolumeKg: Number(context.totalVolume) || 0,
      ...(volumeLoadMultipliers ? { volumeLoadMultipliers } : {}),
      durationSeconds: context.currentActivity?.durationSeconds ?? null,
      durationSessionCount: context.currentActivity?.durationSessionCount ?? 0,
    },
    reviewEvidence: context.reviewEvidence ?? null,
    comparison: context.previousActivity ? {
      window: context.comparisonWindow ?? null,
      metrics: context.previousActivity.metrics,
      durationSeconds: context.previousActivity.durationSeconds,
      durationSessionCount: context.previousActivity.durationSessionCount,
    } : null,
    muscleGroups: context.currentActivity ? [...new Set([
      ...Object.keys(context.currentActivity.muscleSets), ...Object.keys(context.previousActivity?.muscleSets ?? {}),
    ])].map(name => ({ name, completedSets: context.currentActivity.muscleSets[name] ?? 0,
      previousCompletedSets: context.previousActivity?.muscleSets[name] ?? 0,
    })).sort((a, b) => b.completedSets - a.completedSets || a.name.localeCompare(b.name)) : [],
    evidence: { prs, stalledExercises },
    takeaway,
  };
  return { ...report, headline: selectWeeklyReviewHeadline(report) };
}

function weeklyActivity(sessions) {
  let completedSets = 0;
  let plannedSets = 0;
  let totalVolumeKg = 0;
  let durationSeconds = 0;
  let durationSessionCount = 0;
  const muscleSets = {};
  const volumeLoadMultipliers = new Set();
  let hasSummaryOnlyVolume = false;
  for (const session of sessions) {
    const volume = completedSessionVolume(session) || 0;
    totalVolumeKg += volume;
    if (!session.exercises?.length && volume !== 0) hasSummaryOnlyVolume = true;
    const duration = session.summary?.durationSeconds;
    if (typeof duration === 'number' && Number.isFinite(duration) && duration >= 0) {
      durationSeconds += duration;
      durationSessionCount += 1;
    }
    for (const exercise of session.exercises ?? []) {
      const sets = exercise.sets ?? [];
      const loadMultiplier = contributingLoadMultiplier(sets, exercise.volumeSemantics);
      if (loadMultiplier !== null) volumeLoadMultipliers.add(loadMultiplier);
      plannedSets += sets.length;
      completedSets += sets.filter(set => set.isComplete).length;
      const working = sets.filter(set => set.isComplete && !set.isWarmup).length;
      const muscle = typeof exercise.muscleGroup === 'string' && exercise.muscleGroup.trim()
        ? exercise.muscleGroup.trim() : 'Other';
      if (working) muscleSets[muscle] = (muscleSets[muscle] ?? 0) + working;
    }
  }
  const multipliers = [...volumeLoadMultipliers].sort((a, b) => a - b);
  return {
    metrics: {
      sessionCount: sessions.length, completedSets, plannedSetsInLoggedWorkouts: plannedSets,
      totalVolumeKg: Math.round(totalVolumeKg),
      ...(hasSummaryOnlyVolume && !multipliers.length ? {} : { volumeLoadMultipliers: multipliers }),
    },
    durationSeconds: durationSessionCount ? Math.round(durationSeconds) : null,
    durationSessionCount, muscleSets,
  };
}

function compareWeeklyExerciseEvidence(left, right) {
  const nameOrder = String(left?.exerciseName ?? '').localeCompare(String(right?.exerciseName ?? ''));
  if (nameOrder !== 0) return nameOrder;
  const leftWeight = Number(left?.weight ?? left?.recentE1RM ?? left?.estimatedOneRM ?? 0);
  const rightWeight = Number(right?.weight ?? right?.recentE1RM ?? right?.estimatedOneRM ?? 0);
  if (leftWeight !== rightWeight) return leftWeight - rightWeight;
  return Number(left?.reps ?? 0) - Number(right?.reps ?? 0);
}

// ---------- Weekly score digest (onemore-3s7j) ----------
// Pure derivation: given the existing weekly check-in context (sessions,
// volume, adherence, PRs, stalled lifts, bodyweight delta) plus the last week
// of score_snapshots rows from the DB, build the row that backs the iOS
// digest card. The card is glanceable and rule-based — no LLM call here.
//
// scoreSnapshots argument: array of { snapshotAt, score, components } rows,
// ordered DESC by snapshotAt (i.e. listScoreSnapshots default ordering).
export function buildWeeklyScoreDigest(weeklyContext, scoreSnapshots) {
  if (!weeklyContext) return null;
  const rows = Array.isArray(scoreSnapshots) ? scoreSnapshots : [];
  if (rows.length === 0) return null;

  const weekStart = weeklyContext.weekRangeIso?.start;
  const weekEnd = weeklyContext.weekRangeIso?.end;
  if (!weekStart || !weekEnd) return null;

  const inWeek = (iso) => {
    const d = String(iso ?? '').slice(0, 10);
    return d >= weekStart && d <= weekEnd;
  };

  const latestInWeek = rows.find((r) => inWeek(r.snapshotAt));
  if (!latestInWeek) return null;

  // Earliest prior row to compute a delta against. "Prior" means strictly
  // before the start of the digest week, capped at the most recent such row.
  const priorRow = rows.find((r) => String(r.snapshotAt ?? '').slice(0, 10) < weekStart);

  const components = latestInWeek.components ?? {};
  const priorComponents = priorRow?.components ?? {};
  const componentsDelta = {};
  const keys = new Set([...Object.keys(components), ...Object.keys(priorComponents)]);
  for (const key of keys) {
    const now = scoreComponentNumber(components[key]);
    const before = scoreComponentNumber(priorComponents[key]);
    if (Number.isFinite(now) && Number.isFinite(before)) {
      componentsDelta[key] = Math.round((now - before) * 10) / 10;
    }
  }

  const scoreDelta = priorRow && Number.isFinite(Number(priorRow.score))
    ? Math.round(Number(latestInWeek.score) - Number(priorRow.score))
    : null;

  const signals = {
    sessionCount: weeklyContext.sessionCount ?? 0,
    totalVolume: weeklyContext.totalVolume ?? 0,
    adherencePct: weeklyContext.adherencePct ?? null,
    prCount: Array.isArray(weeklyContext.prsThisWeek) ? weeklyContext.prsThisWeek.length : 0,
    topPr: Array.isArray(weeklyContext.prsThisWeek) && weeklyContext.prsThisWeek.length > 0
      ? weeklyContext.prsThisWeek[0]
      : null,
    topStalledExercise: Array.isArray(weeklyContext.stalledExercises) && weeklyContext.stalledExercises.length > 0
      ? weeklyContext.stalledExercises[0].exerciseName
      : null,
    bodyweightDeltaKg: weeklyContext.bodyweightDeltaKg ?? null,
  };

  return {
    weekStart,
    weekEnd,
    score: Math.round(Number(latestInWeek.score)),
    scoreDelta,
    components,
    componentsDelta,
    signals,
    observation: weeklyScoreDigestObservation({ signals, componentsDelta, scoreDelta }),
    sourceSnapshotId: latestInWeek.id != null ? String(latestInWeek.id) : null,
  };
}

// Rule-based observation. Picks the single most useful sentence for the card.
// Order: no sessions logged > biggest negative component drop > top PR >
// stalled lift > positive consistency. Templated, never references plan rituals.
function weeklyDigestAreaPhrase(name) {
  const phrases = {
    stimulus: 'Training dose',
    execution: 'Planned work',
    progression: 'Lift progress',
    recovery: 'Recovery'
  };
  return phrases[String(name ?? '').toLowerCase()] ?? 'One training area';
}

export function weeklyScoreDigestObservation({ signals, componentsDelta, scoreDelta }) {
  const sessionCount = signals?.sessionCount ?? 0;
  if (sessionCount === 0) {
    return 'No sessions logged this week.';
  }

  let worstKey = null;
  let worstValue = 0;
  for (const [key, value] of Object.entries(componentsDelta ?? {})) {
    if (Number.isFinite(value) && value < worstValue) {
      worstKey = key;
      worstValue = value;
    }
  }
  if (worstKey && worstValue <= -2) {
    // Coverage is the app's Patterns score. The two snapshots are rolling
    // 7-day reads, not whole calendar weeks, so claim only the score moved.
    if (worstKey.toLowerCase() === 'coverage') return 'Your latest Patterns score was lower than before this week.';
    const label = weeklyDigestAreaPhrase(worstKey);
    return `${label} moved the wrong way this week.`;
  }

  if (signals.topPr?.exerciseName) {
    const weight = Number(signals.topPr.weight);
    const reps = Number(signals.topPr.reps);
    const repStr = Number.isFinite(weight) && Number.isFinite(reps) && weight > 0 && reps > 0
      ? ` (${weight}×${reps})`
      : '';
    return `${signals.topPr.exerciseName} PR this week${repStr}.`;
  }

  if (signals.topStalledExercise) {
    return `${signals.topStalledExercise} has not moved in a few weeks.`;
  }

  if (Number.isFinite(scoreDelta) && scoreDelta >= 3) {
    return 'This week is trending better than last week.';
  }

  return `${sessionCount} session${sessionCount === 1 ? '' : 's'} logged this week.`;
}
