import { canonicalHealthWorkouts } from './internal/health-workouts.js';
import { weightGoalDetails } from '../coach-goal-review.js';
import { compactScoreHistorySnapshots } from '../score-context.js';

import {
  completionDateForSession,
  dateOnly,
  dateOnlyUtcMs,
  dateOnlyString,
  isoWeekdayOf,
  latestSourceTimestampFromDates,
  relativeDateString,
  utcDateKey,
  utcDateOffset,
  WEEKDAY_NAMES
} from './internal/dates.js';

import {
  appendExcludeNote,
  boundedInteger,
  coachToolResult
} from './internal/tool-result.js';

import {
  normalizeScoreHistory,
  scoreComponentNumber,
  scoreDriverLabels
} from './internal/score.js';

import { rankPrioritySignals } from './internal/signals.js';
import {
  isCurrentSleepSignal,
  sleepAgeDays,
  sleepSignalDate
} from './internal/health-freshness.js';
import { canonicalDailyHealthObservations, isValidHealthObservationDate } from './internal/health-observations.js';
import { resolveProgramForQuery } from './internal/program-resolution.js';

const HEALTH_HISTORY_METRICS = Object.freeze({
  body_weight: { source: 'bodyWeight', unit: 'kg', privacy: 'bodyWeight' },
  body_fat_percentage: { source: 'bodyFatPercentage', unit: 'percent', privacy: 'bodyMeasurements' },
  lean_body_mass: { source: 'leanBodyMass', unit: 'kg', privacy: 'bodyMeasurements' },
  waist_circumference: { source: 'waistCircumference', unit: 'cm', privacy: 'bodyMeasurements' },
  height: { source: 'height', unit: 'cm', privacy: 'bodyMeasurements' },
  body_mass_index: { source: 'bodyMassIndex', unit: 'kg/m²', privacy: 'bodyMeasurements' },
  sleep_duration: { source: 'sleep', unit: 'hours', privacy: 'recovery', field: 'durationMins', divisor: 60 },
  resting_heart_rate: { source: 'restingHR', unit: 'bpm', privacy: 'recovery' },
  hrv: { source: 'hrv', unit: 'ms', privacy: 'recovery' },
  vo2_max: { source: 'vo2Max', unit: 'ml/kg/min', privacy: 'recovery' },
  respiratory_rate: { source: 'respiratoryRate', unit: 'breaths/min', privacy: 'recovery' },
  body_temperature: { source: 'bodyTemperature', unit: 'celsius', privacy: 'recovery' },
  steps: { source: 'steps', unit: 'count', privacy: 'otherWorkouts' },
  active_energy: { source: 'activeEnergy', unit: 'kcal', privacy: 'otherWorkouts' },
  resting_energy: { source: 'restingEnergy', unit: 'kcal', privacy: 'restingEnergy' },
  dietary_energy: { source: 'dietaryEnergy', unit: 'kcal', privacy: 'nutrition' },
  dietary_protein: { source: 'dietaryProtein', unit: 'g', privacy: 'nutrition' },
  dietary_fat: { source: 'dietaryFat', unit: 'g', privacy: 'nutrition' },
  dietary_carbohydrates: { source: 'dietaryCarbohydrates', unit: 'g', privacy: 'nutrition' },
  walking_running_distance: { source: 'walkingRunningDistance', unit: 'km', privacy: 'otherWorkouts' },
  exercise_minutes: { source: 'exerciseMinutes', unit: 'minutes', privacy: 'otherWorkouts' },
  stand_minutes: { source: 'standMinutes', unit: 'minutes', privacy: 'otherWorkouts' }
});

const HEALTH_HISTORY_METRIC_NAMES = Object.freeze(Object.keys(HEALTH_HISTORY_METRICS));

function healthHistoryDate(value, fallback) {
  const normalized = String(value ?? '').slice(0, 10);
  return isValidHealthObservationDate(normalized) ? normalized : fallback;
}

function isObservedOnOrBefore(entry, asOf) {
  const date = entry?.date;
  return isValidHealthObservationDate(date) && date <= asOf;
}

function isPartialEnergyDay(entry, today) {
  const start = Date.parse(entry.startAt);
  const end = Date.parse(entry.endAt);
  const fetched = Date.parse(entry.fetchedAt);
  if (Number.isFinite(end) && Number.isFinite(fetched) && fetched < end) return true;
  if (today instanceof Date && Number.isFinite(start) && Number.isFinite(end)) {
    return start <= today.getTime() && today.getTime() < end;
  }
  return entry.date === dateOnlyString(today);
}

function canonicalMetricRows(entries, asOf) {
  return canonicalDailyHealthObservations(entries, {
    asOf,
    isValid: (entry) => Number.isFinite(entry?.value),
    toRow: (entry, date) => ({ date, value: entry.value })
  });
}

function canonicalBodyWeightRows(entries, asOf) {
  return canonicalDailyHealthObservations(entries, {
    asOf,
    isValid: (entry) => Number.isFinite(entry?.value ?? entry?.weight) && (entry.value ?? entry.weight) > 0,
    toRow: (entry, date) => ({ date, value: entry.value ?? entry.weight })
  });
}

export function healthHistoryCommandParams(options = {}) {
  const metrics = Array.isArray(options.metrics) ? options.metrics : String(options.metrics ?? '').split(',').map((value) => value.trim()).filter(Boolean);
  if (metrics.some((name) => !HEALTH_HISTORY_METRIC_NAMES.includes(name))) throw new Error(`Unknown health metric. Choose from: ${HEALTH_HISTORY_METRIC_NAMES.join(', ')}`);
  for (const key of ['since', 'until']) {
    if (options[key] != null && (!/^\d{4}-\d{2}-\d{2}$/.test(options[key]) || !isValidHealthObservationDate(options[key]))) {
      throw new Error(`--${key} must be a valid YYYY-MM-DD date`);
    }
  }
  if (options.since && options.until && options.since > options.until) throw new Error('--since must be on or before --until');
  return { metrics, since: options.since ?? null, until: options.until ?? null };
}

