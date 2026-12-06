import { canonicalExerciseName } from '../queries/exercise-identity.js';
import { ASK_ARTIFACT_MAX_OBSERVATIONS, historyParamsForTurnPlan, isInferredRecentExerciseArtifactPlan, sanitizeAskTurnPlan } from './turn-plan.js';

const LIMITATION_ID = 'requested-artifact-limitation';
const PRIMARY_ID = 'requested-exercise-history';

function sameExercise(value, expected) {
  return typeof value === 'string' && canonicalExerciseName(value) === expected;
}

function historyEvidence(plan, evidenceUsed) {
  const exercise = plan.exercises[0]?.canonical;
  return evidenceUsed.filter((item) => item?.toolName === 'get_exercise_history'
    && (Array.isArray(item.scope?.exerciseNames) ? item.scope.exerciseNames : []).some((name) => sameExercise(name, exercise)))
    .findLast((item) => plan.comparison !== 'same_working_weight' || (
      item.facts?.comparison?.mode === 'same_working_weight'
      && item.facts.comparison.requestedCount === historyParamsForTurnPlan(plan).comparisonCount
      && (plan.workingWeightKg == null || item.facts.comparison.workingWeightKg === plan.workingWeightKg)
    ));
}

function limitation(body, status, reasonCodes, count = 0, items = [], fallbackAnswer = body) {
  return { status, reasonCodes, deliveredObservationCount: count,
    primaryResponseBlockId: LIMITATION_ID,
    blocks: [{ id: LIMITATION_ID, type: 'metricSummary', title: 'Comparison availability', body, tone: 'neutral', ...(items.length ? { items } : {}) }],
    fallbackAnswer };
}

// Numeric artifacts are built from executed evidence, never from model-authored
// chart points. The same selection is checked again against the transport blocks.
// A missing or zero load is a body-weight set; never render it as "0 kg" or "undefined kg".
export function setPerformanceLabel(weight, reps) {
  return `${typeof weight === 'number' && weight > 0 ? `${weight} kg` : 'Body weight'} × ${reps}`;
}

