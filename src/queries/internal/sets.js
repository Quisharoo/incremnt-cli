// Set-level math primitives (volume, e1RM, top-set comparison) shared across the
// session, records, and context-builder domains. Pure functions, no snapshot or
// domain knowledge, so they live in internal/ with no back-imports from domains.

export function estimateE1RM(weight, reps) {
  const w = Number(weight ?? 0);
  const r = Number(reps ?? 0);
  return w > 0 && r > 0 ? w * (1 + r / 30) : 0;
}

export function setVolume(set) {
  const weight = Number(set?.weight) || 0;
  const reps = Number(set?.reps) || 0;
  return weight * reps;
}

function normalizedVolumeSemantics(semantics) {
  return {
    loadMultiplier: Math.max(1, Number(semantics?.loadMultiplier) || 1),
    repMultiplier: Math.max(1, Number(semantics?.repMultiplier) || 1)
  };
}

export function isCompletedWorkingSet(set) {
  return set?.isComplete && !set.isWarmup;
}

export function contributingLoadMultiplier(sets, semantics) {
  const { loadMultiplier } = normalizedVolumeSemantics(semantics);
  if (!Number.isFinite(loadMultiplier) || loadMultiplier <= 1) return null;
  const hasWeightedWork = sets.some(set =>
    isCompletedWorkingSet(set) && Number(set.weight) > 0 && Number(set.reps) > 0
  );
  return hasWeightedWork ? loadMultiplier : null;
}

export function trainingVolumeMetrics(sets = [], semantics = null) {
  const { loadMultiplier, repMultiplier } = normalizedVolumeSemantics(semantics);
  const workingSets = (sets ?? []).filter(isCompletedWorkingSet);
  const rawVolume = workingSets.reduce((total, set) => (
    total
      + (Number(set?.weight) || 0)
      * Math.max(0, Number(set?.reps) || 0)
      * loadMultiplier
      * repMultiplier
  ), 0);
  return {
    totalVolume: Math.round(rawVolume),
    totalReps: workingSets.reduce(
      (total, set) => total + Math.max(0, Number(set?.reps) || 0) * repMultiplier,
      0
    ),
    totalSets: workingSets.length
  };
}

export function completedWorkingSets(sets = [], semantics = null) {
  const { loadMultiplier, repMultiplier } = normalizedVolumeSemantics(semantics);
  return (sets ?? [])
    .filter(isCompletedWorkingSet)
    .map((set, index, workingSets) => {
      const weight = Number(set.weight) || 0;
      const reps = Number(set.reps) || 0;
      const previous = workingSets[index - 1] ?? null;
      const previousWeight = previous ? Number(previous.weight) || 0 : null;
      const previousReps = previous ? Number(previous.reps) || 0 : null;
      const weightDeltaFromPreviousSet = previousWeight == null ? null : weight - previousWeight;
      const repsDeltaFromPreviousSet = previousReps == null ? null : reps - previousReps;
      return {
        weight,
        reps,
        rir: set.rir != null && Number.isFinite(Number(set.rir)) ? Number(set.rir) : null,
        isWarmup: false,
        volume: weight * reps * loadMultiplier * repMultiplier,
        weightDeltaFromPreviousSet,
        repsDeltaFromPreviousSet
      };
    });
}

export function warmupSetCount(sets = []) {
  return (sets ?? []).filter((set) => set?.isComplete && set?.isWarmup).length;
}

export function topCompletedSet(sets = []) {
  const ranked = [...sets].sort((a, b) => (
    (Number(b.weight) || 0) - (Number(a.weight) || 0)
    || (Number(b.reps) || 0) - (Number(a.reps) || 0)
    || setVolume(b) - setVolume(a)
  ));
  const top = ranked[0] ?? null;
  if (!top) return null;
  return {
    weight: Number(top.weight) || 0,
    reps: Number(top.reps) || 0,
    volume: setVolume(top)
  };
}

export function numericDirection(delta) {
  if (delta == null) return 'unknown';
  if (delta > 0) return 'up';
  if (delta < 0) return 'down';
  return 'flat';
}

export function compareTopSets(current, previous) {
  if (!current || !previous) return null;
  const weightDelta = current.weight - previous.weight;
  const repsDelta = current.reps - previous.reps;
  const volumeDelta = current.volume - previous.volume;
  const currentE1RM = estimateE1RM(current.weight, current.reps);
  const previousE1RM = estimateE1RM(previous.weight, previous.reps);
  const e1rmDelta = currentE1RM > 0 && previousE1RM > 0
    ? Number((currentE1RM - previousE1RM).toFixed(1))
    : null;
  const e1rmDirection = numericDirection(e1rmDelta);
  const isLoadRepTradeoff = weightDelta > 0 && repsDelta < 0 && e1rmDelta != null && e1rmDelta >= -0.5;
  return {
    previousTopSet: previous,
    weightDelta,
    repsDelta,
    volumeDelta,
    currentE1RM: currentE1RM > 0 ? Number(currentE1RM.toFixed(1)) : null,
    previousE1RM: previousE1RM > 0 ? Number(previousE1RM.toFixed(1)) : null,
    e1rmDelta,
    loadDirection: numericDirection(weightDelta),
    repsDirection: numericDirection(repsDelta),
    volumeDirection: numericDirection(volumeDelta),
    e1rmDirection,
    interpretation: isLoadRepTradeoff
      ? 'load_rep_tradeoff'
      : e1rmDirection === 'down'
        ? 'estimated_strength_down'
        : e1rmDirection === 'up'
          ? 'estimated_strength_up'
          : e1rmDirection === 'flat'
            ? 'estimated_strength_flat'
            : 'unknown'
  };
}

export function round1(value) {
  return Math.round(value * 10) / 10;
}
