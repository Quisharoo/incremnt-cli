import { dateOnlyString, dateOnlyUtcMs } from './dates.js';

import { healthObservationTimestampMilliseconds, isValidHealthObservationDate } from './health-observations.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function dateOnlyOrNull(value) {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  }
  if (typeof value !== 'string') return null;

  const raw = value.trim();
  if (!raw) return null;

  if (isValidHealthObservationDate(raw)) return raw;
  return healthObservationTimestampMilliseconds(raw) == null ? null : raw.slice(0, 10);
}

/** Return the date that represents when a sleep signal ended. */
export function sleepSignalDate(entry) {
  return dateOnlyOrNull(entry?.endAt ?? entry?.date);
}

/** Return the age of a sleep signal relative to an explicit calendar date. */
export function sleepAgeDays(entry, today = new Date()) {
  const signalDate = sleepSignalDate(entry);
  const asOf = dateOnlyOrNull(today) ?? dateOnlyString(new Date());
  const signalMs = dateOnlyUtcMs(signalDate);
  const asOfMs = dateOnlyUtcMs(asOf);
  if (signalMs == null || asOfMs == null) return null;
  return Math.round((asOfMs - signalMs) / DAY_MS);
}

/**
 * A sleep reading is current only for today or the previous sleep night.
 * This mirrors IncrementScoreEngine's endAt ?? date freshness policy.
 */
export function isCurrentSleepSignal(entry, { today = new Date() } = {}) {
  const ageDays = sleepAgeDays(entry, today);
  return ageDays === 0 || ageDays === 1;
}
