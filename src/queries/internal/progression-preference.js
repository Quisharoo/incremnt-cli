const GLOBAL_PREFERENCES = new Set(['off', 'conservative', 'assertive']);
const EXERCISE_OVERRIDES = new Set(['inherit', 'off', 'conservative', 'assertive']);

export function progressiveOverloadPreference(snapshot) {
  const value = snapshot?.progressiveOverloadPreference;
  return GLOBAL_PREFERENCES.has(value) ? value : 'conservative';
}

export function exerciseProgressionOverride(value) {
  return EXERCISE_OVERRIDES.has(value) ? value : 'inherit';
}

export function effectiveProgressiveOverloadPreference(snapshot, overrideValue) {
  const override = exerciseProgressionOverride(overrideValue);
  return override === 'inherit' ? progressiveOverloadPreference(snapshot) : override;
}
