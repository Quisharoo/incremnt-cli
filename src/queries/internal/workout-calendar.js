import { isRotationPlan } from './schedule.js';

function dateOnly(value) {
  const text = String(value ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const date = new Date(`${text}T12:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === text ? text : null;
}

function time(value) {
  const text = String(value ?? '');
  return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(text) ? text : null;
}

function placementFact(date, placement) {
  if (!placement || typeof placement !== 'object') return null;
  if (placement.dayID !== undefined && typeof placement.dayID !== 'string') return null;
  const alertMinutes = Number(placement.alertMinutes);
  return {
    date,
    ...(placement.dayID === undefined ? { suppressed: true } : { dayId: placement.dayID }),
    ...(time(placement.time) ? { time: time(placement.time) } : {}),
    ...(Number.isInteger(alertMinutes) && alertMinutes >= 0 && alertMinutes <= 1440 ? { alertMinutes } : {}),
    ...(placement.requiresSetDays === true ? { requiresSetDays: true } : {})
  };
}

// Each edit is append-only. The last usable placement for a local date is the
// current one, and an omitted dayID deliberately suppresses that calendar slot.
export function workoutCalendarPlacements(program) {
  if (!program) return [];
  const byDate = new Map();
  for (const edit of program.workoutCalendarEdits ?? []) {
    for (const [rawDate, placement] of Object.entries(edit?.placements ?? {})) {
      const date = dateOnly(rawDate);
      if (!date || (placement?.requiresSetDays === true && isRotationPlan(program))) continue;
      const fact = placementFact(date, placement);
      if (fact) byDate.set(date, fact);
    }
  }
  return [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date));
}