// Why: one date-aligned contract lets clients relate body-composition,
// recovery, and activity trends without treating missing samples as zero.
export function getHealthHistory(snapshot, {
  metrics = [],
  since = null,
  until = null,
  exclude = new Set(),
  today = new Date()
} = {}) {
  // Enforce this opt-in at the shared query boundary for Coach, CLI and MCP.
  exclude = new Set(exclude);
  if (snapshot.aiCoachSettings?.includeRestingEnergy !== true) exclude.add('restingEnergy');
  if (snapshot.aiCoachSettings?.includeBodyMeasurements !== true) exclude.add('bodyMeasurements');
  const endDate = healthHistoryDate(until, dateOnlyString(today));
  const defaultStart = relativeDateString(endDate, -29);
  const requestedStart = healthHistoryDate(since, defaultStart);
  const earliestAllowed = relativeDateString(endDate, -364);
  const startDate = requestedStart < earliestAllowed ? earliestAllowed : requestedStart;
  const requestedMetrics = [...new Set((metrics.length ? metrics : HEALTH_HISTORY_METRIC_NAMES).filter((name) => HEALTH_HISTORY_METRIC_NAMES.includes(name)))];
  const allowedMetrics = requestedMetrics.filter((name) => !exclude.has(HEALTH_HISTORY_METRICS[name].privacy));
  const rowsByDate = new Map();
  const availableMetrics = [];
  const missingDataFlags = [];
  const sourceDates = [];
  const coverage = {};
  const requestedDays = Math.max(0, Math.round((dateOnlyUtcMs(endDate) - dateOnlyUtcMs(startDate)) / 86400000) + 1);

  for (const name of requestedMetrics) {
    const definition = HEALTH_HISTORY_METRICS[name];
    if (exclude.has(definition.privacy)) {
      missingDataFlags.push(`${name}_excluded`);
      coverage[name] = { status: 'excluded' };
      continue;
    }
    const sourceRows = Array.isArray(snapshot.healthMetrics?.[definition.source])
      ? snapshot.healthMetrics[definition.source]
      : [];
    const canonicalRows = canonicalDailyHealthObservations(sourceRows, {
      asOf: endDate,
      isValid: (entry) => Number.isFinite(entry?.[definition.field ?? 'value'])
        && (definition.source !== 'sleep' || entry.durationMins >= 0),
      toRow: (entry, date) => ({
        date,
        measurement: entry[definition.field ?? 'value'],
        ...(entry.startAt ? { startAt: entry.startAt } : {}),
        ...(entry.endAt ? { endAt: entry.endAt } : {}),
        ...(entry.fetchedAt ? { fetchedAt: entry.fetchedAt } : {})
      })
    }).filter((entry) => entry.date >= startDate);
    let emitted = 0;
    for (const entry of canonicalRows) {
      const rawValue = entry.measurement / (definition.divisor ?? 1);
      const value = Math.round(rawValue * 10) / 10;
      const row = rowsByDate.get(entry.date) ?? { date: entry.date, metrics: {} };
      row.metrics[name] = {
        value,
        unit: definition.unit,
        ...(['active_energy', 'resting_energy'].includes(name) && isPartialEnergyDay(entry, today) ? { partialDay: true } : {}),
        ...(entry.startAt ? { startAt: entry.startAt } : {}),
        ...(entry.endAt ? { endAt: entry.endAt } : {}),
        ...(entry.fetchedAt ? { fetchedAt: entry.fetchedAt } : {})
      };
      rowsByDate.set(entry.date, row);
      sourceDates.push(entry.date);
      emitted += 1;
    }
    if (emitted > 0) availableMetrics.push(name);
    else missingDataFlags.push(`no_${name}_data`);
    const dates = [...rowsByDate.values()].filter((row) => row.metrics[name]).map((row) => row.date).sort();
    const latestDate = dates.at(-1) ?? null;
    coverage[name] = {
      status: dates.length ? 'available' : 'missing',
      observedDays: dates.length,
      requestedDays,
      missingDays: requestedDays - dates.length,
      firstDate: dates[0] ?? null,
      latestDate,
      latestAgeDays: latestDate ? Math.round((dateOnlyUtcMs(endDate) - dateOnlyUtcMs(latestDate)) / 86400000) : null,
      fetchedAt: canonicalRows.map((entry) => entry.fetchedAt).filter((value) => typeof value === 'string').sort().at(-1) ?? null
    };
  }

  if (!snapshot.healthMetrics) missingDataFlags.push('no_health_metrics');
  return coachToolResult('get_health_history', {
    metrics: requestedMetrics,
    since: startDate,
    until: endDate,
    granularity: 'day'
  }, {
    rows: [...rowsByDate.values()].sort((a, b) => a.date.localeCompare(b.date)),
    facts: {
      requestedMetrics,
      availableMetrics,
      excludedMetrics: requestedMetrics.filter((name) => !allowedMetrics.includes(name)),
      coverage,
      coverageNote: 'Observed days are not permission status. Missing samples have unknown cause; do not infer zero activity or denied access. Today may be incomplete. Metrics such as weight and VO2 max need not be recorded daily.',
      timezoneBoundary: 'athlete_local_calendar_day',
      activeEnergyIsNotCalorieIntake: true,
      ...(allowedMetrics.some((name) => ['active_energy', 'resting_energy'].includes(name)) ? {
        energyNote: 'For dates with both values, add resting_energy + active_energy once to estimate recorded daily expenditure. Do not add workout calories again. Missing or excluded values are unknown, not zero. Today is partial. Energy fetched before its day ended remains partial until refreshed; fetchedAt indicates refresh time, not sample completeness. For 7-day trends prefer the previous 7 calendar days, compare only dates with both values, and report the matched-day count. Recorded expenditure and food logs may be incomplete; do not claim a measured TDEE or calorie deficit.'
      } : {}),
      ...(allowedMetrics.some((name) => HEALTH_HISTORY_METRICS[name].privacy === 'nutrition') ? {
        nutritionNote: 'Nutrition is recorded intake, not proof of a complete food log. Missing days are unknown, not zero. Totals may include duplicate entries from food apps; no cross-app deduplication is claimed. Active energy is not total daily expenditure; do not infer a measured calorie deficit.'
      } : {})
    },
    sourceTimestamp: latestSourceTimestampFromDates(sourceDates),
    missingDataFlags: [...new Set(missingDataFlags)]
  });
}
import {
  completedThisCycleLines,
  formatScheduleLine,
  resolveProgramSchedule
} from './internal/schedule.js';

/** Returns true if every completed set has weight === 0 (bodyweight exercise). */
function isBodyweightExercise(sets) {
  const complete = (sets ?? []).filter((s) => s.isComplete !== false);
  return complete.length > 0 && complete.every((s) => Number(s.weight) === 0);
}


function recoveryBaseline(rows, today) {
  const asOf = dateOnlyString(today);
  const dates = [...new Set(rows.map(row => row.date))].sort();
  const latestDate = dates.at(-1) ?? null;
  const observedDays = dates.filter(date => date >= relativeDateString(asOf, -13)).length;
  const ageDays = latestDate ? (dateOnlyUtcMs(asOf) - dateOnlyUtcMs(latestDate)) / 86400000 : null;
  return {
    status: !dates.length ? 'missing' : ageDays > 2 ? 'stale' : observedDays < 7 ? 'insufficient' : 'available',
    observedDays,
    windowDays: 14,
    minimumDays: 7,
    latestDate
  };
}

export function getReadinessSnapshot(snapshot, { recentDays = 14, exclude = new Set(), today = new Date() } = {}) {
  const metrics = snapshot.healthMetrics ?? null;
  const cutoff = relativeDateString(today, -(recentDays - 1));
  const healthHistory = getHealthHistory(snapshot, {
    metrics: ['resting_heart_rate', 'hrv', 'sleep_duration', 'vo2_max'],
    since: cutoff, until: dateOnlyString(today), exclude
  });
  const facts = { recentDays, coverage: healthHistory.facts.coverage, coverageNote: healthHistory.facts.coverageNote };
  const sourceDates = [];
  const missingDataFlags = [];
  const validMetricRows = (rows = [], valueForEntry = (entry) => entry?.value, { dateForEntry = (entry) => entry?.date } = {}) =>
    canonicalDailyHealthObservations(rows, {
      asOf: dateOnlyString(today),
      dateForEntry,
      isValid: (entry) => Number.isFinite(valueForEntry(entry)),
      toRow: (entry, date) => ({ date, value: Math.round(valueForEntry(entry) * 10) / 10 })
    }).filter((entry) => entry.date >= cutoff);
  const metricDelta = (rows) => {
    const latest = rows.at(-1);
    const earliest = rows[0];
    if (!latest || !earliest || rows.length < 2) return null;
    return Math.round((Number(latest.value) - Number(earliest.value)) * 10) / 10;
  };

  if (!metrics || exclude.has('recovery')) {
    missingDataFlags.push(exclude.has('recovery') ? 'recovery_metrics_excluded' : 'no_recovery_metrics');
  } else {
    const restingHR = validMetricRows(metrics.restingHR);
    const hrv = validMetricRows(metrics.hrv);
    const vo2Max = validMetricRows(metrics.vo2Max);
    const sleep = validMetricRows(metrics.sleep, sleepHoursForEntry, { dateForEntry: sleepSignalDate });
    const currentSleep = sleep.filter((entry) => isCurrentSleepSignal(entry, { today }));
    const latestRecordedSleep = sleep.at(-1) ?? null;
    facts.restingHRCount = restingHR.length;
    facts.hrvCount = hrv.length;
    facts.sleepCount = currentSleep.length;
    facts.sleepHistoryCount = sleep.length;
    facts.vo2MaxCount = vo2Max.length;
    facts.earliestRestingHR = restingHR[0] ?? null;
    facts.earliestHRV = hrv[0] ?? null;
    facts.earliestSleep = currentSleep.length > 0 ? sleep[0] ?? null : null;
    facts.latestRestingHR = restingHR.at(-1) ?? null;
    facts.latestHRV = hrv.at(-1) ?? null;
    facts.latestSleep = currentSleep.at(-1) ?? null;
    facts.latestRecordedSleepDate = latestRecordedSleep?.date ?? null;
    facts.latestSleepAgeDays = latestRecordedSleep ? sleepAgeDays(latestRecordedSleep, today) : null;
    facts.sleepStatus = currentSleep.length > 0 ? 'current' : latestRecordedSleep ? 'stale' : 'missing';
    facts.latestVO2Max = vo2Max.at(-1) ?? null;
    facts.restingHRBaseline = recoveryBaseline(restingHR, today);
    facts.hrvBaseline = recoveryBaseline(hrv, today);
    facts.restingHRDelta = facts.restingHRBaseline.status === 'available' ? metricDelta(restingHR) : null;
    facts.hrvDelta = facts.hrvBaseline.status === 'available' ? metricDelta(hrv) : null;
    facts.sleepDelta = currentSleep.length > 0 ? metricDelta(sleep) : null;
    sourceDates.push(...restingHR.map((entry) => entry.date), ...hrv.map((entry) => entry.date), ...vo2Max.map((entry) => entry.date), ...currentSleep.map((entry) => entry.date));
    if (sleep.length > 0 && currentSleep.length === 0) missingDataFlags.push('sleep_data_stale');
    if (restingHR.length === 0 && hrv.length === 0 && currentSleep.length === 0) {
      missingDataFlags.push('no_recent_recovery_metrics');
    }
  }

  if (!exclude.has('otherWorkouts')) {
    const otherWorkouts = (metrics?.otherWorkouts ?? []).filter((entry) => entry.date >= cutoff);
    facts.otherWorkoutCount = otherWorkouts.length;
    facts.otherWorkoutMinutes = Math.round(otherWorkouts.reduce((sum, workout) => sum + ((workout.durationSecs ?? 0) / 60), 0));
    sourceDates.push(...otherWorkouts.map((entry) => entry.date));
  }

  return coachToolResult('get_readiness_snapshot', { recentDays, today: dateOnlyString(today) }, {
    facts,
    sourceTimestamp: latestSourceTimestampFromDates(sourceDates),
    missingDataFlags
  });
}

