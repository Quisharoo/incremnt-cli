import { completionDateForSession, dateOnlyUtcMs, isIsoDateOnly, isoDateOffset } from './dates.js';
import { canonicalExerciseName, exerciseLoadBasisKey } from './exercise-identity.js';
import { isCompletedWorkingSet } from './sets.js';

const label = value => typeof value === 'string' ? value.slice(0, 80) : null;
const dayMs = 86_400_000;
const comparisonLimitMs = 28 * dayMs;
// Headline chronology and raw set provenance stay out of Coach evidence and its digest.
export const headlineLiftComparisons = Symbol('headline lift comparisons');

export function weeklyReviewLocalDate(timeZone = 'UTC') {
  const options = { year: 'numeric', month: '2-digit', day: '2-digit' };
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat('sv-SE', { ...options, timeZone });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    formatter = new Intl.DateTimeFormat('sv-SE', { ...options, timeZone: 'UTC' });
  }
  return date => isIsoDateOnly(date) ? date : formatter.format(new Date(date));
}

function localDayStart(day, localDate) {
  const utcMidnight = dateOnlyUtcMs(day);
  // Bracket the civil boundary on either side of midnight UTC for any IANA offset.
  let lower = utcMidnight - dayMs;
  let upper = utcMidnight + dayMs;
  while (upper - lower > 1) {
    const middle = Math.floor((lower + upper) / 2);
    if (localDate(middle) < day) lower = middle;
    else upper = middle;
  }
  return upper;
}

function workoutTimeBounds(date, localDate) {
  if (!isIsoDateOnly(date)) {
    const instant = new Date(date).getTime();
    return [instant, instant];
  }
  // A date-only completion can occur anywhere in its report-local civil day.
  return [localDayStart(date, localDate), localDayStart(isoDateOffset(date, 1), localDate) - 1];
}

export function liftComparisonWarnings(latest, prior, localDate) {
  const warnings = [];
  if (latest.basis != null && prior.basis != null && latest.basis !== prior.basis) warnings.push('different_recorded_load_basis');
  if (latest.gymId && prior.gymId && latest.gymId !== prior.gymId) warnings.push('different_gym_equipment_not_confirmed');
  const [latestStart, latestEnd] = workoutTimeBounds(latest.date, localDate);
  const [priorStart, priorEnd] = workoutTimeBounds(prior.date, localDate);
  if (latestStart - priorEnd > comparisonLimitMs) warnings.push('comparison_older_than_28_days');
  else if (latestEnd - priorStart > comparisonLimitMs) warnings.push('comparison_age_uncertain');
  return warnings;
}

function comparisonExposures(sessions, key, { forHeadline = false, localDate }) {
  const exposures = [];
  const seen = new Set();
  let anchor = null;
  for (const session of sessions) {
    if (seen.has(session.id ?? session)) continue;
    const matches = (session.exercises ?? []).filter(exercise => canonicalExerciseName(exercise.name) === key);
    const entries = matches.map(exercise => {
      const workingSets = (exercise.sets ?? []).filter(isCompletedWorkingSet);
      return { exercise, workingSets, sets: workingSets.filter(isReviewSet) };
    });
    const entry = entries.find(item => item.sets.length)
      ?? (forHeadline ? entries.find(item => item.workingSets.length) : null);
    if (!entry) continue;
    const { exercise, workingSets, sets } = entry;
    const basis = exerciseLoadBasisKey(exercise);
    const date = completionDateForSession(session);
    const exposure = { date, exerciseName: label(exercise.name),
      loadMultiplier: Number(exercise.volumeSemantics?.loadMultiplier) || 1,
      sets: sets.slice(0, 8).map(({ weight, reps }) => ({ weight, reps })),
      omittedSetCount: Math.max(0, sets.length - 8) };
    if (forHeadline) {
      const multiplier = exercise.volumeSemantics?.loadMultiplier;
      if (typeof session.id === 'string' && session.id.trim()) exposure.sessionId = session.id;
      // Use the standard fallback for legacy logs and keep malformed values ineligible.
      const hasLoadBasis = multiplier == null || (Number.isInteger(multiplier) && multiplier > 0);
      exposure.basis = hasLoadBasis ? basis : null;
      exposure.gymId = typeof session.gymId === 'string' && session.gymId.trim() ? session.gymId : null;
      exposure.incomplete = matches.length !== 1 || sets.length !== workingSets.length;
      exposure.unmarkedOpener = sets.length > 0 && !Object.hasOwn(sets[0], 'isWarmup');
    } else {
      const comparison = { basis, gymId: session.gymId, date };
      anchor ??= comparison;
      exposure.warnings = liftComparisonWarnings(anchor, comparison, localDate);
    }
    exposures.push(exposure);
    seen.add(session.id ?? session);
    // One extra headline row reveals an ambiguous day at the proof cutoff.
    if (exposures.length === (forHeadline ? 4 : 3)) break;
  }
  return exposures;
}

