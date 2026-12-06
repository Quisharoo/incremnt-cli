// Exercise-name identity: normalization + canonicalization via the alias table.
//
// Shared foundation used across every queries domain (100+ call sites), so it
// lives in internal/ with no back-imports from domain modules. The two alias
// maps are built once at module load from normalizeExerciseName + the static
// alias table, so they must stay co-located with normalizeExerciseName.
import { exerciseAliasMapping } from '../../exercise-aliases.js';

export function normalizeExerciseName(name) {
  return String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

const normalizedExerciseAliasMapping = Object.fromEntries(
  Object.entries(exerciseAliasMapping).map(([canonicalName, aliases]) => [
    normalizeExerciseName(canonicalName),
    aliases.map((alias) => normalizeExerciseName(alias))
  ])
);

const exerciseReverseAliasMapping = (() => {
  const reverseMapping = new Map();

  for (const [canonicalName, aliases] of Object.entries(normalizedExerciseAliasMapping)) {
    reverseMapping.set(canonicalName, canonicalName);
    for (const alias of aliases) {
      reverseMapping.set(alias, canonicalName);
    }
  }

  return reverseMapping;
})();

export function canonicalExerciseName(name) {
  const normalized = normalizeExerciseName(name);
  return exerciseReverseAliasMapping.get(normalized) ?? normalized;
}

// A canonical name alone is insufficient for performance comparisons: 60 kg
// can mean one barbell or one of two dumbbells.
export function exerciseLoadBasisKey(exercise) {
  const name = exercise?.name ?? exercise?.exerciseName ?? exercise?.exerciseSlug;
  const rawMultiplier = Number(exercise?.volumeSemantics?.loadMultiplier);
  const loadMultiplier = Number.isFinite(rawMultiplier) && rawMultiplier > 0
    ? Math.round(rawMultiplier)
    : 1;
  return `${canonicalExerciseName(name)}|load:${loadMultiplier}`;
}

export function recommendationForExercise(recommendations, exerciseName) {
  if (!recommendations || typeof recommendations !== 'object' || Array.isArray(recommendations)) return null;
  const canonical = canonicalExerciseName(exerciseName);
  const directKeys = [
    canonical,
    normalizeExerciseName(exerciseName),
    exerciseName
  ].filter((key) => typeof key === 'string' && key.length > 0);

  for (const key of directKeys) {
    if (Object.prototype.hasOwnProperty.call(recommendations, key)) {
      return recommendations[key];
    }
  }

  for (const [key, recommendation] of Object.entries(recommendations)) {
    if (canonicalExerciseName(key) === canonical) {
      return recommendation;
    }
  }

  return null;
}

export function databaseExerciseNames(name) {
  const canonical = canonicalExerciseName(name);
  return normalizedExerciseAliasMapping[canonical] ?? [normalizeExerciseName(name)];
}

export function formatRecommendation(rec) {
  if (!rec || !rec.kind) return null;
  const amount = rec.amount ?? 0;
  const unit = rec.unit === 'reps' ? 'reps' : 'kg';
  switch (rec.kind) {
    case 'increaseWeight': return `+${amount} ${unit}`;
    case 'decreaseWeight': return `-${amount} ${unit}`;
    case 'increaseReps': return rec.targetReps ? `target reps: ${rec.targetReps.join(', ')}` : `+${amount} reps`;
    case 'deload': return amount > 0 ? `deload -${amount} ${unit}` : 'deload';
    case 'retry': return 'retry same weight';
    default: return rec.kind;
  }
}

export function formatRecommendationAction(rec) {
  if (!rec || !rec.kind) return null;
  switch (rec.kind) {
    case 'increaseWeight': return 'Increase weight';
    case 'decreaseWeight': return 'Decrease weight';
    case 'increaseReps': return 'Increase reps';
    case 'retry': return 'Repeat weight';
    case 'deload': return 'Deload';
    default: return rec.kind;
  }
}

export function publicRecommendationResolution(row) {
  if (!row) return null;
  return {
    status: row.status ?? 'none',
    reason: row.reason ?? null,
    hiddenReason: row.hiddenReason ?? row.reason ?? null,
    plannedSets: Array.isArray(row.plannedSets) ? row.plannedSets : null,
    workingSetCount: row.workingSetCount ?? null,
    warmupSetCount: row.warmupSetCount ?? null,
    targetRepsCount: row.targetRepsCount ?? null,
    nextPrescription: Array.isArray(row.nextPrescription) ? row.nextPrescription : null,
    adjustmentSource: row.adjustmentSource ?? null,
    displayText: row.recommendation
      ? formatRecommendationAction(row.recommendation)
      : (row.displayText ?? null),
    recommendation: row.recommendation ? formatRecommendation(row.recommendation) : null
  };
}