function sleepHoursForEntry(entry) {
  for (const [field, divisor] of [['value', 1], ['hours', 1], ['durationHours', 1], ['durationMins', 60], ['durationMinutes', 60], ['minutes', 60]]) {
    if (entry?.[field] == null) continue;
    return Number.isFinite(entry[field]) && entry[field] >= 0 ? entry[field] / divisor : null;
  }
  return null;
}

function normalizedSleepRows(rows = []) {
  return canonicalDailyHealthObservations(rows, {
    dateForEntry: sleepSignalDate,
    isValid: (entry) => {
      const hours = sleepHoursForEntry(entry);
      return Number.isFinite(hours) && hours >= 0;
    },
    toRow: (entry, date) => ({ date, hours: sleepHoursForEntry(entry) })
  });
}

function formatSleepAge(ageDays) {
  if (!Number.isFinite(Number(ageDays))) return 'an unknown time ago';
  if (ageDays === 0) return 'today';
  if (ageDays === 1) return '1 day ago';
  return `${ageDays} days ago`;
}

export function getBodyWeightSnapshot(snapshot, {
  recentDays = 30,
  since = null,
  exclude = new Set(),
  today = new Date()
} = {}) {
  const todayKey = dateOnlyString(today);
  const requestedSince = since == null ? null : String(since);
  if (requestedSince != null && (!/^\d{4}-\d{2}-\d{2}$/.test(requestedSince) || !isValidHealthObservationDate(requestedSince))) {
    throw new Error('since must be a valid YYYY-MM-DD date');
  }
  if (requestedSince != null && requestedSince > todayKey) {
    throw new Error('since must not be later than today');
  }
  const validSince = requestedSince;
  if (exclude.has('bodyWeight')) {
    return coachToolResult('get_body_weight_snapshot', { recentDays, since: validSince, today: dateOnlyString(today), excluded: true }, {
      facts: { recentDays, since: validSince },
      missingDataFlags: ['body_weight_excluded']
    });
  }

  const profileWeightKg = Number(snapshot.user?.weightKg);
  const resolvedProfileWeightKg = Number.isFinite(profileWeightKg) && profileWeightKg > 0
      ? Math.round(profileWeightKg * 10) / 10
    : null;
  const cutoff = validSince ?? relativeDateString(today, -(recentDays - 1));
  const sevenDayCutoff = relativeDateString(today, -6);
  const thirtyDayCutoff = relativeDateString(today, -29);
  const bodyWeightRows = canonicalBodyWeightRows(snapshot.healthMetrics?.bodyWeight, todayKey)
    .map(({ date, value }) => ({ date, weightKg: Math.round(value * 10) / 10 }));
  const recentRows = bodyWeightRows.filter((entry) => entry.date >= cutoff);
  const latest = recentRows.at(-1) ?? (validSince == null ? bodyWeightRows.at(-1) : null);
  const earliestRecent = recentRows[0] ?? null;
  const rowsBeforeLatest = latest
    ? bodyWeightRows.filter((entry) => entry.date < latest.date)
    : [];
  const previousExact = latest
    ? rowsBeforeLatest.filter((entry) => entry.weightKg === latest.weightKg).at(-1) ?? null
    : null;
  const previousAtOrBelow = latest
    ? rowsBeforeLatest.filter((entry) => entry.weightKg <= latest.weightKg).at(-1) ?? null
    : null;
  const trendKg = latest && earliestRecent && recentRows.length >= 2
    ? Math.round((latest.weightKg - earliestRecent.weightKg) * 10) / 10
    : null;
  const averageWeightKg = (rows) => {
    if (rows.length < 3) return null;
    return Math.round((rows.reduce((sum, row) => sum + row.weightKg, 0) / rows.length) * 10) / 10;
  };
  const trendDirection = trendKg == null
    ? null
    : trendKg > 0.1
      ? 'rising'
      : trendKg < -0.1
        ? 'falling'
        : 'flat';
  const sevenDayRows = bodyWeightRows.filter((entry) => entry.date >= sevenDayCutoff);
  const thirtyDayRows = bodyWeightRows.filter((entry) => entry.date >= thirtyDayCutoff);
  const latestAgeDays = latest ? Math.floor((new Date(`${todayKey}T00:00:00Z`) - new Date(`${latest.date}T00:00:00Z`)) / 86400000) : null;
  const gapDays = recentRows.slice(1).map((row, index) =>
    Math.max(0, Math.round((new Date(row.date) - new Date(recentRows[index].date)) / 86400000) - 1));
  // A data-review flag, not a diagnosis: retain both rows and ask the user
  // to check an abrupt change before interpreting the endpoint as progress.
  const abruptChanges = recentRows.slice(1).flatMap((row, index) => {
    const previous = recentRows[index];
    const days = Math.round((Date.parse(row.date) - Date.parse(previous.date)) / 86400000);
    const deltaKg = Math.round((row.weightKg - previous.weightKg) * 10) / 10;
    return days <= 2 && Math.abs(deltaKg) / previous.weightKg >= 0.03
      ? [{fromDate: previous.date, toDate: row.date, fromKg: previous.weightKg, toKg: row.weightKg, deltaKg}]
      : [];
  });
  const goal = weightGoalDetails(snapshot.coachFacts);
  const facts = {
    recentDays,
    since: validSince,
    profileWeightKg: resolvedProfileWeightKg,
    latestBodyWeightKg: latest?.weightKg ?? resolvedProfileWeightKg,
    latestBodyWeightDate: latest?.date ?? null,
    targetBodyWeightKg: goal?.targetWeightKg ?? null,
    goalReviewDate: goal?.reviewDate ?? null,
    preserveStrength: goal?.preserveStrength ?? null,
    weightGoalMode: goal?.mode ?? null,
    readingCount: recentRows.length,
    readingCount7Day: sevenDayRows.length,
    readingCount30Day: thirtyDayRows.length,
    minimumDaysForAverage: 3,
    periodStart: cutoff,
    periodEnd: todayKey,
    latestReadingAgeDays: latestAgeDays,
    sourceFetchedAt: snapshot.healthMetrics?.fetchedAt ?? null,
    longestGapDays: gapDays.length ? Math.max(...gapDays) : null,
    abruptChanges,
    trendInterpretation: abruptChanges.length ? 'endpoint_change_requires_reading_check' : 'endpoint_change_not_a_causal_claim',
    trendMethod: 'first_to_last_reading',
    averageMethod: 'mean_of_daily_means_minimum_3_days',
    trendKg,
    trendDirection,
    average7DayBodyWeightKg: averageWeightKg(sevenDayRows),
    average30DayBodyWeightKg: averageWeightKg(thirtyDayRows),
    earliestRecentBodyWeightKg: earliestRecent?.weightKg ?? null,
    earliestRecentBodyWeightDate: earliestRecent?.date ?? null,
    latestRecentBodyWeightKg: recentRows.at(-1)?.weightKg ?? null,
    latestRecentBodyWeightDate: recentRows.at(-1)?.date ?? null,
    previousExactBodyWeightDate: previousExact?.date ?? null,
    previousAtOrBelowBodyWeightDate: previousAtOrBelow?.date ?? null,
    previousAtOrBelowBodyWeightKg: previousAtOrBelow?.weightKg ?? null,
    periodLowBodyWeightKg: recentRows.length > 0 ? Math.min(...recentRows.map((entry) => entry.weightKg)) : null,
    periodHighBodyWeightKg: recentRows.length > 0 ? Math.max(...recentRows.map((entry) => entry.weightKg)) : null,
    sampleWindowDays: recentDays
  };
  const missingDataFlags = [];
  if (facts.latestBodyWeightKg == null) missingDataFlags.push('no_body_weight');
  if (recentRows.length === 0) missingDataFlags.push('no_recent_body_weight_readings');
  if (sevenDayRows.length < 3) missingDataFlags.push('insufficient_days_for_7_day_average');
  if (latestAgeDays != null && latestAgeDays > 7) missingDataFlags.push('latest_body_weight_reading_stale');

  return coachToolResult('get_body_weight_snapshot', { recentDays, since: validSince, today: dateOnlyString(today), excluded: false }, {
    rows: recentRows,
    facts,
    sourceTimestamp: latest?.date ?? null,
    missingDataFlags
  });
}