export function requestedArtifactResult(rawPlan, evidenceUsed = []) {
  const plan = sanitizeAskTurnPlan(rawPlan);
  if (!plan) return null;
  evidenceUsed = Array.isArray(evidenceUsed) ? evidenceUsed.filter((item) => item && typeof item === 'object') : [];
  const wanted = plan.requestedObservationCount;
  if (wanted > ASK_ARTIFACT_MAX_OBSERVATIONS) return limitation(
    `Coach can show up to ${ASK_ARTIFACT_MAX_OBSERVATIONS} observations in one comparison. Request a smaller comparison to keep every point visible.`,
    'limited', ['artifact_observation_limit']);
  if (plan.observation === 'set') return limitation(
    'This comparison supports one completed exercise exposure per session. A comparison of individual sets is not available in this view yet.',
    'limited', ['unsupported_observation_unit']);
  if (plan.observation === 'reading' && plan.requiredTools.includes('get_exercise_history')) return limitation(
    'Choose completed exercise sessions for this comparison; individual readings are not exercise exposures.', 'needsInput', ['unsupported_observation_unit']);
  if (isInferredRecentExerciseArtifactPlan(plan)) {
    const recent = evidenceUsed.find((item) => item.toolName === 'get_recent_sessions');
    const hasRecentExercises = Array.isArray(recent?.rows)
      && recent.rows.some((session) => Array.isArray(session?.exercises) && session.exercises.length > 0);
    const noRecentCompletedExercise = Array.isArray(recent?.rows)
      ? !hasRecentExercises
      : recent?.missingDataFlags?.includes('no_recent_strength_sessions');
    if (noRecentCompletedExercise) return limitation(
      'No recent completed exercise sessions are available to chart yet. Log a completed working set, then ask Coach to compare it.',
      'limited', ['no_recent_completed_exercise'], 0, [], 'No completed exercise has been logged recently.');
    // The orchestration layer replaces this provisional plan with an explicit
    // exercise plan after read-tool resolution. Until the athlete chooses
    // between equally suitable exercises, render only the native choice.
    return { status: 'needsInput', reasonCodes: ['ambiguous_exercise'], deliveredObservationCount: 0,
      primaryResponseBlockId: null, blocks: [], fallbackAnswer: 'Choose a recently trained exercise to continue this comparison.' };
  }
  if (!plan.requiredTools.includes('get_exercise_history')) {
    // Existing body-weight blocks remain available. Do not pass off an unrelated
    // chart as fulfilment of a request for an unsupported metric.
    if (plan.requiredTools.includes('get_body_weight_snapshot')) {
      const evidence = evidenceUsed.find((item) => item.toolName === 'get_body_weight_snapshot');
      if (!evidence) return limitation('Coach could not retrieve the weight readings needed for this chart.', 'failed', ['required_evidence_not_acquired']);
      const rows = (Array.isArray(evidence.facts?.rows) ? evidence.facts.rows : []).filter((row) => row?.date && Number.isFinite(row.weightKg))
        .slice(-(wanted ?? ASK_ARTIFACT_MAX_OBSERVATIONS));
      const items = rows.map((row) => ({ id: row.date, label: row.date, value: row.weightKg, unit: 'kg' }));
      return resultFromItems(plan, items, { title: 'Body weight', caption: 'Recorded weight readings', unit: 'kg', evidence });
    }
    return limitation('This comparison is not available as a chart yet. For strength progress, choose one lift to chart its recorded sessions.', 'limited', ['unsupported_artifact_scope']);
  }
  if (plan.exercises.length !== 1) return limitation(
    'Choose one exercise for this comparison so Coach can keep its working weights and equipment consistent.', 'needsInput', ['ambiguous_exercise']);
  const evidence = historyEvidence(plan, evidenceUsed);
  if (!evidence) return limitation('Coach could not retrieve the exercise history needed for this comparison.', 'failed', ['required_evidence_not_acquired']);
  const comparison = evidence.facts?.comparison;
  const rows = (Array.isArray(evidence.facts?.rows) ? evidence.facts.rows : Array.isArray(evidence.rows) ? evidence.rows : []).slice(0, historyParamsForTurnPlan(plan).limit);
  const sourceIds = new Set(Array.isArray(evidence.sourceIds) ? evidence.sourceIds : []);
  const identities = new Set();
  const sameWeight = plan.comparison === 'same_working_weight';
  const valid = rows.every((row) => {
    if (!row || typeof row !== 'object') return false;
    const set = sameWeight ? row.comparisonSet : row.topSet;
    const id = row.sessionId;
    const isValid = id && sourceIds.has(id) && !identities.has(id)
      && /^\d{4}-\d{2}-\d{2}$/.test(row.date ?? '')
      && sameExercise(row.canonical ?? row.exerciseName, plan.exercises[0].canonical)
      && Number.isFinite(set?.reps) && set.reps > 0 && Number.isFinite(set?.weight)
      && (!sameWeight || (row.loadBasisKey === comparison.loadBasisKey && set.weight === comparison.workingWeightKg));
    identities.add(id);
    return isValid;
  });
  if (!valid) return limitation('Coach could not verify a consistent, source-backed comparison for these sessions.', 'failed', ['invalid_comparison_evidence']);
  const name = plan.exercises[0].displayName;
  const basis = new Set(rows.map((row) => row.loadBasisKey));
  if (!sameWeight && basis.size > 1) return limitation(
    'These sessions use different equipment or load bases. Choose one working weight and equipment setup for a comparable chart.',
    'limited', ['mixed_load_bases']);
  // A reps chart is only a fair fixed-weight comparison. For an unconstrained
  // history chart with changing loads, label the recorded load metric explicitly.
  const weights = new Set(rows.map((row) => row.topSet?.weight));
  const useReps = sameWeight || weights.size <= 1;
  const weight = sameWeight ? comparison.workingWeightKg : rows[0]?.topSet?.weight;
  const title = useReps ? weight === 0 || (weight == null && !sameWeight) ? `${name} body-weight reps` : `${name} reps at ${weight ?? 'the selected'} kg`
    : `${name} working-set load`;
  const caption = sameWeight ? 'Best completed working-set reps at this weight · one exposure per session'
    : useReps ? 'Top working-set reps · one exposure per session' : 'Heaviest completed working-set load · one exposure per session';
  const items = rows.toReversed().map((row) => {
    const set = sameWeight ? row.comparisonSet : row.topSet;
    return { id: row.sessionId, label: row.date, value: useReps ? set.reps : set.weight,
      unit: useReps ? 'reps' : 'kg', detail: setPerformanceLabel(set.weight, set.reps) };
  });
  return resultFromItems(plan, items, { title, caption, unit: useReps ? 'reps' : 'kg', evidence });
}

