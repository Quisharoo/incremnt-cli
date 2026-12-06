// Increment Score primitives: numeric extraction, driver labelling, and history
// normalization. Shared by the health (increment-score) and weekly (score-digest)
// domains, so they live in internal/ with no back-imports from domain modules.
import { enrichScoreSnapshots } from '../../score-context.js';

export function scoreComponentNumber(value) {
  const num = typeof value === 'number' ? value : value?.score;
  return typeof num === 'number' && Number.isFinite(num) ? num : null;
}

export function scoreDriverLabels(list, limit = 5) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, limit).map((d) => d?.label ?? d?.message ?? d?.id ?? d?.driver).filter(Boolean);
}

export function normalizeScoreHistory(raw) {
  const history = Array.isArray(raw?.history) ? raw.history : Array.isArray(raw) ? raw : [];
  const latest = raw?.latest ?? history[0] ?? null;
  const first = history[0] ?? null;
  const sameFirst = latest && first && (
    (latest.snapshotAt && first.snapshotAt && latest.snapshotAt === first.snapshotAt) ||
    (latest === first)
  );
  const mergedHistory = latest && sameFirst
    ? [{ ...first, ...latest }, ...history.slice(1)]
    : latest
      ? [latest, ...history]
      : history;
  return enrichScoreSnapshots(mergedHistory);
}