export function incrementScoreSummary(snapshot, { historyDays = 14 } = {}) {
  const raw = snapshot?.incrementScore;
  const history = normalizeScoreHistory(raw);
  const latest = history[0] ?? null;
  const boundedHistoryDays = boundedInteger(historyDays, { defaultValue: 14, min: 1, max: 60 });

  if (!latest) {
    return {
      available: false,
      score: null,
      snapshotAt: null,
      formulaVersion: null,
      dataTier: null,
      components: {},
      topPositiveDrivers: [],
      topNegativeDrivers: [],
      dayOverDayDelta: null,
      recentTrend: [],
      dataQualityNotes: ['No Increment Score snapshots found.'],
      missingDataFlags: ['no_increment_score']
    };
  }

  if (latest.dataTier === 'noTrainingSignal') {
    return {
      available: true,
      paused: true,
      score: null,
      snapshotAt: latest.snapshotAt ?? null,
      formulaVersion: latest.formulaVersion ?? null,
      dataTier: latest.dataTier,
      components: {},
      topPositiveDrivers: [],
      topNegativeDrivers: [],
      dayOverDayDelta: null,
      dayOverDayComparable: false,
      trendComparable: false,
      recentTrend: [],
      dataQualityNotes: ['No workouts in the last 7 days.'],
      missingDataFlags: ['no_training_signal'],
      scoreBand: null,
      summaryText: latest.summaryText ?? 'INCREMNT Score paused. No workouts in the last 7 days.'
    };
  }

  if (typeof latest.score !== 'number') {
    return {
      available: false,
      score: null,
      snapshotAt: latest.snapshotAt ?? null,
      formulaVersion: latest.formulaVersion ?? null,
      dataTier: latest.dataTier ?? null,
      components: {},
      topPositiveDrivers: [],
      topNegativeDrivers: [],
      dayOverDayDelta: null,
      recentTrend: [],
      dataQualityNotes: ['Increment Score value is missing from the latest snapshot.'],
      missingDataFlags: ['no_increment_score']
    };
  }

  const components = {};
  if (latest.components && typeof latest.components === 'object') {
    for (const [name, value] of Object.entries(latest.components)) {
      const num = scoreComponentNumber(value);
      if (num != null) components[name] = num;
    }
  }

  const trimmedHistory = history.slice(0, boundedHistoryDays);
  const prior = trimmedHistory[1];
  // Scores are only comparable within the same formula version. The Increment
  // Score formula changed mid-2026 (it started counting recovery data it did not
  // have before), so subtracting an older-formula score from a newer one is the
  // "+36 / 77% up" cross-ruler artifact. Null the delta across a formula change
  // so downstream voice cannot frame a non-comparable jump as real progress.
  const latestFormulaVersion = latest.formulaVersion ?? null;
  const dayOverDayComparable = (typeof prior?.score === 'number')
    && (prior.formulaVersion ?? null) === latestFormulaVersion;
  const dayOverDayDelta = dayOverDayComparable
    ? latest.score - prior.score
    : null;

  const missingDataFlags = [];
  const dataQualityNotes = [];
  if (Object.keys(components).length === 0) {
    missingDataFlags.push('no_components');
    dataQualityNotes.push('Component scores are missing for this snapshot.');
  }
  if (!latest.dataTier) {
    missingDataFlags.push('no_data_tier');
    dataQualityNotes.push('Data tier is missing for this snapshot.');
  }
  if (!latest.formulaVersion) {
    missingDataFlags.push('no_formula_version');
    dataQualityNotes.push('Formula version is missing for this snapshot.');
  }

  const recentTrend = trimmedHistory
    .filter((entry) => typeof entry?.score === 'number')
    .map((entry) => ({
      snapshotAt: entry.snapshotAt ?? null,
      score: entry.score,
      dataTier: entry.dataTier ?? null,
      formulaVersion: entry.formulaVersion ?? null
    }));
  // A multi-day trend is only meaningful if every point shares the latest
  // formula version; otherwise the "rising/falling" steer mixes rulers.
  const trendComparable = recentTrend.every(
    (entry) => (entry.formulaVersion ?? null) === latestFormulaVersion
  );

  return {
    available: true,
    score: latest.score,
    snapshotAt: latest.snapshotAt ?? null,
    formulaVersion: latest.formulaVersion ?? null,
    dataTier: latest.dataTier ?? null,
    components,
    topPositiveDrivers: scoreDriverLabels(latest.topPositiveDrivers),
    topNegativeDrivers: scoreDriverLabels(latest.topNegativeDrivers),
    dayOverDayDelta,
    dayOverDayComparable,
    trendComparable,
    recentTrend,
    dataQualityNotes,
    missingDataFlags,
    scoreBand: latest.scoreBand ?? null,
    summaryText: latest.summaryText ?? null
  };
}

export function incrementScoreCurrent(snapshot, options = {}) {
  return incrementScoreSummary(snapshot, options);
}

export function incrementScoreHistory(snapshot, options = {}) {
  const raw = snapshot?.incrementScore;
  const history = normalizeScoreHistory(raw);
  const limit = boundedInteger(options.limit, { defaultValue: 200, min: 1, max: 1000 });
  const from = options.from ? new Date(options.from) : null;
  const to = options.to ? new Date(options.to) : null;
  const filtered = history.filter((entry) => {
    if (!entry?.snapshotAt) return true;
    const date = new Date(entry.snapshotAt);
    if (Number.isNaN(date.getTime())) return true;
    if (from && !Number.isNaN(from.getTime()) && date < from) return false;
    if (to && !Number.isNaN(to.getTime()) && date > to) return false;
    return true;
  });

  return {
    snapshots: compactScoreHistorySnapshots(filtered.slice(0, limit), options),
    pagination: { limit, returned: Math.min(filtered.length, limit), total: filtered.length, truncated: filtered.length > limit }
  };
}

