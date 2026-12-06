// Derived context for INCREMNT Score snapshots.
//
// These fields are computed at response time from existing snapshot data.
// They are NOT persisted — pure projections of (current snapshot, previous
// snapshot) into agent-friendly explanatory shape. See GitHub issue #498.

import {
  publicTrainingLanguageViolations,
  replacePublicTrainingLanguageTerms
} from './training-language.js';

// Score bands. Inclusive lower bound, exclusive upper bound (except 'peak').
//   0..40   weak
//   40..60  developing
//   60..75  solid
//   75..90  strong
//   90..100 peak
export const SCORE_BANDS = [
  { name: 'weak', min: 0, max: 40 },
  { name: 'developing', min: 40, max: 60 },
  { name: 'solid', min: 60, max: 75 },
  { name: 'strong', min: 75, max: 90 },
  { name: 'peak', min: 90, max: 101 }
];

export function computeScoreBand(score) {
  if (typeof score !== 'number' || !Number.isFinite(score)) return null;
  for (const band of SCORE_BANDS) {
    if (score >= band.min && score < band.max) return band.name;
  }
  return null;
}

// Component-keyed action templates surfaced as `recommendedNextActions` for
// each top-2 negative driver. Keep these short, imperative, single-line.
const COMPONENT_ACTIONS = {
  // Coverage scores movement-pattern breadth (push, pull, squat, hinge,
  // shoulders, arms), not per-muscle volume.
  coverage: 'Add a movement pattern you skipped in the last 7 days, such as a squat, hinge or pull.',
  recovery: 'Go easier next session unless sleep and soreness feel clearly better.',
  stimulus: 'Put the short muscle groups earlier next time.',
  execution: 'Follow the planned work more closely next session.',
  progression: 'Hold jumps until the work looks repeatable.'
};

const GENERIC_ACTION = 'Pick one thing from this note to fix next session.';

function actionForDriver(driver) {
  if (!driver || typeof driver !== 'object') return GENERIC_ACTION;
  const message = driverDisplayMessage(driver)?.toLowerCase() ?? '';
  if (message.includes('glute')) return 'Put glutes earlier next time.';
  if (/\babs\b/.test(message)) return 'Put abs before accessories next time.';
  if (message.includes('calf') || message.includes('calves')) return 'Put calf work earlier next time.';
  if (message.includes('missed') && message.includes('session')) return 'Move or shrink one planned day before adding more work.';
  if (message.includes('dropped') && message.includes('reps')) return 'Start the first set a touch easier, or rest longer before set two.';
  if (message.includes('hrv') || message.includes('sleep')) return 'Go easier next session unless sleep and HRV have bounced back.';
  const component = typeof driver.component === 'string' ? driver.component : null;
  if (component && COMPONENT_ACTIONS[component]) {
    return COMPONENT_ACTIONS[component];
  }
  return GENERIC_ACTION;
}

function driverDisplayMessage(driver) {
  if (!driver || typeof driver !== 'object') return null;
  if (typeof driver.message === 'string' && driver.message.trim()) {
    return replacePublicTrainingLanguageTerms(driver.message);
  }
  if (typeof driver.label === 'string' && driver.label.trim()) {
    return replacePublicTrainingLanguageTerms(driver.label);
  }
  return null;
}

export function computeRecommendedNextActions(topNegativeDrivers) {
  if (!Array.isArray(topNegativeDrivers) || topNegativeDrivers.length === 0) return [];
  return topNegativeDrivers.slice(0, 2).map((driver) => ({
    component: typeof driver?.component === 'string' ? driver.component : null,
    driverMessage: driverDisplayMessage(driver),
    action: actionForDriver(driver)
  }));
}

// Top-2 component movers (by absolute change) between current and previous
// snapshot. Keys present in either side are considered; missing values
// treated as 0.
export function computeDeltaDrivers(currentComponents, previousComponents) {
  if (
    !currentComponents || typeof currentComponents !== 'object' ||
    !previousComponents || typeof previousComponents !== 'object'
  ) {
    return [];
  }
  const keys = new Set([
    ...Object.keys(currentComponents),
    ...Object.keys(previousComponents)
  ]);
  const moves = [];
  for (const key of keys) {
    const cur = Number(currentComponents[key]);
    const prev = Number(previousComponents[key]);
    if (!Number.isFinite(cur) && !Number.isFinite(prev)) continue;
    const c = Number.isFinite(cur) ? cur : 0;
    const p = Number.isFinite(prev) ? prev : 0;
    const delta = c - p;
    if (delta === 0) continue;
    moves.push({
      component: key,
      previousValue: p,
      currentValue: c,
      delta: Number(delta.toFixed(2))
    });
  }
  moves.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  return moves.slice(0, 2);
}

function formatDelta(delta) {
  if (delta === null || delta === undefined) return null;
  if (delta === 0) return 'flat';
  return delta > 0 ? `up ${delta}` : `down ${Math.abs(delta)}`;
}

