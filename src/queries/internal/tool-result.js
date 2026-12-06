// Cross-cutting primitives: the coach-tool result envelope plus small pure
// helpers (dedup, clamps, option/exclude handling) used across every domain.
// No snapshot or domain knowledge, so they live in internal/ with no back-imports.
// uniqueArray, buildExcludeNote and appendExcludeNote are also public (common.js facade).

export function uniqueArray(values) {
  return [...new Set((values ?? []).filter(Boolean))];
}

export function coachToolResult(toolName, params, {
  rows = [],
  facts = {},
  sourceIds = [],
  sourceTimestamp = null,
  missingDataFlags = []
} = {}) {
  return {
    toolName,
    params,
    rows,
    facts,
    sourceTimestamp,
    sourceIds: uniqueArray(sourceIds),
    missingDataFlags: uniqueArray(missingDataFlags)
  };
}

export function clampSignalDimension(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(10, value));
}

export function normalizeExcludeSet(exclude) {
  if (exclude instanceof Set) return new Set([...exclude].map((item) => String(item)));
  return new Set(Array.isArray(exclude) ? exclude.map((item) => String(item)) : []);
}

export function boundedInteger(value, { defaultValue, min, max }) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return defaultValue;
  return Math.min(Math.max(parsed, min), max);
}

export function buildExcludeNote(exclude) {
  if (!exclude || exclude.size === 0) return null;
  const labels = [];
  if (exclude.has('recovery')) labels.push('recovery metrics (HR, HRV, sleep, VO2 max)');
  if (exclude.has('otherWorkouts')) labels.push('non-strength workouts');
  if (exclude.has('nutrition')) labels.push('nutrition (calories and macros)');
  if (exclude.has('bodyWeight')) labels.push('body weight');
  if (exclude.has('restingEnergy')) labels.push('resting energy');
  if (exclude.has('bodyMeasurements')) labels.push('body measurements (waist, height, BMI, body fat and lean mass)');
  if (exclude.has('trainingLoad')) labels.push('training load');
  if (labels.length === 0) return null;
  return `Note: The user has opted out of sharing ${labels.join(', ')} with the AI coach. Do not mention these data types or their absence. Instead, go deeper on the training data that is available — more detail on exercise progression, volume trends, and technique cues.`;
}

export function appendExcludeNote(lines, exclude) {
  const note = buildExcludeNote(exclude);
  if (note) {
    lines.push('');
    lines.push(note);
  }
}

export function requiredOption(options, primaryKey, legacyKey = null) {
  return options[primaryKey] ?? (legacyKey ? options[legacyKey] : undefined);
}