export function getIncrementScore(snapshot, { historyDays = 14 } = {}) {
  const summary = incrementScoreSummary(snapshot, { historyDays });
  const recordedWorkout = snapshot?.coachWorkoutScore;
  const workoutFacts = recordedWorkout ? { recordedWorkout } : {};
  const sourceIds = recordedWorkout ? [recordedWorkout.sessionId] : [];

  if (!summary.available) {
    return coachToolResult('get_increment_score', { historyDays }, {
      facts: workoutFacts,
      sourceIds,
      sourceTimestamp: recordedWorkout?.completedAt ?? null,
      missingDataFlags: recordedWorkout ? ['no_current_increment_score'] : summary.missingDataFlags
    });
  }

  return coachToolResult('get_increment_score', { historyDays }, {
    facts: {
      ...summary,
      ...workoutFacts,
      recentScores: summary.recentTrend.map((entry) => entry.score)
    },
    sourceIds,
    sourceTimestamp: summary.snapshotAt,
    missingDataFlags: summary.missingDataFlags
  });
}

export function appendHealthMetricsContext(lines, metrics, { recentDays = 14, exclude = new Set(), today = new Date() } = {}) {
  if (!metrics) return;

  const asOf = dateOnlyString(today);
  const cutoff = relativeDateString(asOf, -(recentDays - 1));
  const inWindow = (entry) => isObservedOnOrBefore(entry, asOf) && entry.date >= cutoff;

  if (!exclude.has('otherWorkouts')) {
    const recentWorkouts = (metrics.otherWorkouts ?? []).filter(inWindow);
    if (recentWorkouts.length > 0) {
      lines.push('');
      lines.push(`Other workouts (last ${recentDays} days):`);
      for (const w of recentWorkouts) {
        const parts = [`${w.durationSecs ? Math.round(w.durationSecs / 60) : '?'} min`];
        if (w.distanceKm) parts.push(`${w.distanceKm.toFixed(1)} km`);
        if (w.avgHR) parts.push(`avg HR ${w.avgHR} bpm`);
        if (w.calories) parts.push(`${w.calories} kcal`);
        if (w.effortScore) parts.push(`effort ${w.effortScore}/10`);
        lines.push(`  ${w.date} ${w.workoutType}: ${parts.join(', ')}`);
      }
    }

    // Weekly cardio volume summary (always last 7 days regardless of recentDays)
    const sevenDayCutoff = relativeDateString(asOf, -6);
    const weekCardio = (metrics.otherWorkouts ?? []).filter((w) => isObservedOnOrBefore(w, asOf) && w.date >= sevenDayCutoff);
    if (weekCardio.length > 0) {
      const totalSecs = weekCardio.reduce((sum, w) => sum + (w.durationSecs ?? 0), 0);
      const totalMins = Math.round(totalSecs / 60);
      const totalKm = weekCardio.reduce((sum, w) => sum + (w.distanceKm ?? 0), 0);
      const distPart = totalKm > 0 ? `, ${totalKm.toFixed(1)} km total` : '';
      lines.push(`Cardio last 7 days: ${weekCardio.length} sessions, ${totalMins} min${distPart}`);
    }
  }

  if (!exclude.has('recovery')) {
    const recentRestingHR = canonicalMetricRows(metrics.restingHR, asOf).filter((entry) => entry.date >= cutoff);
    if (recentRestingHR.length > 0) {
      const avg = Math.round(recentRestingHR.reduce((s, m) => s + m.value, 0) / recentRestingHR.length);
      const latest = recentRestingHR[recentRestingHR.length - 1];
      lines.push('');
      lines.push(`Resting HR (last ${recentDays} days): avg ${avg} bpm, latest ${Math.round(latest.value)} bpm (${latest.date}); ${recentRestingHR.length} observed days, baseline ${recoveryBaseline(recentRestingHR, today).status}`);
    }

    const recentHRV = canonicalMetricRows(metrics.hrv, asOf).filter((entry) => entry.date >= cutoff);
    if (recentHRV.length > 0) {
      const avg = Math.round(recentHRV.reduce((s, m) => s + m.value, 0) / recentHRV.length);
      const latest = recentHRV[recentHRV.length - 1];
      lines.push(`HRV (last ${recentDays} days): avg ${avg} ms, latest ${Math.round(latest.value)} ms (${latest.date}); ${recentHRV.length} observed days, baseline ${recoveryBaseline(recentHRV, today).status}`);
    }

    const recentVO2Max = canonicalMetricRows(metrics.vo2Max, asOf).filter((entry) => entry.date >= cutoff);
    if (recentVO2Max.length > 0) {
      const latest = recentVO2Max[recentVO2Max.length - 1];
      lines.push(`VO2 Max: ${Math.round(latest.value * 10) / 10} ml/kg/min (${latest.date})`);
    }

    const recentSleep = normalizedSleepRows(metrics.sleep).filter((m) => m.date >= cutoff && m.date <= asOf);
    if (recentSleep.length > 0) {
      const avgHours = (recentSleep.reduce((sum, row) => sum + row.hours, 0) / recentSleep.length).toFixed(1);
      const latestRecorded = recentSleep.at(-1);
      const latestCurrent = recentSleep.filter((entry) => isCurrentSleepSignal(entry, { today })).at(-1) ?? null;
      if (latestCurrent) {
        lines.push(`Sleep (last ${recentDays} days): avg ${avgHours}h/night, last night ${latestCurrent.hours.toFixed(1)}h (${latestCurrent.date})`);
      } else {
        const ageDays = sleepAgeDays(latestRecorded, today);
        lines.push(`Sleep (last ${recentDays} days): avg ${avgHours}h/night, latest recorded sleep was ${formatSleepAge(ageDays)} (${latestRecorded.date}); no current sleep reading.`);
      }
    }

    const recentRespiratoryRate = canonicalMetricRows(metrics.respiratoryRate, asOf).filter((entry) => entry.date >= cutoff);
    if (recentRespiratoryRate.length > 0) {
      const avg = recentRespiratoryRate.reduce((s, m) => s + m.value, 0) / recentRespiratoryRate.length;
      const latest = recentRespiratoryRate[recentRespiratoryRate.length - 1];
      lines.push(`Respiratory rate (last ${recentDays} days): avg ${avg.toFixed(1)} rpm, latest ${latest.value.toFixed(1)} rpm (${latest.date})`);
    }

    const recentBodyTemp = canonicalMetricRows(metrics.bodyTemperature, asOf).filter((entry) => entry.date >= cutoff);
    if (recentBodyTemp.length > 0) {
      const avg = recentBodyTemp.reduce((s, m) => s + m.value, 0) / recentBodyTemp.length;
      const latest = recentBodyTemp[recentBodyTemp.length - 1];
      lines.push(`Body temperature (last ${recentDays} days): avg ${avg.toFixed(1)}°C, latest ${latest.value.toFixed(1)}°C (${latest.date})`);
    }
  }

  if (!exclude.has('bodyWeight')) {
    const recentBodyWeight = canonicalBodyWeightRows(metrics.bodyWeight, asOf).filter((entry) => entry.date >= cutoff);
    if (recentBodyWeight.length > 0) {
      const latest = recentBodyWeight[recentBodyWeight.length - 1];
      const earliest = recentBodyWeight[0];
      const delta = (latest.value - earliest.value).toFixed(1);
      const trend = delta > 0 ? `+${delta}` : delta;
      lines.push(`Body weight (last ${recentDays} days): latest ${latest.value.toFixed(1)} kg (${latest.date}), ${recentBodyWeight.length} readings, trend ${trend} kg`);
    }
  }
}

