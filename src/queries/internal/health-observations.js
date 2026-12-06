import { dateOnlyUtcMs } from './dates.js';

export function isValidHealthObservationDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const milliseconds = dateOnlyUtcMs(value);
  return milliseconds != null && new Date(milliseconds).toISOString().slice(0, 10) === value;
}

export function healthObservationTimestampMilliseconds(value) {
  if (typeof value !== 'string') return null;
  const date = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value)?.[1];
  if (!date || !isValidHealthObservationDate(date)) return null;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? milliseconds : null;
}

// Daily HealthKit exports occasionally overlap during a refresh. Prefer the
// newest valid fetch receipt; absent receipts preserve the later source entry,
// matching the mobile daily-window rule. `toRow` deliberately exposes only
// fields required by the caller, never a raw HealthKit entry.
export function canonicalDailyHealthObservations(entries, {
  asOf = '9999-12-31',
  dateForEntry = (entry) => entry?.date,
  isValid = () => true,
  toRow = (entry, date) => ({ date, value: entry.value })
} = {}) {
  const byDate = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const date = dateForEntry(entry);
    if (!isValidHealthObservationDate(date) || date > asOf || !isValid(entry)) continue;
    const previous = byDate.get(date);
    const candidateFetchedAt = healthObservationTimestampMilliseconds(entry?.fetchedAt);
    const previousFetchedAt = healthObservationTimestampMilliseconds(previous?.fetchedAt);
    const shouldReplace = previous == null
      || (candidateFetchedAt != null && (previousFetchedAt == null || candidateFetchedAt >= previousFetchedAt))
      || (candidateFetchedAt == null && previousFetchedAt == null);
    if (shouldReplace) byDate.set(date, entry);
  }
  return [...byDate.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([date, entry]) => toRow(entry, date));
}
