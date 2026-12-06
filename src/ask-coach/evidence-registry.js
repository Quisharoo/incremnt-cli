import { createHash } from 'node:crypto';
import { normalizeToolExercises } from '../queries/coach-read-tools.js';
import { historyParamsForTurnPlan } from './turn-plan.js';

export function evidenceLabel(section, toolName) {
  if (toolName === 'get_increment_score') return 'INCREMNT Score';
  const cleaned = String(section || toolName || 'evidence')
    .replace(/^observation_/, '').replace(/^get_/, '').replace(/_/g, ' ').trim();
  return cleaned ? cleaned.replace(/\b\w/g, char => char.toUpperCase()) : 'Evidence';
}

export const COACHING_EVIDENCE_REF_MAX_LENGTH = 160;

// Evidence identities are issued by the runtime, never inferred from a model's
// arbitrary prefix. Keep full facts in memory; persist only bounded provenance.
export function coachingEvidenceRegistry(metadata = {}, invocations = []) {
  const entries = [
    ...(metadata.contextBundle?.evidenceUsed ?? []),
    ...[...(metadata.acquiredToolInvocations ?? []), ...invocations].map(item => ({
      toolName: item.name, sourceIds: item.sourceIds, facts: item.visualFacts
    }))
  ];
  const aliases = {};
  for (const entry of entries) {
    if (!entry?.toolName) continue;
    aliases[entry.toolName] = entry.toolName;
    for (const id of entry.sourceIds ?? []) {
      const qualifiedRef = `${entry.toolName}:${id}`;
      const ref = qualifiedRef.length <= COACHING_EVIDENCE_REF_MAX_LENGTH
        ? qualifiedRef
        : `evidence:sha256:${createHash('sha256').update(qualifiedRef).digest('hex')}`;
      aliases[ref] = entry.toolName;
    }
    for (const row of entry.facts?.rows ?? []) {
      for (const date of [row.date, row.first?.date, row.best?.date, row.latest?.date]) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) aliases[`${entry.toolName}:${date}`] = entry.toolName;
      }
    }
  }
  return aliases;
}

// The rule name reaches Langfuse with the failure, so rejections can be ranked.
function readScopeRejection(rule, message) {
  return Object.assign(new Error(message), { coachRule: rule });
}

// An explicit visual request is an acquisition contract, not a suggestion to
// silently swap to a different cohort. Reject drift so the agent can correct it.
export function validateCoachReadScope(name, args, metadata = {}) {
  const savedWindow = metadata.weeklyReview?.report?.version === 1 ? metadata.weeklyReview.report.window : null;
  if (savedWindow && ['get_athlete_snapshot', 'get_readiness_snapshot', 'get_body_weight_snapshot'].includes(name)) {
    throw readScopeRejection('read_scope_saved_week_snapshot', 'Saved weekly reviews require dated health history for the saved interval, not a current snapshot.');
  }
  if (savedWindow && name === 'get_health_history'
    && ((!metadata.intent?.healthEvidence?.metrics?.length
        && (metadata.intent?.effectiveRoute ?? metadata.intent?.route) !== 'body_weight') || !args.since || !args.until
      || args.since < savedWindow.startDate || args.until > savedWindow.endDate)) {
    throw readScopeRejection('read_scope_saved_week_health', `Read health history only when requested, within the saved week ${savedWindow.startDate} through ${savedWindow.endDate}.`);
  }
  if (savedWindow && name === 'get_cardio_workout_history'
    && (!args.since || !args.until || args.since < savedWindow.startDate || args.until > savedWindow.endDate)) {
    throw readScopeRejection('read_scope_saved_week_cardio', `Read cardio history within the saved week ${savedWindow.startDate} through ${savedWindow.endDate}.`);
  }
  const since = metadata.intent?.timeframe?.since;
  if (since && ['get_health_history', 'get_body_weight_snapshot', 'get_exercise_history', 'get_exercise_progress_summary'].includes(name) && args.since !== since) {
    throw readScopeRejection('read_scope_since', `Preserve the comparison start date ${since}. Read ${name} with since ${since}.`);
  }
  const until = metadata.intent?.timeframe?.until;
  if (until && ['get_health_history', 'get_exercise_history', 'get_exercise_progress_summary'].includes(name) && args.until !== until) {
    throw readScopeRejection('read_scope_until', `Preserve the comparison inclusive end date ${until}. Read ${name} with until ${until}.`);
  }
  const plan = metadata.intent?.turnPlan;
  const requestedExercises = plan?.exercises ?? metadata.intent?.entities?.exercises;
  if (['get_exercise_history', 'get_exercise_progress_summary'].includes(name) && requestedExercises?.length === 1) {
    const exercises = normalizeToolExercises(args.exercises);
    if (exercises.length !== 1 || exercises[0].canonical !== requestedExercises[0].canonical) {
      throw readScopeRejection('read_scope_exercise', `Preserve the requested exercise name ${requestedExercises[0].displayName}.`);
    }
  }
  if (!plan || name !== 'get_exercise_history') return;
  const expected = historyParamsForTurnPlan(plan);
  if (plan.comparison === 'same_working_weight'
    && (args.comparisonMode !== expected.comparisonMode
      || (args.comparisonCount ?? 5) !== expected.comparisonCount
      || (plan.workingWeightKg != null && args.workingWeightKg !== expected.workingWeightKg))) {
    throw readScopeRejection('read_scope_same_weight', `Preserve the requested same-weight comparison. Call get_exercise_history with ${JSON.stringify({ exercises: plan.exercises.map(exercise => exercise.displayName), ...expected })}.`);
  }
  const wanted = plan.requestedObservationCount;
  if (plan.comparison === 'history' && args.comparisonMode === 'same_working_weight') {
    throw readScopeRejection('read_scope_history_mode', 'The athlete requested session history, not a fixed-weight cohort. Call get_exercise_history without comparisonMode.');
  }
  if (wanted && (args.limit ?? 6) !== wanted && plan.comparison === 'history') {
    throw readScopeRejection('read_scope_history_count', `The requested history contains ${wanted} sessions. Use limit ${wanted}.`);
  }
  if (plan.since && args.since !== plan.since) {
    throw readScopeRejection('read_scope_plan_since', `Preserve the requested inclusive start date ${plan.since}.`);
  }
}
