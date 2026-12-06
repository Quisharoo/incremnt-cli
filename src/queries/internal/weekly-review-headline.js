import { headlineLiftComparisons, liftComparisonWarnings, weeklyReviewLocalDate } from './weekly-review-evidence.js';
import { isIsoDateOnly } from './dates.js';

const priority = ['repeated_decline', 'invalid_comparison', 'unmarked_opener', 'comparable_progress'];
const headlineLimit = 110;
const totalReps = row => row.sets.reduce((sum, set) => sum + set.reps, 0);
const canComparePerformance = (latest, prior, warnings) => warnings.length === 0
  && latest.gymId === prior.gymId
  && [latest, prior].every(row => !row.incomplete && row.basis);

function matchedLoad(...rows) {
  const { sets } = rows[0];
  const load = sets[0]?.weight;
  return load > 0 && sets.length >= 2 && rows.every(row =>
    row.sets.length === sets.length && row.sets.every(set => set.weight === load)) ? load : null;
}

function liftLine(name, finding) {
  const label = Array.from(name);
  const available = headlineLimit - Array.from(finding).length - 2;
  if (available < 2) return finding;
  const shortName = label.length > available ? `${label.slice(0, available - 1).join('').trimEnd()}…` : name;
  return `${shortName}: ${finding}`;
}

function repChange(name, rows, load) {
  const perSet = rows.map(row => row.sets.map(set => set.reps).join('/')).join(' → ');
  const detail = `${perSet} at ${load} kg`;
  const finding = detail.length + Math.min(Array.from(name).length, 20) + 2 <= headlineLimit
    ? detail : `${rows.map(totalReps).join(' → ')} total reps at ${load} kg`;
  return liftLine(name, finding);
}

function liftHeadline(kind, line, rows, referenceStep, comparisonWarnings = []) {
  return {
    kind,
    line,
    proofRows: rows.map(({ date, exerciseName, sets, sessionId }, index) => ({
      date, exerciseName, sets, warnings: index === 0 ? comparisonWarnings : [],
      ...(sessionId ? { sessionId } : {}),
    })),
    ...(referenceStep ? { referenceStep } : {}),
  };
}

function liftFinding({ exerciseName: name, exposures }, window, localDate) {
  const [latest, prior, earlier] = exposures;
  const days = exposures.map(row => localDate(row.date));
  const ambiguousDays = new Set(days.filter((day, index) => isIsoDateOnly(exposures[index].date)
    && (day === days[index - 1] || day === days[index + 1])));
  const distinctSessions = (newer, older) => {
    if (!older || newer.sets.length === 0 || older.sets.length === 0
        || newer.omittedSetCount !== 0 || older.omittedSetCount !== 0) return false;
    const newerDay = localDate(newer.date);
    const olderDay = localDate(older.date);
    // When a day contains an untimed lift, its first and last exposure are unknown.
    if (ambiguousDays.has(newerDay) || ambiguousDays.has(olderDay)) return false;
    return isIsoDateOnly(newer.date) || isIsoDateOnly(older.date)
      ? newerDay > olderDay
      : new Date(newer.date) > new Date(older.date);
  };
  if (!latest || !distinctSessions(latest, prior)) return null;
  const [latestDay] = days;
  if (latestDay < window.startDate || latestDay > window.endDate) return null;

  const pair = [prior, latest];
  const warnings = liftComparisonWarnings(latest, prior, localDate);
  const comparable = canComparePerformance(latest, prior, warnings);
  const load = matchedLoad(...pair);
  let blockedPair = pair;
  let blockedWarnings = warnings;
  if (load && distinctSessions(prior, earlier)
      && new Set(days.slice(0, 3)).size === 3
      && matchedLoad(earlier, ...pair) && totalReps(earlier) > totalReps(prior) && totalReps(prior) > totalReps(latest)) {
    const earlierWarnings = liftComparisonWarnings(prior, earlier, localDate);
    if (comparable && canComparePerformance(prior, earlier, earlierWarnings)) {
      const rows = [earlier, ...pair];
      return liftHeadline('repeated_decline', repChange(name, rows, load), rows,
        'Use the latest logged sets as a reference next time you lift at the same load.');
    }
    if (!warnings.length && earlierWarnings.length) {
      blockedPair = [earlier, prior];
      blockedWarnings = earlierWarnings;
    }
  }

  if (blockedWarnings.length) {
    return liftHeadline('invalid_comparison', liftLine(name, 'logs don’t establish a strength change.'), blockedPair,
      'Use the latest session as a starting point for your next comparable log.', blockedWarnings);
  }
  if (!comparable) return null;

  const [opener, ...remaining] = latest.sets;
  if (latest.unmarkedOpener && opener.weight > 0 && remaining.length >= 2
      && remaining.length === prior.sets.length && remaining.every((set, index) =>
        set.weight > opener.weight && set.weight === prior.sets[index].weight && set.reps === prior.sets[index].reps)) {
    return liftHeadline('unmarked_opener', liftLine(name, `added a ${opener.weight} kg × ${opener.reps} opener. Other sets matched.`), pair,
      'If you use that opener as a warm-up, mark it as one when you log it.');
  }

  if (load && totalReps(latest) > totalReps(prior) && latest.sets.every((set, index) => set.reps >= prior.sets[index].reps)) {
    return liftHeadline('comparable_progress', repChange(name, pair, load), pair,
      'Use these logged reps as a reference next time you lift at the same load.');
  }
  return null;
}

/** @returns {import('../weekly.js').WeeklyReviewHeadline} */
export function selectWeeklyReviewHeadline({ reviewEvidence, window, metrics }) {
  const { dataCompleteness, [headlineLiftComparisons]: comparisons } = reviewEvidence ?? {};
  if (dataCompleteness?.status === 'snapshot_predates_week_end' && dataCompleteness.exportedAt) {
    return {
      kind: 'capture_gap',
      line: 'Your training week is only partly captured.',
      proofRows: [{ date: window.endDate, sessionCount: metrics.sessionCount }],
      referenceStep: 'Check whether any workouts after the capture cutoff still need to sync.',
      captureCutoff: dataCompleteness.exportedAt,
    };
  }

  // Severity wins across lifts. Within a kind, keep the evidence builder’s
  // saved order (recorded volume, then canonical exercise name).
  const localDate = weeklyReviewLocalDate(window.timezoneId);
  const liftComparisons = comparisons?.(localDate) ?? [];
  const candidates = liftComparisons.map(lift => liftFinding(lift, window, localDate));
  for (const kind of priority) {
    const finding = candidates.find(candidate => candidate?.kind === kind);
    if (finding) return finding;
  }

  const { sessionCount } = metrics;
  return {
    kind: 'logged_count',
    line: `You logged ${sessionCount} ${sessionCount === 1 ? 'workout' : 'workouts'} this week.`,
    proofRows: [{ date: window.endDate, sessionCount }],
  };
}