// Persist the observations, not a model verdict. Matching recorded load semantics
// cannot establish identical equipment, effort or prescription.
export function weeklyReviewEvidence(snapshot, weekSessions, priorSessions, end, timeZone) {
  const compareId = (a, b) => String(a.id).localeCompare(String(b.id));
  const all = [...priorSessions, ...weekSessions].sort((a, b) =>
    String(completionDateForSession(b)).localeCompare(String(completionDateForSession(a))) || compareId(a, b));
  const candidates = new Map();
  for (const session of weekSessions) {
    for (const exercise of session.exercises ?? []) {
      const name = label(exercise.name);
      const sets = (exercise.sets ?? []).filter(isCompletedWorkingSet).filter(isReviewSet);
      if (!name || !sets.length) continue;
      const key = canonicalExerciseName(exercise.name);
      const previous = candidates.get(key);
      const volume = sets.reduce((sum, set) => sum + set.weight * set.reps, 0);
      candidates.set(key, { name, volume: (previous?.volume ?? 0) + volume });
    }
  }
  const rankedLifts = [...candidates.entries()]
    .sort((a, b) => b[1].volume - a[1].volume || a[0].localeCompare(b[0])).slice(0, 6);
  const comparisons = (sessions, options) => rankedLifts.map(([key, { name }]) => ({
    exerciseName: name,
    exposures: comparisonExposures(sessions, key, options),
  }));
  const liftComparisons = comparisons(all, { localDate: weeklyReviewLocalDate(timeZone) });
  const programmes = [];
  for (const programId of new Set(weekSessions.map(session => session.programId).filter(Boolean))) {
    if (programmes.length === 2) break;
    const sessions = weekSessions.filter(session => session.programId === programId);
    const program = (snapshot.programs ?? []).find(item => item.id === programId);
    const completedDays = new Map();
    for (const session of sessions) {
      const name = label(session.dayName) ?? 'Unnamed day';
      completedDays.set(name, (completedDays.get(name) ?? 0) + 1);
    }
    programmes.push({ programmeName: label(program?.name) ?? 'Unavailable programme',
      omittedReferenceDayCount: Math.max(0, (program?.days?.length ?? 0) - 8),
      omittedCompletedDayCount: Math.max(0, completedDays.size - 8),
      referenceDays: (program?.days ?? []).slice(0, 8).map(day => label(day.title ?? day.name)).filter(Boolean),
      completedDays: [...completedDays].sort(([a], [b]) => a.localeCompare(b)).slice(0, 8).map(([dayName, count]) => ({ dayName, count })) });
  }
  const exported = new Date(typeof snapshot.exportedAt === 'string' ? snapshot.exportedAt : NaN);
  const exportedAt = Number.isFinite(exported.getTime()) ? exported.toISOString() : null;
  const evidence = {
    liftComparisons,
    omittedLiftCount: Math.max(0, candidates.size - 6),
    comparisonPolicy: 'Up to six lifts by recorded work, three dated exposures and eight sets each. Excludes marked warm-ups; unmarked sets retain their logged status. Matching names/load multipliers do not confirm equipment, technique, effort or targets. A flat top set is not a diagnosed plateau. Warnings prevent direct strength comparison. Explain load-basis differences as weights recorded differently, without quoting internal multipliers.',
    programmes,
    omittedProgrammeCount: Math.max(0, new Set(weekSessions.map(session => session.programId).filter(Boolean)).size - 2),
    programmePolicy: 'Reference days are the programme available when the snapshot was exported, not a historical schedule or weekly attendance target. Reference/completed days are bounded samples when omission counts are nonzero; do not infer an absent day from a truncated sample. Completed days are observed logs; do not infer deliberate substitution or missed sessions. Check that the reference mix still applies before recommending it.',
    dataCompleteness: { exportedAt,
      status: exportedAt ? (exported < end ? 'snapshot_predates_week_end' : 'no_known_capture_gap') : 'capture_time_unknown',
      note: 'A snapshot timestamp does not prove every workout synced. Missing records do not establish skipped training.' }
  };
  Object.defineProperty(evidence, headlineLiftComparisons, {
    value: localDate => {
      const hasDateOnly = all.some(session => isIsoDateOnly(completionDateForSession(session)));
      const ordered = all.map(session => {
        const date = completionDateForSession(session);
        return { session, day: hasDateOnly ? localDate(date) : '', instant: isIsoDateOnly(date) ? null : new Date(date).getTime() };
      });
      ordered.sort((a, b) => b.day.localeCompare(a.day)
        // Keep day-only entries visible at the cutoff so the selector can reject ambiguity.
        || Number(a.instant !== null) - Number(b.instant !== null)
        || (b.instant ?? 0) - (a.instant ?? 0)
        || compareId(a.session, b.session));
      return comparisons(ordered.map(({ session }) => session), { forHeadline: true });
    },
  });
  return evidence;
}

function isReviewSet(set) {
  return Number.isFinite(set.weight) && set.weight >= 0 && Number.isFinite(set.reps) && set.reps > 0 && set.reps <= 30;
}

export function weeklyReviewEvidenceRows(report) {
  return [
    ...(report.evidence?.prs ?? []),
    ...(report.evidence?.stalledExercises ?? []).map(exerciseName => ({ exerciseName })),
    ...(report.reviewEvidence?.liftComparisons ?? []).flatMap(lift =>
      (lift.exposures ?? []).map((exposure, index, exposures) => {
        const previous = exposures[index + 1];
        const comparable = previous && !exposure.warnings?.length && !previous.warnings?.length
          && !exposure.omittedSetCount && !previous.omittedSetCount;
        return { exerciseName: exposure.exerciseName ?? lift.exerciseName,
          date: exposure.date, sets: exposure.sets ?? [],
          ...(comparable ? { previousComparableSession: { date: previous.date, sets: previous.sets } } : {}) };
      }))
  ];
}