function estimateEffort(workout) {
  // If user-rated effort exists, use it
  if (workout.effortScore && workout.effortScore > 0) return workout.effortScore;
  // Estimate from duration: base 3 for <20min, 5 for 20-45min, 7 for 45-75min, 8 for 75min+
  const mins = workout.durationSecs ? workout.durationSecs / 60 : (workout.durationMins ?? 0);
  if (mins <= 0) return 3;
  let base = mins < 20 ? 3 : mins < 45 ? 5 : mins < 75 ? 7 : 8;
  // Adjust up for high HR
  if (workout.avgHR && workout.avgHR > 150) base = Math.min(10, base + 1);
  if (workout.avgHR && workout.avgHR > 170) base = Math.min(10, base + 1);
  return base;
}

function readinessBandForTSB(tsb) {
  if (tsb <= -20) return 'high_fatigue';
  if (tsb <= -10) return 'hard_training';
  if (tsb < 5) return 'productive';
  if (tsb < 15) return 'fresh';
  return 'very_fresh';
}

function confidenceBandForHistory(historyDays) {
  if (historyDays >= 28) return 'high';
  if (historyDays >= 14) return 'medium';
  return 'low';
}

function computeReadiness(dailyLoads, earliestDate, today, historyDays) {
  const tauAcuteDays = 7;
  const tauChronicDays = 28;
  const alphaAcute = 1 - Math.exp(-1 / tauAcuteDays);
  const alphaChronic = 1 - Math.exp(-1 / tauChronicDays);

  if (!earliestDate) {
    return {
      tauAcuteDays,
      tauChronicDays,
      atl: 0,
      ctl: 0,
      tsb: 0,
      loadRatio: 0,
      readinessBand: 'productive',
      confidenceBand: confidenceBandForHistory(historyDays)
    };
  }

  const start = new Date(`${earliestDate}T00:00:00Z`);
  const end = new Date(today);
  end.setUTCHours(0, 0, 0, 0);

  let atl = 0;
  let ctl = 0;

  for (let cursor = new Date(start); cursor <= end; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
    const key = utcDateKey(cursor);
    const load = dailyLoads[key] ?? 0;
    atl += alphaAcute * (load - atl);
    ctl += alphaChronic * (load - ctl);
  }

  const tsb = ctl - atl;
  const loadRatio = ctl > 0 ? atl / ctl : 0;
  return {
    tauAcuteDays,
    tauChronicDays,
    atl: Math.round(atl * 10) / 10,
    ctl: Math.round(ctl * 10) / 10,
    tsb: Math.round(tsb * 10) / 10,
    loadRatio: Math.round(loadRatio * 100) / 100,
    readinessBand: readinessBandForTSB(tsb),
    confidenceBand: confidenceBandForHistory(historyDays)
  };
}

export function trainingLoad(snapshot, { asOf = new Date(), exclude = new Set() } = {}) {
  const metrics = snapshot.healthMetrics;
  const sessions = snapshot.sessions ?? [];
  const isoToday = dateOnlyString(asOf);
  const calendarDay = new Date(`${isoToday}T00:00:00Z`);

  // Collect all workouts (cardio from HealthKit + strength sessions) into a unified list
  const allWorkouts = [];

  const canonical = canonicalHealthWorkouts(exclude.has('otherWorkouts') ? [] : metrics?.otherWorkouts, { until: isoToday });
  for (const w of canonical.workouts) {
    allWorkouts.push({
      date: w.date,
      type: w.workoutType,
      source: 'healthkit',
      workoutId: w.id, startAt: w.startAt, endAt: w.endAt, localStartAt: w.localStartAt, timeZone: w.timeZone,
      sourceName: w.sourceName, timeZoneSource: w.timeZoneSource,
      durationMins: w.durationSecs == null ? null : w.durationSecs / 60,
      distanceKm: w.distanceKm ?? null,
      avgHR: exclude.has('recovery') ? null : w.avgHR,
      calories: exclude.has('recovery') ? null : w.calories,
      effortScore: w.effortScore ?? null,
      estimatedEffort: estimateEffort(exclude.has('recovery') ? { ...w, avgHR: null } : w)
    });
  }

  // Strength sessions
  for (const s of sessions) {
    const completedAt = completionDateForSession(s);
    if (!completedAt) continue;
    const date = completedAt.slice(0, 10);
    if (!isValidHealthObservationDate(date) || date > isoToday) continue;
    const durationMins = s.summary?.durationSeconds
      ? Math.round(s.summary.durationSeconds / 60)
      : null;
    const sessionEffort = s.summary?.effortScore ?? null;
    allWorkouts.push({
      date,
      type: 'strength',
      source: 'app',
      workoutId: s.id ?? null,
      durationMins,
      distanceKm: null,
      avgHR: null,
      calories: null,
      effortScore: sessionEffort,
      estimatedEffort: sessionEffort && sessionEffort > 0
        ? sessionEffort
        : estimateEffort({ durationSecs: s.summary?.durationSeconds })
    });
  }

  // Sort by date
  allWorkouts.sort((a, b) => a.date.localeCompare(b.date)
    || (Date.parse(a.startAt ?? '') || 0) - (Date.parse(b.startAt ?? '') || 0)
    || String(a.workoutId ?? '').localeCompare(String(b.workoutId ?? '')));

  const coverageDays = allWorkouts.length > 0
    ? Math.floor((new Date(`${allWorkouts[allWorkouts.length - 1].date}T00:00:00Z`) - new Date(`${allWorkouts[0].date}T00:00:00Z`)) / (24 * 60 * 60 * 1000)) + 1
    : 0;

  // Build daily load map (sum of estimated efforts per day)
  const dailyLoads = {};
  for (const w of allWorkouts) {
    dailyLoads[w.date] = (dailyLoads[w.date] ?? 0) + w.estimatedEffort;
  }

  // Calculate rolling averages
  const rolling = (windowDays) => {
    let sum = 0;
    let count = 0;
    for (let i = 0; i < windowDays; i++) {
      const key = utcDateOffset(calendarDay, i);
      if (dailyLoads[key]) {
        sum += dailyLoads[key];
        count++;
      }
    }
    return { total: sum, activeDays: count, avgPerDay: windowDays > 0 ? sum / windowDays : 0 };
  };

  const last7 = rolling(7);
  const last28 = rolling(28);
  const readiness = computeReadiness(
    dailyLoads,
    allWorkouts[0]?.date ?? null,
    calendarDay,
    coverageDays
  );

  // Per-type breakdown (last 28 days)
  const cutoff28Str = utcDateOffset(calendarDay, 27);
  const recentWorkouts = allWorkouts.filter((w) => w.date >= cutoff28Str);

  const byType = {};
  for (const w of recentWorkouts) {
    if (!byType[w.type]) {
      byType[w.type] = { count: 0, totalEffort: 0, totalDurationMins: 0, totalDistanceKm: null, sessionsWithDistance: 0 };
    }
    byType[w.type].count++;
    byType[w.type].totalEffort += w.estimatedEffort;
    byType[w.type].totalDurationMins += w.durationMins ?? 0;
    if (w.distanceKm != null) {
      byType[w.type].totalDistanceKm = (byType[w.type].totalDistanceKm ?? 0) + w.distanceKm;
      byType[w.type].sessionsWithDistance++;
    }
  }

  for (const total of Object.values(byType)) {
    total.totalDurationMins = Math.round(total.totalDurationMins * 100) / 100;
    if (total.totalDistanceKm != null) total.totalDistanceKm = Math.round(total.totalDistanceKm * 100) / 100;
  }

  // Status: compare 7-day avg to 28-day avg
  let status = coverageDays > 0 && coverageDays < 28 ? 'building-baseline' : 'typical';
  if (status !== 'building-baseline' && last28.avgPerDay > 0) {
    const ratio = last7.avgPerDay / last28.avgPerDay;
    if (ratio > 1.15) status = 'above';
    else if (ratio < 0.85) status = 'below';
  }

  return {
    available: recentWorkouts.length > 0,
    asOf: isoToday,
    coverageDays,
    coverageNote: 'Calendar span between the first and latest recorded workout, including gaps. It does not establish continuous observation.',
    observedWorkoutDays: new Set(allWorkouts.map((workout) => workout.date)).size,
    baselineEstablished: coverageDays >= 28,
    last7Days: {
      totalLoad: last7.total,
      activeDays: last7.activeDays,
      avgPerDay: Math.round(last7.avgPerDay * 10) / 10
    },
    last28Days: {
      totalLoad: last28.total,
      activeDays: last28.activeDays,
      avgPerDay: Math.round(last28.avgPerDay * 10) / 10
    },
    status,
    statusDescription: status === 'above'
      ? 'Your recent training load is above your baseline — consider recovery.'
      : status === 'below'
        ? 'Your recent training load is below your baseline — you have capacity for more.'
        : status === 'building-baseline'
          ? 'Training load needs a fuller 28-day history before the baseline comparison is meaningful.'
          : 'Your recent training load is consistent with your baseline.',
    readiness,
    byType,
    workoutHistory: {
      since: cutoff28Str, until: isoToday, totalWorkouts: recentWorkouts.length,
      returnedWorkouts: Math.min(20, recentWorkouts.length), truncated: recentWorkouts.length > 20,
      historyTool: 'get_cardio_workout_history',
      note: 'Recent workouts mix strength and non-strength within 28 days. Use get_cardio_workout_history for dated, paginated non-strength history and weekly totals. Average HR and effort scores do not establish Zone 2 minutes.',
      duplicatesRemoved: canonical.duplicatesRemoved, invalidRecords: canonical.invalidRecords
    },
    dailyLoads: Object.entries(dailyLoads)
      .filter(([date]) => date >= cutoff28Str)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, load]) => ({ date, load })),
    recentWorkouts: recentWorkouts.slice(-20).map((w) => ({
      workoutId: w.workoutId,
      startAt: w.startAt ?? null, endAt: w.endAt ?? null, localStartAt: w.localStartAt ?? null,
      timeZone: w.timeZone ?? null, sourceName: w.sourceName ?? null, timeZoneSource: w.timeZoneSource ?? null,
      intensity: 'unknown', zoneMinutes: null,
      date: w.date,
      type: w.type,
      source: w.source,
      durationMins: w.durationMins,
      effortScore: w.effortScore,
      estimatedEffort: w.estimatedEffort,
      avgHR: w.avgHR,
      calories: w.calories,
      distanceKm: w.distanceKm
    }))
  };
}