function resultFromItems(plan, items, { title, caption, unit, evidence }) {
  const wanted = plan.requestedObservationCount;
  const count = items.length;
  const sparse = count < (wanted ?? 2);
  const timeframe = plan.since ? ` since ${plan.since}` : '';
  const shortfall = sparse ? `Found ${count}${wanted != null ? ` of ${wanted} requested` : ''} comparable ${plan.observation === 'reading' ? 'readings' : 'sessions'} in the available synced history${timeframe}.` : '';
  if (count < 2) return limitation(
    `${shortfall || `Found ${count} comparable sessions in the available synced history${timeframe}.`} ${count ? 'Another comparable observation is needed for a trend.' : 'There are no points to plot yet.'}`,
    'limited', ['insufficient_comparable_observations'], count, items);
  const types = plan.requestedArtifacts.length ? plan.requestedArtifacts : ['comparisonTable'];
  const blocks = types.map((type, index) => ({
    id: index === 0 ? PRIMARY_ID : `${PRIMARY_ID}-${type}`, type, title, unit, items,
    caption: `${caption}${evidence.sourceTimestamp ? ` · Updated ${String(evidence.sourceTimestamp).slice(0, 10)}` : ''}`,
    ...(shortfall ? { body: shortfall } : {})
  }));
  return { status: sparse ? 'limited' : 'fulfilled', reasonCodes: sparse ? ['insufficient_comparable_observations'] : [],
    deliveredObservationCount: count, primaryResponseBlockId: blocks[0].id, blocks,
    fallbackAnswer: shortfall || `${title}. The comparison shows ${count} ${plan.observation === 'reading' ? 'recorded readings' : 'completed sessions'} from the available synced history.` };
}

export function retrievableDataQuestion(answer) {
  const text = String(answer ?? '');
  return /\b(?:send|paste|provide|share|give)\b[^.!?\n]{0,100}\b(?:sessions?|workouts?|exercise history|training history|set logs?|sets and reps)\b/i.test(text)
    && /\b(?:can|could|would|please|you|me|need)\b/i.test(text);
}

export function deliveredArtifactDenial(answer) {
  const text = String(answer ?? '');
  return /\b(?:i|coach|this (?:chat|response|view))\s+(?:can(?:not|'t)|could(?: not|n't)|am unable to|is unable to)\s+(?:actually\s+)?(?:draw|show|display|render|create|make|provide)\b[^.!?\n]{0,80}\b(?:chart|graph|plot|table)\b/i.test(text);
}

export function verifyAskFulfilment({ plan, evidenceUsed = [], responseBlocks = [], answer = '' } = {}) {
  plan = sanitizeAskTurnPlan(plan);
  const expected = requestedArtifactResult(plan, evidenceUsed);
  if (!expected) return null;
  responseBlocks = Array.isArray(responseBlocks) ? responseBlocks.filter((item) => item && typeof item === 'object') : [];
  const failureKeys = [];
  for (const block of expected.blocks) {
    const delivered = responseBlocks.find((item) => item.id === block.id && item.type === block.type);
    if (!delivered) failureKeys.push('requested_artifact_missing');
    else if (['title', 'caption', 'body', 'unit'].some((field) => delivered[field] !== block[field])) failureKeys.push('artifact_evidence_mismatch');
    else if (JSON.stringify(delivered.items ?? []) !== JSON.stringify(block.items ?? [])) {
      // Compare semantic fields below; sanitizers may reorder object properties.
      const fields = (items) => Array.isArray(items) ? items.map((item) => {
        const { id, label, value, unit, detail } = item ?? {};
        return { id, label, value, unit, detail };
      }) : null;
      if (JSON.stringify(fields(delivered.items ?? [])) !== JSON.stringify(fields(block.items ?? []))) failureKeys.push('artifact_evidence_mismatch');
    }
  }
  if (retrievableDataQuestion(answer) && expected.status === 'fulfilled') failureKeys.push('asks_for_retrievable_data');
  if (deliveredArtifactDenial(answer) && expected.status === 'fulfilled') failureKeys.push('denies_delivered_artifact');
  return { version: 1, status: failureKeys.length ? 'failed' : expected.status,
    requestedArtifacts: plan.requestedArtifacts,
    ...(plan.requestedObservationCount != null ? { requestedObservationCount: plan.requestedObservationCount } : {}),
    deliveredObservationCount: expected.deliveredObservationCount,
    reasonCodes: [...new Set([...expected.reasonCodes, ...failureKeys])] };
}

export function sanitizeAskFulfilment(value) {
  if (value?.version !== 1 || !['fulfilled', 'limited', 'needsInput', 'failed'].includes(value.status)) return null;
  return { version: 1, status: value.status,
    requestedArtifacts: (Array.isArray(value.requestedArtifacts) ? value.requestedArtifacts : []).filter((type) => ['trendChart', 'comparisonTable'].includes(type)).slice(0, 2),
    ...(Number.isInteger(value.requestedObservationCount) && value.requestedObservationCount > 0 ? { requestedObservationCount: Math.min(value.requestedObservationCount, 1000) } : {}),
    ...(Number.isInteger(value.deliveredObservationCount) && value.deliveredObservationCount >= 0 ? { deliveredObservationCount: Math.min(value.deliveredObservationCount, ASK_ARTIFACT_MAX_OBSERVATIONS) } : {}),
    reasonCodes: (Array.isArray(value.reasonCodes) ? value.reasonCodes : []).filter((code) => typeof code === 'string' && /^[a-z_]{1,80}$/.test(code)).slice(0, 8) };
}
