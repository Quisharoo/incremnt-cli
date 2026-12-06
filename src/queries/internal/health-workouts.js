import { isValidHealthObservationDate } from './health-observations.js';

export const workoutNumber = value => Number.isFinite(value) && value >= 0 ? value : null;
export const workoutTimestamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)) ? value : null;
const strengthType = type => /^(?:strength(?: training)?|traditional ?strength ?training|functional ?strength ?training)$/i.test(type);
const completeness = row => Object.values(row).filter(value => value != null).length;

// Both history and training load consume the same recorded non-strength sessions.
// Missing IDs/times on legacy records cannot safely establish duplicate identity.
export function canonicalHealthWorkouts(entries, { since = '0000-01-01', until } = {}) {
  let invalidRecords = 0;
  let duplicatesRemoved = 0;
  const byIdentity = new Map();
  for (const [index, entry] of (Array.isArray(entries) ? entries : []).entries()) {
    if (!entry || !isValidHealthObservationDate(entry.date)) { invalidRecords++; continue; }
    if (entry.date < since || (until && entry.date > until)) continue;
    const workoutType = String(entry.workoutType ?? 'unknown').trim().toLowerCase() || 'unknown';
    if (strengthType(workoutType)) continue;
    const row = {
      id: typeof entry.id === 'string' && entry.id ? entry.id : null,
      date: entry.date, workoutType,
      durationSecs: workoutNumber(entry.durationSecs), distanceKm: workoutNumber(entry.distanceKm),
      avgHR: workoutNumber(entry.avgHR), calories: workoutNumber(entry.calories),
      effortScore: workoutNumber(entry.effortScore), estimatedEffortScore: workoutNumber(entry.estimatedEffortScore),
      startAt: workoutTimestamp(entry.startAt), endAt: workoutTimestamp(entry.endAt), localStartAt: workoutTimestamp(entry.localStartAt),
      timeZone: typeof entry.timeZone === 'string' ? entry.timeZone : null,
      sourceName: typeof entry.sourceName === 'string' ? entry.sourceName : null,
      timeZoneSource: typeof entry.timeZoneSource === 'string' ? entry.timeZoneSource : null
    };
    const identity = row.id ? `id:${row.id}` : `legacy:${index}`;
    const previous = byIdentity.get(identity);
    if (previous) duplicatesRemoved++;
    if (!previous || completeness(row) > completeness(previous)
      || (completeness(row) === completeness(previous) && JSON.stringify(row) < JSON.stringify(previous))) byIdentity.set(identity, row);
  }
  const seen = new Set();
  // Prefer the richest copy before suppressing cross-app re-exports with exact timing.
  const workouts = [...byIdentity.values()].sort((a, b) => completeness(b) - completeness(a) || (a.id ?? '').localeCompare(b.id ?? '')).filter(row => {
    if (!row.startAt || !(row.durationSecs > 0)) return true;
    const key = [Date.parse(row.startAt), row.workoutType, row.durationSecs].join(':');
    if (seen.has(key)) { duplicatesRemoved++; return false; }
    seen.add(key);
    return true;
  }).sort((a, b) => (b.startAt ?? b.date).localeCompare(a.startAt ?? a.date) || (a.id ?? '').localeCompare(b.id ?? ''));
  return { workouts, duplicatesRemoved, invalidRecords };
}