export function healthSummary(snapshot, days = 14, { today = new Date() } = {}) {
  const metrics = snapshot.healthMetrics;
  const trainingLoadSummary = (() => {
    const tl = trainingLoad(snapshot, { asOf: today });
    return {
      available: tl.available,
      baselineEstablished: tl.baselineEstablished,
      coverageDays: tl.coverageDays,
      status: tl.status,
      last7Days: tl.last7Days,
      last28Days: tl.last28Days
    };
  })();
  const activity = weeklyActivitySummary(metrics, { asOf: today });
  if (!metrics) return { available: false, activity, trainingLoad: trainingLoadSummary };

  const asOf = dateOnlyString(today);
  const cutoff = relativeDateString(asOf, -(days - 1));
  const inWindow = (entry) => isObservedOnOrBefore(entry, asOf) && entry.date >= cutoff;

  const recentWorkouts = (metrics.otherWorkouts ?? []).filter(inWindow);
  const recentRestingHR = canonicalMetricRows(metrics.restingHR, asOf).filter((entry) => entry.date >= cutoff);
  const recentHRV = canonicalMetricRows(metrics.hrv, asOf).filter((entry) => entry.date >= cutoff);
  const recentVO2Max = canonicalMetricRows(metrics.vo2Max, asOf).filter((entry) => entry.date >= cutoff);
  const recentSleep = normalizedSleepRows(metrics.sleep).filter((m) => m.date >= cutoff && m.date <= asOf);
  const currentSleep = recentSleep.filter((entry) => isCurrentSleepSignal(entry, { today }));
  const latestRecordedSleep = recentSleep.at(-1) ?? null;

  const avg = (arr) => arr.length > 0 ? arr.reduce((s, m) => s + m.value, 0) / arr.length : null;

  return {
    available: true,
    days,
    cardio: recentWorkouts.map((w) => ({
      date: w.date,
      workoutType: w.workoutType,
      durationMins: w.durationSecs ? Math.round(w.durationSecs / 60) : null,
      distanceKm: w.distanceKm ?? null,
      avgHR: w.avgHR ?? null,
      calories: w.calories ?? null
    })),
    activity,
    restingHR: {
      avg: recentRestingHR.length > 0 ? Math.round(avg(recentRestingHR)) : null,
      latest: recentRestingHR.length > 0 ? { value: Math.round(recentRestingHR.at(-1).value), date: recentRestingHR.at(-1).date } : null,
      readings: recentRestingHR.length,
      baseline: recoveryBaseline(recentRestingHR, today)
    },
    hrv: {
      avg: recentHRV.length > 0 ? Math.round(avg(recentHRV)) : null,
      latest: recentHRV.length > 0 ? { value: Math.round(recentHRV.at(-1).value), date: recentHRV.at(-1).date } : null,
      readings: recentHRV.length,
      baseline: recoveryBaseline(recentHRV, today)
    },
    vo2Max: {
      latest: recentVO2Max.length > 0 ? { value: Math.round(recentVO2Max.at(-1).value * 10) / 10, date: recentVO2Max.at(-1).date } : null,
      readings: recentVO2Max.length
    },
    sleep: {
      avgHours: recentSleep.length > 0 ? Math.round(recentSleep.reduce((sum, row) => sum + row.hours, 0) / recentSleep.length * 10) / 10 : null,
      latestNight: currentSleep.length > 0 ? { hours: Math.round(currentSleep.at(-1).hours * 10) / 10, date: currentSleep.at(-1).date } : null,
      latestRecordedNight: latestRecordedSleep ? {
        hours: Math.round(latestRecordedSleep.hours * 10) / 10,
        date: latestRecordedSleep.date,
        stale: !isCurrentSleepSignal(latestRecordedSleep, { today })
      } : null,
      latestNightAgeDays: latestRecordedSleep ? sleepAgeDays(latestRecordedSleep, today) : null,
      nights: recentSleep.length,
      currentNights: currentSleep.length
    },
    bodyWeight: (() => {
      const profileWeightKg = Number(snapshot.user?.weightKg);
      const resolvedProfileWeightKg = Number.isFinite(profileWeightKg) && profileWeightKg > 0
        ? Math.round(profileWeightKg * 10) / 10
        : null;
      const rows = canonicalBodyWeightRows(metrics.bodyWeight, asOf);
      const recent = rows.filter((m) => m.date >= cutoff);
      if (recent.length === 0 && resolvedProfileWeightKg != null) {
        return {
          latest: { value: resolvedProfileWeightKg, date: null, source: 'profile', stale: false },
          trend: null,
          readings: 0,
          totalReadings: rows.length
        };
      }
      if (recent.length === 0) {
        const latestKnown = rows.at(-1);
        if (!latestKnown) return { latest: null, readings: 0, totalReadings: 0 };
        return {
          latest: {
            value: Math.round(latestKnown.value * 10) / 10,
            date: latestKnown.date,
            source: 'healthkit',
            stale: true
          },
          trend: null,
          readings: 0,
          totalReadings: rows.length
        };
      }
      return {
        latest: {
          value: Math.round(recent.at(-1).value * 10) / 10,
          date: recent.at(-1).date,
          source: 'healthkit',
          stale: false
        },
        trend: Math.round((recent.at(-1).value - recent[0].value) * 10) / 10,
        readings: recent.length,
        totalReadings: rows.length
      };
    })(),
    respiratoryRate: (() => {
      const recent = canonicalMetricRows(metrics.respiratoryRate, asOf).filter((entry) => entry.date >= cutoff);
      if (recent.length === 0) return { avg: null, latest: null, readings: 0 };
      return {
        avg: Math.round(avg(recent) * 10) / 10,
        latest: { value: Math.round(recent.at(-1).value * 10) / 10, date: recent.at(-1).date },
        readings: recent.length
      };
    })(),
    bodyTemperature: (() => {
      const recent = canonicalMetricRows(metrics.bodyTemperature, asOf).filter((entry) => entry.date >= cutoff);
      if (recent.length === 0) return { avg: null, latest: null, readings: 0 };
      return {
        avg: Math.round(avg(recent) * 10) / 10,
        latest: { value: Math.round(recent.at(-1).value * 10) / 10, date: recent.at(-1).date },
        readings: recent.length
      };
    })(),
    trainingLoad: trainingLoadSummary
  };
}

