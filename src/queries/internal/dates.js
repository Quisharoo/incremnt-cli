// Date / timestamp helpers shared across every queries domain.
//
// Pure functions (no snapshot or domain knowledge), so they live in internal/
// with no back-imports from domain modules. dateOnlyString and relativeDateString
// are also part of the public surface (re-exported via the common.js facade).

export function completionDateForSession(session) {
  return session.completedAt ?? session.summary?.date ?? session.date;
}

export function isIsoDateOnly(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export const WEEKDAY_NAMES = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

export function isoWeekdayOf(date) {
  const jsDay = date.getDay();
  return jsDay === 0 ? 7 : jsDay;
}

export function dateOnly(date) {
  return localDateString(date);
}

export function shiftDate(date, days) {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

export function sessionDateKey(session) {
  const storedDate = String(session?.date ?? '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(storedDate)) return storedDate;

  const fallback = completionDateForSession(session);
  if (!fallback) return null;

  const fallbackDate = String(fallback).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(fallbackDate) ? fallbackDate : null;
}

export function localDateString(date) {
  const current = new Date(date);
  const year = current.getFullYear();
  const month = String(current.getMonth() + 1).padStart(2, '0');
  const day = String(current.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function startOfCurrentIsoWeek(date = new Date()) {
  const current = new Date(date);
  current.setHours(0, 0, 0, 0);
  const jsDay = current.getDay();
  const isoDay = jsDay === 0 ? 7 : jsDay;
  current.setDate(current.getDate() - (isoDay - 1));
  return localDateString(current);
}

export function latestSourceTimestampFromDates(dates) {
  const validDates = dates
    .map((date) => String(date ?? '').slice(0, 10))
    .filter(Boolean)
    .sort();
  return validDates.at(-1) ?? null;
}

export function latestSourceTimestamp(values) {
  const valid = values
    .map((value) => String(value ?? '').trim())
    .filter(Boolean)
    .sort();
  return valid.at(-1) ?? null;
}

export function dateOnlyUtcMs(date) {
  const iso = String(date ?? '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const ms = Date.parse(`${iso}T00:00:00.000Z`);
  return Number.isFinite(ms) ? ms : null;
}

export function dateOnlyString(value) {
  const raw = String(value ?? '');
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? localDateString(new Date()) : localDateString(parsed);
}

export function daysAgoFromDate(date, today = new Date()) {
  const dateMs = dateOnlyUtcMs(date);
  const todayMs = dateOnlyUtcMs(dateOnlyString(today));
  if (dateMs == null || todayMs == null) return null;
  return Math.max(0, Math.round((todayMs - dateMs) / (24 * 60 * 60 * 1000)));
}

export function recencyFields(date, { today = new Date(), recencyCutoffDays = 14 } = {}) {
  const daysAgo = daysAgoFromDate(date, today);
  const isStale = daysAgo != null && daysAgo > recencyCutoffDays;
  let recencyLabel = null;
  if (daysAgo === 0) recencyLabel = 'today';
  else if (daysAgo === 1) recencyLabel = '1 day ago';
  else if (daysAgo != null) recencyLabel = `${daysAgo} days ago`;
  return { daysAgo, recencyLabel, isStale, recencyCutoffDays };
}

export function relativeDateString(today = new Date(), dayOffset = 0) {
  const todayIso = dateOnlyString(today);
  const todayMs = dateOnlyUtcMs(todayIso);
  if (todayMs == null) return dateOnlyString(new Date(Date.now() + dayOffset * 24 * 60 * 60 * 1000));
  return new Date(todayMs + dayOffset * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function isoWeekStartOffset(weekStart, weeksBack) {
  const ms = new Date(`${weekStart}T00:00:00.000Z`).getTime() - weeksBack * 7 * 24 * 60 * 60 * 1000;
  return new Date(ms).toISOString().slice(0, 10);
}

export function isoDateOffset(isoDate, days) {
  const ms = new Date(`${isoDate}T00:00:00.000Z`).getTime() + days * 24 * 60 * 60 * 1000;
  return new Date(ms).toISOString().slice(0, 10);
}

export function normalizeDateOnly(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  if (/^\d{4}-\d{2}$/.test(raw)) return `${raw}-01`;
  if (/^\d{4}$/.test(raw)) return `${raw}-01-01`;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

export function isoDateOnlyOrNull(value) {
  const raw = String(value ?? '');
  return /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : null;
}

export function normalizedToolDateOnly(value) {
  return dateOnlyString(value ?? new Date());
}

export function utcDateKey(date) {
  return date.toISOString().slice(0, 10);
}

export function utcDateOffset(baseDate, daysAgo) {
  const value = new Date(baseDate);
  value.setUTCHours(0, 0, 0, 0);
  value.setUTCDate(value.getUTCDate() - daysAgo);
  return utcDateKey(value);
}
