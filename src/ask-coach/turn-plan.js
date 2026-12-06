import { z } from 'zod';

export const ASK_ARTIFACT_MAX_OBSERVATIONS = 12;
const artifactType = z.enum(['trendChart', 'comparisonTable']);
const TurnPlan = z.object({
  version: z.literal(1),
  requestedArtifacts: z.array(artifactType).max(2),
  requestedObservationCount: z.number().int().min(1).max(1000).nullable(),
  observation: z.enum(['session', 'set', 'reading']),
  exercises: z.array(z.object({ canonical: z.string().min(1).max(160), displayName: z.string().min(1).max(160) })).max(3),
  comparison: z.enum(['same_working_weight', 'history']),
  workingWeightKg: z.number().min(0).max(2000).nullable(),
  since: z.string().nullable(),
  until: z.string().optional(),
  requiredTools: z.array(z.string()).max(3),
  completionCriteria: z.array(z.string()).max(5)
});

const NUMBER_WORDS = Object.freeze({ one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20 });
const COUNT = '(\\d{1,4}|' + Object.keys(NUMBER_WORDS).join('|') + ')';

function requestedCount(text, allowImplicitSession = false) {
  const match = text.match(new RegExp(`\\b(?:last|latest|recent|previous)\\s+${COUNT}\\b[^.!?\\n]{0,70}?\\b(exposures?|sessions?|workouts?|sets?|readings?|weigh[- ]?ins?)\\b`, 'i'))
    ?? text.match(new RegExp(`\\b${COUNT}\\s+(exposures?|sessions?|workouts?|sets?|readings?|weigh[- ]?ins?)\\b`, 'i'));
  if (!match) {
    const implicit = allowImplicitSession ? text.match(new RegExp(`\\b(?:last|latest|recent|previous)\\s+${COUNT}\\b(?!\\s*(?:days?|weeks?|months?|years?|kg|lbs?)\\b)`, 'i')) : null;
    return { count: implicit ? NUMBER_WORDS[implicit[1].toLowerCase()] ?? Number(implicit[1]) : null, observation: 'session' };
  }
  return { count: NUMBER_WORDS[match[1].toLowerCase()] ?? Number(match[1]),
    observation: /^sets?$/i.test(match[2]) ? 'set' : /reading|weigh/i.test(match[2]) ? 'reading' : 'session' };
}

export function sanitizeAskTurnPlan(value) {
  const result = TurnPlan.safeParse(value);
  return result.success ? result.data : null;
}