function weeklyActivitySummary(metrics, { asOf = new Date() } = {}) {
  const exerciseMinutes = Array.isArray(metrics?.exerciseMinutes) ? metrics.exerciseMinutes : [];
  const candidate = new Date(asOf);
  const today = Number.isNaN(candidate.getTime()) ? new Date() : candidate;
  const asOfKey = dateOnlyString(today);
  const cutoff = new Date(today);
  cutoff.setUTCDate(cutoff.getUTCDate() - 6);
  const cutoffKey = utcDateKey(cutoff);

  const last7DaysMinutes = canonicalDailyHealthObservations(exerciseMinutes, {
    asOf: asOfKey,
    isValid: (entry) => Number.isFinite(entry?.value),
    toRow: (entry, date) => ({ date, value: entry.value })
  })
    .filter((entry) => entry.date >= cutoffKey)
    .reduce((sum, m) => sum + m.value, 0);
  const roundedMinutes = Math.round(last7DaysMinutes);

  const level = roundedMinutes >= 300
    ? 'highly-active'
    : roundedMinutes >= 150
      ? 'active'
      : 'building';

  return {
    available: exerciseMinutes.length > 0,
    source: 'healthkit_apple_exercise_time',
    windowDays: 7,
    minutes: roundedMinutes,
    level,
    thresholds: {
      activeMinutes: 150,
      highlyActiveMinutes: 300
    }
  };
}

export function vitalsSummaryContext(snapshot, { exclude = new Set(), today = new Date() } = {}) {
  const lines = [];
  const anchorDate = today instanceof Date ? today : new Date(today);
  const resolvedToday = Number.isNaN(anchorDate.getTime()) ? new Date() : anchorDate;
  lines.push(`Date: ${dateOnly(resolvedToday)} (${WEEKDAY_NAMES[isoWeekdayOf(resolvedToday)]})`);

  // Training context
  const cutoff = new Date(resolvedToday);
  cutoff.setDate(cutoff.getDate() - 7);
  const recentSessions = (snapshot.sessions ?? [])
    .filter((s) => {
      const completedAt = completionDateForSession(s);
      if (!completedAt) return false;
      const d = new Date(completedAt);
      return d >= cutoff;
    });

  if (recentSessions.length > 0) {
    lines.push(`Training last 7 days: ${recentSessions.length} sessions.`);
    let weightedVolume = 0;
    let bwTotalReps = 0;
    for (const s of recentSessions) {
      for (const ex of s.exercises ?? []) {
        const bw = isBodyweightExercise(ex.sets);
        for (const set of ex.sets ?? []) {
          if (set.isComplete === false) continue;
          const w = Number(set.weight ?? 0);
          const r = Number(set.reps ?? 0);
          if (bw) {
            bwTotalReps += r;
          } else {
            weightedVolume += w * r;
          }
        }
      }
    }
    if (weightedVolume > 0) lines.push(`Weighted volume: ${Math.round(weightedVolume)} kg.`);
    if (bwTotalReps > 0) lines.push(`Bodyweight exercise reps: ${bwTotalReps}.`);
  } else {
    lines.push('No training sessions in the last 7 days.');
  }

  // Current program phase and schedule
  const prog = snapshot.currentProgram ?? resolveProgramForQuery(snapshot, null);
  if (prog) {
    lines.push(`Current program: ${prog.name}.`);
    for (const line of completedThisCycleLines(prog)) lines.push(line);
    const schedule = resolveProgramSchedule(prog, today, snapshot);
    const scheduleLine = formatScheduleLine(schedule);
    if (scheduleLine) lines.push(scheduleLine);
  }

  const vitals = healthSummary(snapshot, 14, { today: resolvedToday });
  const vitalsSignals = [];
  const restingHRBaseline = exclude.has('recovery') ? 'excluded' : vitals.restingHR?.baseline.status ?? 'missing';
  const hrvBaseline = exclude.has('recovery') ? 'excluded' : vitals.hrv?.baseline.status ?? 'missing';
  lines.push(`Recovery baseline evidence: restingHR=${restingHRBaseline}; hrv=${hrvBaseline}.`);
  lines.push('Only available baselines support recovery comparisons. Missing, excluded, stale or insufficient metrics do not establish normal values, stability, drift or readiness.');
  if (!exclude.has('trainingLoad') && vitals.trainingLoad?.available) {
    const load = vitals.trainingLoad;
    vitalsSignals.push({
      id: 'training-load',
      category: 'load',
      summary: `Training load status: ${load.status}`,
      detail: `7d avg ${load.last7Days.avgPerDay}, 28d avg ${load.last28Days.avgPerDay}`,
      impact: load.status === 'above' || load.status === 'below' ? 9 : 6,
      confidence: load.baselineEstablished ? 8 : 6,
      novelty: 7,
      actionability: 9
    });
  }
  if (!exclude.has('recovery')) {
    if (restingHRBaseline === 'available' && vitals.restingHR?.avg != null && vitals.restingHR.latest?.value != null) {
      const drift = vitals.restingHR.latest.value - vitals.restingHR.avg;
      if (Math.abs(drift) >= 3) {
        vitalsSignals.push({
          id: 'resting-hr-drift',
          category: 'recovery',
          summary: `Resting HR drift ${drift > 0 ? '+' : ''}${drift} bpm vs 14d average`,
          detail: `Latest ${vitals.restingHR.latest.value} bpm on ${vitals.restingHR.latest.date}, avg ${vitals.restingHR.avg}`,
          impact: drift > 0 ? 8 : 6,
          confidence: 8,
          novelty: 7,
          actionability: 8
        });
      }
    }
    if (hrvBaseline === 'available' && vitals.hrv?.avg != null && vitals.hrv.latest?.value != null) {
      const drift = vitals.hrv.latest.value - vitals.hrv.avg;
      if (Math.abs(drift) >= 5) {
        vitalsSignals.push({
          id: 'hrv-drift',
          category: 'recovery',
          summary: `HRV drift ${drift > 0 ? '+' : ''}${drift} ms vs 14d average`,
          detail: `Latest ${vitals.hrv.latest.value} ms on ${vitals.hrv.latest.date}, avg ${vitals.hrv.avg}`,
          impact: drift < 0 ? 8 : 6,
          confidence: 8,
          novelty: 7,
          actionability: 8
        });
      }
    }
    if (vitals.sleep?.latestNight != null && vitals.sleep.avgHours != null) {
      const drift = vitals.sleep.latestNight.hours - vitals.sleep.avgHours;
      if (Math.abs(drift) >= 1) {
        vitalsSignals.push({
          id: 'sleep-drift',
          category: 'recovery',
          summary: `Last night's sleep ${drift > 0 ? '+' : ''}${drift.toFixed(1)}h vs 14d average`,
          detail: `Last night ${vitals.sleep.latestNight.hours}h (${vitals.sleep.latestNight.date}), avg ${vitals.sleep.avgHours}h`,
          impact: drift < 0 ? 8 : 6,
          confidence: 9,
          novelty: 7,
          actionability: 7
        });
      }
    }
  }
  const rankedVitalsSignals = rankPrioritySignals(vitalsSignals);
  if (rankedVitalsSignals.length > 0) {
    lines.push('');
    lines.push('Priority signals:');
    for (const signal of rankedVitalsSignals) {
      lines.push(`  [${signal.rank}] ${signal.summary} (score ${signal.score})`);
      if (signal.detail) lines.push(`    ${signal.detail}`);
    }
  }

  // Health metrics
  const metrics = snapshot.healthMetrics;
  if (metrics) {
    appendHealthMetricsContext(lines, metrics, { recentDays: 14, exclude, today: resolvedToday });
  }

  appendExcludeNote(lines, exclude);

  return lines.join('\n');
}