export function computeSummaryText(enriched) {
  if (!enriched || typeof enriched.score !== 'number') return null;
  const parts = [];
  const bandLabel = enriched.scoreBand ? ` (${enriched.scoreBand})` : '';
  parts.push(`INCREMNT Score ${enriched.score}${bandLabel}.`);

  if (typeof enriched.previousScore === 'number') {
    const trend = formatDelta(enriched.delta);
    if (enriched.comparisonSafe) {
      parts.push(`${trend === 'flat' ? 'Essentially flat' : `Trend ${trend}`} vs previous ${enriched.previousScore}.`);
    } else {
      parts.push(`Previous ${enriched.previousScore} (formula version differs or is unavailable, comparison unsafe).`);
    }
  } else {
    parts.push('No prior snapshot for comparison.');
  }

  const topNeg = Array.isArray(enriched.topNegativeDrivers) ? enriched.topNegativeDrivers[0] : null;
  const topNegMessage = driverDisplayMessage(topNeg);
  if (topNegMessage) {
    parts.push(`Main thing: ${topNegMessage}.`);
  }

  const firstAction = Array.isArray(enriched.recommendedNextActions) ? enriched.recommendedNextActions[0] : null;
  if (firstAction && typeof firstAction.action === 'string') {
    parts.push(`Next: ${firstAction.action}`);
  }

  return parts.join(' ');
}

// Enrich an array of snapshots (newest first, as returned by listScoreSnapshots).
// Adds derived fields to each snapshot in-place via a shallow copy. Existing
// fields are preserved; only new fields are added.
export function enrichScoreSnapshots(snapshots) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) return [];
  return snapshots.map((snapshot, index) => {
    const previous = snapshots[index + 1] ?? null;
    return enrichScoreSnapshot(snapshot, previous);
  });
}

function includeSignalsOption(options = {}) {
  const value = options.includeSignals ?? options['include-signals'];
  return value === true || value === 'true' || value === '1';
}

/**
 * Guest Coach has no stored score rows, so the app sends the rows a signed-in account
 * would have uploaded. Keep well-formed rows only, newest first, then enrich them the
 * same way as stored rows so both paths describe the score identically.
 */
export function guestIncrementScore(rows) {
  if (!Array.isArray(rows)) return null;
  const valid = rows
    .filter((row) => row && typeof row === 'object' && !Array.isArray(row)
      && Number.isFinite(row.score) && typeof row.snapshotAt === 'string'
      && Number.isFinite(Date.parse(row.snapshotAt)))
    .sort((a, b) => Date.parse(b.snapshotAt) - Date.parse(a.snapshotAt))
    .slice(0, 14);
  if (valid.length === 0) return null;
  const history = enrichScoreSnapshots(valid);
  return { latest: history[0], history };
}

export function compactScoreHistorySnapshots(snapshots, options = {}) {
  if (!Array.isArray(snapshots)) return [];
  if (includeSignalsOption(options)) return snapshots;
  return snapshots.map((snapshot) => {
    if (!snapshot || typeof snapshot !== 'object') return snapshot;
    const compact = { ...snapshot };
    delete compact.signals;
    return compact;
  });
}

export function enrichScoreSnapshot(current, previous) {
  if (!current || typeof current !== 'object') return current;

  if (current.dataTier === 'noTrainingSignal') {
    return {
      ...current,
      rawScore: typeof current.score === 'number' ? current.score : null,
      score: null,
      previousScore: null,
      delta: null,
      comparisonSafe: false,
      deltaDrivers: [],
      scoreBand: null,
      recommendedNextActions: [],
      paused: true,
      summaryText: 'INCREMNT Score paused. No workouts in the last 7 days.'
    };
  }

  const previousScore = previous && typeof previous.score === 'number' ? previous.score : null;
  const delta = previousScore !== null && typeof current.score === 'number'
    ? current.score - previousScore
    : null;

  const comparisonSafe = !!(
    previous &&
    typeof previous.score === 'number' &&
    typeof current.formulaVersion === 'string' &&
    typeof previous.formulaVersion === 'string' &&
    current.formulaVersion === previous.formulaVersion
  );

  const deltaDrivers = comparisonSafe
    ? computeDeltaDrivers(current.components, previous.components)
    : [];

  const scoreBand = computeScoreBand(current.score);
  const recommendedNextActions = computeRecommendedNextActions(current.topNegativeDrivers);

  const enriched = {
    ...current,
    previousScore,
    delta,
    comparisonSafe,
    deltaDrivers,
    scoreBand,
    recommendedNextActions
  };
  enriched.summaryText = computeSummaryText(enriched);
  return enriched;
}

export function scoreContextPublicLanguageViolations(enriched) {
  if (!enriched || typeof enriched !== 'object') return [];
  const publicTexts = [];
  if (typeof enriched.summaryText === 'string') {
    publicTexts.push({ field: 'summaryText', text: enriched.summaryText });
  }
  if (Array.isArray(enriched.recommendedNextActions)) {
    enriched.recommendedNextActions.forEach((action, index) => {
      if (typeof action?.driverMessage === 'string') {
        publicTexts.push({
          field: `recommendedNextActions[${index}].driverMessage`,
          text: action.driverMessage
        });
      }
      if (typeof action?.action === 'string') {
        publicTexts.push({
          field: `recommendedNextActions[${index}].action`,
          text: action.action
        });
      }
    });
  }

  return publicTexts
    .filter(({ text }) => text.trim())
    .flatMap(({ field, text }) => (
      publicTrainingLanguageViolations(text).map((violation) => ({ ...violation, field }))
    ));
}