// Compile comparisons and deliverables alongside the existing intent classifier. This
// does not add another model request or let a later route erase user constraints.
export function buildAskTurnPlan(question, { exercises = [], since = null, until = null, route, implicitProgressChart = false } = {}) {
  const text = String(question ?? '').replace(/\b\d+\s*(?:sets?\s+(?:of\s+)?|[x×]\s*)\d+(?:\s*(?:reps?\s*)?(?:at|@)\s*\d+(?:\.\d+)?\s*(?:kg|kgs|kilograms?|lb|lbs|pounds?))?/gi,
    (prescription, offset, original) => {
      const precedingAction = [...original.slice(0, offset).matchAll(/\b(set|change|update|adjust|make|drop|compare|chart|graph|plot|show|last|latest|recent|previous)\b/gi)].at(-1)?.[1];
      return /^(?:set|change|update|adjust|make|drop)$/i.test(precedingAction ?? '') ? '' : prescription;
    });
  const requestedArtifacts = [];
  if (/\b(chart|graph|plot|visuali[sz]e)\b/i.test(text)
    && !/\b(?:no|without|don['’]?t(?:\s+show|\s+make)?|do not(?:\s+show|\s+make)?)\s+(?:a\s+|any\s+)?(?:chart|graph|plot)\b/i.test(text)) requestedArtifacts.push('trendChart');
  // Coach may add a trend chart to a progress question about one named lift
  // without the athlete asking. Routing never sets this, so the question keeps
  // its ordinary reads; the chart is attached only when it builds cleanly. Edit
  // instructions such as "progress my squat by 2.5kg" are programme changes.
  if (implicitProgressChart && !requestedArtifacts.length && exercises.length === 1
    && /\b(?:progress(?:ed|ing|ion)?|trend(?:ing|s)?|over time|history|improv(?:e|ed|ing|ement)|getting (?:stronger|better|weaker)|stalled|plateau(?:ed|ing)?)\b/i.test(text)
    && !/\b(?:no|without|don['’]?t(?:\s+show|\s+make)?|do not(?:\s+show|\s+make)?)\s+(?:a\s+|any\s+)?(?:chart|graph|plot)\b/i.test(text)
    && !/\b(?:change|set|update|adjust|increase|decrease|reduce|swap|replace|remove|drop|deload|bump|lower|raise|make)\b/i.test(text)
    && !/\bby\s+\d/i.test(text)) requestedArtifacts.push('trendChart');
  if (/\b(table|tabulate)\b/i.test(text) && !/\b(?:no|without)\s+(?:a\s+)?table\b/i.test(text)) requestedArtifacts.push('comparisonTable');
  const sameWeight = /\b(?:same|fixed|equal|constant)[- ]+(?:(?:working|external)\s+)?(?:weight|load)\b/i.test(text)
    || /\bcomparable\s+(?:sessions?|exposures?|history)\b/i.test(text);
  const { count, observation } = requestedCount(text, exercises.length === 1 && (requestedArtifacts.length > 0 || sameWeight));
  const weight = text.match(/\b(?:at|using|with)\s+(\d+(?:\.\d+)?)\s*(kg|kgs|kilograms?|lb|lbs|pounds?)\b/i);
  // Match the app's stored kg conversion exactly (BodyWeightStore/weight units).
  // Rounding here would make an explicitly requested imperial load miss its sets.
  const workingWeightKg = weight ? Number(weight[1]) / (/^(lb|pound)/i.test(weight[2]) ? 2.20462 : 1) : null;
  // A bounded history question already requires these observations. Select its
  // default here so rendering and later fulfilment verify the same contract.
  if (!requestedArtifacts.length && exercises.length === 1 && count != null && observation === 'session'
    && !sameWeight && !weight && !/\b(?:compar\w*|table|tabulate)\b/i.test(text)
    && !/\b(?:no|without|don['’]?t(?: show)?|do not(?: show)?)\s+(?:(?:a|any)\s+)?(?:charts?|graphs?|plots?|visuals?)\b|\b(?:text|prose) only\b/i.test(text)) requestedArtifacts.push('trendChart');
  if (!requestedArtifacts.length && !(exercises.length && (count != null || sameWeight))) return null;
  // “An exercise I’ve trained recently” is an explicit request to resolve the
  // subject from Coach's read tools, not a request for an unrelated dashboard
  // metric. Retrieval happens before the final exercise-history plan is built.
  const inferredRecentExercise = exercises.length === 0
    && requestedArtifacts.length > 0
    && /\b(?:an?|some|any)\s+exercise\b[^.!?\n]{0,80}\b(?:trained|training|recent(?:ly)?)\b/i.test(text);
  const needsHistory = exercises.length > 0;
  return sanitizeAskTurnPlan({
    version: 1, requestedArtifacts, requestedObservationCount: count,
    observation: route === 'body_weight' ? 'reading' : observation,
    exercises: exercises.slice(0, 3), comparison: sameWeight || weight ? 'same_working_weight' : 'history',
    workingWeightKg, since, ...(until ? { until } : {}),
    requiredTools: needsHistory ? ['get_exercise_history'] : inferredRecentExercise ? ['get_recent_sessions'] : route === 'body_weight' ? ['get_body_weight_snapshot'] : [],
    completionCriteria: ['requested_artifacts_present', 'evidence_bound', 'comparison_preserved',
      ...(count != null ? ['observation_count'] : []), 'no_retrievable_data_question']
  });
}

export function isInferredRecentExerciseArtifactPlan(plan) {
  return Boolean(plan?.requestedArtifacts?.length
    && plan.exercises?.length === 0
    && plan.requiredTools?.includes('get_recent_sessions'));
}

// Once the deterministic read has selected a subject, replace the provisional
// recent-session lookup with the same explicit history contract used by named
// exercise requests. This keeps the resulting plan storage-compatible.
export function resolveInferredExerciseTurnPlan(rawPlan, exercise) {
  const plan = sanitizeAskTurnPlan(rawPlan);
  const canonical = typeof exercise?.canonical === 'string' ? exercise.canonical.trim() : '';
  const displayName = typeof exercise?.displayName === 'string' ? exercise.displayName.trim() : '';
  if (!isInferredRecentExerciseArtifactPlan(plan) || !canonical || !displayName) return plan;
  return sanitizeAskTurnPlan({
    ...plan,
    exercises: [{ canonical, displayName }],
    requiredTools: ['get_exercise_history'],
    completionCriteria: plan.completionCriteria
  });
}

export function historyParamsForTurnPlan(plan) {
  if (!plan?.requiredTools?.includes('get_exercise_history')) return {};
  const count = Math.min(plan.requestedObservationCount ?? 6, ASK_ARTIFACT_MAX_OBSERVATIONS);
  return {
    limit: count,
    ...(plan.since ? { since: plan.since } : {}),
    ...(plan.until ? { until: plan.until } : {}),
    ...(plan.comparison === 'same_working_weight' ? {
      comparisonMode: 'same_working_weight', comparisonCount: count,
      ...(plan.workingWeightKg != null ? { workingWeightKg: plan.workingWeightKg } : {})
    } : {})
  };
}

export function askTurnPlanContext(plan) {
  if (!plan) return '';
  if (plan.requestedArtifacts.length && !plan.requiredTools.length) {
    return 'Answer the underlying question using relevant evidence. A chart for this broad subject is unavailable: do not request body weight as a substitute for strength progress, or claim a chart will appear. For a strength chart, ask which exercise the athlete wants to compare. Keep the useful assessment and the chart limitation separate.';
  }
  if (isInferredRecentExerciseArtifactPlan(plan)) {
    return ['Turn fulfilment requirements (preserve every explicit constraint):', JSON.stringify(plan),
      'Coach is resolving the requested exercise from recent completed training. If more than one suitable exercise is available, ask the athlete to choose one; do not describe a chart as delivered before that selection.',
      'Do not replace this request with weekly volume, body weight, or another global metric.'].join('\n');
  }
  return ['Turn fulfilment requirements (preserve every explicit constraint):', JSON.stringify(plan),
    'Use the retrieved evidence to complete this request. Do not ask the athlete to send or paste training history that Coach can retrieve.',
    'The app will render the validated requested artifact above the prose. Explain it briefly; never say that you cannot draw, show, or render it, and do not replace it with a different comparison or claim a chart exists without the required evidence.',
    'For same working weight, use the supplied comparisonSet per session: best completed working-set reps at the selected weight. Load basis alone does not mean the same numeric weight.',
    'Name the exact searched-data limitation when fewer observations exist. Do not invent points, change the comparison basis, or treat a capped search as all-time history.'].join('\n');
}
