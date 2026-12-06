import { canonicalHealthWorkouts, workoutNumber as nonnegative, workoutTimestamp as timestamp } from './internal/health-workouts.js';
import { createHash } from 'node:crypto';
import { coachToolResult, boundedInteger } from './internal/tool-result.js';
import { dateOnlyString, relativeDateString } from './internal/dates.js';
import { isValidHealthObservationDate } from './internal/health-observations.js';

const positive = value => Number.isFinite(value) && value > 0 ? value : null;
const round = value => Math.round(value * 100) / 100;
const dateOr = (value, fallback) => isValidHealthObservationDate(value) ? value : fallback;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);

function weekStart(date) {
  const day = new Date(`${date}T12:00:00Z`).getUTCDay() || 7;
  return relativeDateString(date, 1 - day);
}

// Individual HealthKit workouts are separate evidence from daily activity totals.
export function getCardioWorkoutHistory(snapshot, { since = null, until = null, limit = 20, cursor = null, exclude = new Set(), today = new Date() } = {}) {
  const end = dateOr(until, dateOnlyString(today));
  const requestedStart = dateOr(since, relativeDateString(end, -29));
  const start = [requestedStart, relativeDateString(end, -364)].sort().at(-1);
  limit = boundedInteger(limit, { defaultValue: 20, min: 1, max: 50 });
  const params = { since: start, until: end, limit, cursor };
  const facts = {
    coverage: { status: 'missing', since: start, until: end },
    permissionStatus: 'unknown',
    coverageNote: 'These are synced recorded workouts, not proof of complete activity or HealthKit permission. No records is distinct from sharing disabled. Daily exercise minutes and average heart rate do not establish Zone 2.',
    intensityNote: 'Intensity and zone minutes are unknown: this source does not export time in individualized heart-rate zones. Do not count unknown sessions as easy cardio or prescribe extra sessions as though unobserved activity were zero.',
    weeklyTotals: [], totalWorkouts: null, nextCursor: null
  };
  if (exclude.has('otherWorkouts') || snapshot.aiCoachSettings?.includeOtherWorkouts !== true) {
    return coachToolResult('get_cardio_workout_history', params, { facts: { ...facts, coverage: { status: 'excluded' } }, missingDataFlags: ['other_workouts_excluded'] });
  }
  const source = snapshot.healthMetrics?.otherWorkouts;
  if (!Array.isArray(source)) return coachToolResult('get_cardio_workout_history', params, { facts, missingDataFlags: ['no_workout_history'] });
  const canonical = canonicalHealthWorkouts(source, { since: start, until: end });
  let invalidRecords = canonical.invalidRecords;
  const duplicatesRemoved = canonical.duplicatesRemoved;
  const rows = [];
  for (const entry of canonical.workouts) {
    const activityType = entry.workoutType;
    const date = entry.date;
    if (!entry.id || positive(entry.durationSecs) == null) { invalidRecords++; continue; }
    const recoveryAllowed = snapshot.aiCoachSettings?.includeRecovery === true && !exclude.has('recovery');
    const startAt = timestamp(entry.startAt);
    const row = {
      workoutId: entry.id, date, activityType, durationSecs: entry.durationSecs,
      startAt, endAt: timestamp(entry.endAt), localStartAt: timestamp(entry.localStartAt),
      timeZone: typeof entry.timeZone === 'string' ? entry.timeZone : null,
      distanceKm: nonnegative(entry.distanceKm),
      averageHeartRateBpm: recoveryAllowed ? positive(entry.avgHR) : null,
      activeCalories: recoveryAllowed ? nonnegative(entry.calories) : null,
      effortScore: recoveryAllowed ? positive(entry.effortScore) : null,
      estimatedEffortScore: recoveryAllowed ? positive(entry.estimatedEffortScore) : null,
      intensity: 'unknown', zoneMinutes: null,
      provenance: { source: 'apple_health', sourceName: typeof entry.sourceName === 'string' ? entry.sourceName : null, timeZoneSource: entry.timeZoneSource ?? null },
      missingDataFlags: [
        ...(!startAt ? ['start_time_unavailable'] : []),
        ...(nonnegative(entry.distanceKm) == null ? ['distance_unavailable'] : []),
        ...(!recoveryAllowed ? ['heart_rate_excluded'] : positive(entry.avgHR) == null ? ['heart_rate_unavailable'] : []),
        'intensity_unknown'
      ]
    };
    rows.push(row);
  }
  const weekly = new Map();
  for (const row of rows) {
    const week = weekStart(row.date);
    const key = `${week}:${row.activityType}`;
    const total = weekly.get(key) ?? { weekStart: week, activityType: row.activityType, sessions: 0, minutes: 0, distanceKm: null, sessionsWithDistance: 0, intensityUnknownSessions: 0 };
    total.sessions++;
    total.minutes += row.durationSecs / 60;
    if (row.distanceKm != null) { total.distanceKm = (total.distanceKm ?? 0) + row.distanceKm; total.sessionsWithDistance++; }
    total.intensityUnknownSessions++;
    weekly.set(key, total);
  }
  const revision = digest({ start, end, rows });
  let offset = 0;
  if (cursor != null) {
    const match = /^([a-f0-9]{24}):(\d+)$/.exec(String(cursor));
    if (!match || match[1] !== revision || !Number.isSafeInteger(Number(match[2])) || Number(match[2]) > rows.length) {
      return coachToolResult('get_cardio_workout_history', params, { facts: { ...facts, coverage: { status: 'restart_required' } }, missingDataFlags: ['invalid_or_stale_cursor'] });
    }
    offset = Number(match[2]);
  }
  const page = rows.slice(offset, offset + limit);
  return coachToolResult('get_cardio_workout_history', params, {
    rows: page,
    facts: { ...facts,
      coverage: { status: rows.length ? 'available' : 'no_recorded_workouts', since: start, until: end, fetchedAt: timestamp(snapshot.healthMetrics?.fetchedAt) },
      weeklyTotals: [...weekly.values()].sort((a, b) => a.weekStart.localeCompare(b.weekStart) || a.activityType.localeCompare(b.activityType)).map(row => ({ ...row, minutes: round(row.minutes), distanceKm: row.distanceKm == null ? null : round(row.distanceKm) })),
      totalsScope: 'entire_requested_window_not_just_page',
      deduplication: 'HealthKit ID, then exact start/type/duration; differently timed copies cannot be identified reliably.',
      duplicatesRemoved, invalidRecords, totalWorkouts: rows.length,
      nextCursor: offset + limit < rows.length ? `${revision}:${offset + limit}` : null
    },
    sourceIds: page.map(row => row.workoutId), sourceTimestamp: rows[0]?.startAt ?? rows[0]?.date ?? null,
    missingDataFlags: [...(!rows.length ? ['no_recorded_workouts'] : []), ...(invalidRecords ? ['invalid_workout_records'] : [])]
  });
}
