// Coach-observations domain: read + freshness/retirement logic for the coach
// observations surfaced to the athlete, plus the session↔observation reconciliation
// tool. Imports only downward from internal/ (no core.js dependency).
import { canonicalExerciseName } from './internal/exercise-identity.js';
import { completionDateForSession, dateOnlyString, isoDateOnlyOrNull, latestSourceTimestamp, latestSourceTimestampFromDates, startOfCurrentIsoWeek } from './internal/dates.js';
import { completedWorkingSets } from './internal/sets.js';
import { coachToolResult, uniqueArray } from './internal/tool-result.js';
import { previousComparableExerciseSession, sortedSessionsNewestFirst } from './internal/session-processing.js';

function observationField(observation, camelKey, snakeKey = null) {
  return observation?.[camelKey] ?? (snakeKey ? observation?.[snakeKey] : undefined);
}

function normalizeCurrentCoachObservation(observation) {
  if (!observation || typeof observation !== 'object') return null;
  const id = String(observation.id ?? '').trim();
  const rawTitle = String(observation.title ?? '').trim();
  const title = rawTitle || String(observation.kind ?? 'Observation').trim() || 'Observation';
  const summary = String(observation.summary ?? '').trim();
  const interpretationText = observationField(observation, 'interpretationText', 'interpretation_text') ?? null;
  const actionText = observationField(observation, 'actionText', 'action_text') ?? null;
  if (!id || (!summary && !rawTitle && !interpretationText && !actionText)) return null;
  return {
    id,
    kind: String(observation.kind ?? 'observation').trim() || 'observation',
    title,
    summary,
    interpretationText,
    interpretationKind: observationField(observation, 'interpretationKind', 'interpretation_kind') ?? null,
    actionText,
    recommendationKind: observationField(observation, 'recommendationKind', 'recommendation_kind') ?? null,
    evidence: observation.evidence && typeof observation.evidence === 'object' ? observation.evidence : {},
    sourceComponent: observationField(observation, 'sourceComponent', 'source_component') ?? null,
    sourceExercise: observationField(observation, 'sourceExercise', 'source_exercise') ?? null,
    windowStart: observationField(observation, 'windowStart', 'window_start') ?? null,
    windowEnd: observationField(observation, 'windowEnd', 'window_end') ?? null,
    confidence: Number(observation.confidence ?? 0),
    status: String(observation.status ?? 'generated'),
    generatedAt: observationField(observation, 'generatedAt', 'generated_at') ?? null,
    seenAt: observationField(observation, 'seenAt', 'seen_at') ?? null,
    outcomeObservedAt: observationField(observation, 'outcomeObservedAt', 'outcome_observed_at') ?? null,
    outcomeStatus: observationField(observation, 'outcomeStatus', 'outcome_status') ?? null,
    outcomeNotes: observationField(observation, 'outcomeNotes', 'outcome_notes') ?? null,
    linkedFollowupObservationId: observationField(observation, 'linkedFollowupObservationId', 'linked_followup_observation_id') ?? null,
    userFeedbackStatus: observationField(observation, 'userFeedbackStatus', 'user_feedback_status') ?? null,
    userFeedbackAt: observationField(observation, 'userFeedbackAt', 'user_feedback_at') ?? null
  };
}

export function isRetiredCurrentCoachObservation(observation) {
  if (!observation || typeof observation !== 'object') return false;
  const kind = String(observation.kind ?? '').trim();
  const sourceComponent = String(observationField(observation, 'sourceComponent', 'source_component') ?? '').trim();
  return kind === 'score_component_recurring_low' && sourceComponent === 'recovery';
}

function hasCoachObservationOutcome(observation) {
  return Boolean(
    observationField(observation, 'outcomeStatus', 'outcome_status') ||
    observationField(observation, 'userFeedbackStatus', 'user_feedback_status')
  );
}

function coachObservationWeekEvidence(observation) {
  const evidence = observation?.evidence && typeof observation.evidence === 'object'
    ? observation.evidence
    : {};
  const currentWeek = evidence.currentWeek && typeof evidence.currentWeek === 'object'
    ? evidence.currentWeek
    : {};
  const week = evidence.week && typeof evidence.week === 'object'
    ? evidence.week
    : {};
  return {
    start: currentWeek.start ?? week.start ?? evidence.weekStart ?? evidence.week_start ?? null,
    end: currentWeek.end ?? week.end ?? evidence.weekEnd ?? evidence.week_end ?? null,
    observedThrough: currentWeek.observedThrough ?? evidence.observedThrough ?? evidence.observed_through ?? null,
    isPartial: currentWeek.isPartial === true || evidence.isPartial === true || evidence.is_partial === true
  };
}

function isPartialWeekCurrentStateObservation(observation) {
  if (!observation || typeof observation !== 'object') return false;
  const evidenceWeek = coachObservationWeekEvidence(observation);
  if (evidenceWeek.isPartial) return true;
  return /\bso far this week\b/i.test(`${observation.title ?? ''} ${observation.summary ?? ''}`);
}

export function isFreshCurrentCoachObservation(observation, { today = new Date() } = {}) {
  if (!isPartialWeekCurrentStateObservation(observation)) return true;
  const evidenceWeek = coachObservationWeekEvidence(observation);
  const evidenceWeekStart = isoDateOnlyOrNull(evidenceWeek.start);
  const evidenceWeekEnd = isoDateOnlyOrNull(evidenceWeek.end);
  const evidenceObservedThrough = isoDateOnlyOrNull(evidenceWeek.observedThrough);
  const fallbackWindowEnd = isoDateOnlyOrNull(observation?.windowEnd ?? observation?.window_end);
  const todayIso = dateOnlyString(today);
  const currentWeekStart = startOfCurrentIsoWeek(today);
  const evidenceWindowEnd = evidenceWeekEnd ?? fallbackWindowEnd;
  if (evidenceWeekStart && evidenceWeekStart !== currentWeekStart) return false;
  if (evidenceWindowEnd && todayIso > evidenceWindowEnd) return false;
  if (!evidenceWeekStart && fallbackWindowEnd && fallbackWindowEnd < currentWeekStart) return false;
  if (evidenceObservedThrough && evidenceObservedThrough < currentWeekStart) return false;
  return true;
}

export function shouldKeepCurrentCoachObservation(observation, { includeOutcomeHistory = false, today = new Date() } = {}) {
  if (!isFreshCurrentCoachObservation(observation, { today }) && !(includeOutcomeHistory && hasCoachObservationOutcome(observation))) {
    return false;
  }
  return (
    !isRetiredCurrentCoachObservation(observation) ||
    (includeOutcomeHistory && hasCoachObservationOutcome(observation))
  );
}

export function getCurrentCoachObservations(snapshot, {
  limit = 5,
  includeDismissed = false,
  includeOutcomeHistory = false,
  today = new Date()
} = {}) {
  const rows = (Array.isArray(snapshot?.coachObservations) ? snapshot.coachObservations : [])
    .map(normalizeCurrentCoachObservation)
    .filter(Boolean)
    .filter((observation) => (
      includeDismissed ||
      ['generated', 'seen'].includes(observation.status) ||
      (
        includeOutcomeHistory &&
        (observation.outcomeStatus || observation.userFeedbackStatus)
      )
    ))
    .filter((observation) => (
      includeDismissed ||
      shouldKeepCurrentCoachObservation(observation, { includeOutcomeHistory, today })
    ))
    .slice(0, limit);

  return coachToolResult('get_current_coach_observations', { limit, includeDismissed, includeOutcomeHistory, today: dateOnlyString(today) }, {
    rows,
    facts: {
      observationCount: rows.length,
      positiveObservationCount: rows.filter((observation) => isPositiveObservationKindForAsk(observation.kind)).length
    },
    sourceIds: rows.map((row) => row.id),
    sourceTimestamp: latestSourceTimestamp(rows.map((row) => row.generatedAt ?? row.windowEnd)),
    missingDataFlags: rows.length === 0 ? ['no_current_coach_observations'] : []
  });
}

function isPositiveObservationKindForAsk(kind) {
  return [
    'exercise_recent_record',
    'exercise_standout_progress',
    'exercise_plateau_break',
    'consistency_streak',
    'coverage_gap_closed',
    'health_recovery_uptrend',
    'growth_bodyweight_aligned'
  ].includes(kind);
}

function isSessionExerciseProgressionObservation(kind) {
  return [
    'exercise_progression_split',
    'exercise_longitudinal_progression',
    'exercise_standout_progress',
    'exercise_plateau_break'
  ].includes(kind);
}

export function observationExerciseCandidates(observation) {
  const evidence = observation?.evidence && typeof observation.evidence === 'object'
    ? observation.evidence
    : {};
  const candidates = [
    observation?.sourceExercise,
    evidence.exercise,
    evidence.sourceExercise,
    ...(Array.isArray(evidence.stalledExercises) ? evidence.stalledExercises.map((item) => item?.exercise) : [])
  ];
  return uniqueArray(candidates)
    .filter((name) => typeof name === 'string' && name.trim().length > 0)
    .slice(0, 4)
    .map((name) => ({ canonical: canonicalExerciseName(name), displayName: name }));
}

function sameLoadRepDeltaEvidence(sortedSessions, session, observation) {
  const candidates = observationExerciseCandidates(observation);
  if (candidates.length === 0) return null;
  for (const candidate of candidates) {
    const exercise = (session?.exercises ?? []).find((item) => canonicalExerciseName(item.name) === candidate.canonical);
    if (!exercise) continue;
    const sets = completedWorkingSets(exercise.sets ?? [], exercise.volumeSemantics);
    const previous = previousComparableExerciseSession(sortedSessions, session, exercise);
    const previousSets = previous?.sets ?? [];
    const comparableCount = Math.min(sets.length, previousSets.length);
    if (comparableCount === 0) continue;
    const sameLoad = sets.slice(0, comparableCount).every((set, index) => set.weight === previousSets[index].weight);
    if (!sameLoad) continue;
    const repDeltas = sets.slice(0, comparableCount).map((set, index) => set.reps - previousSets[index].reps);
    return {
      exerciseName: exercise.name,
      canonical: candidate.canonical,
      repDeltas,
      previousSessionId: previous.sessionId,
      previousDate: previous.date,
      previousLabel: previous.label
    };
  }
  return null;
}

function formatComparisonRepDeltas(repDeltas = []) {
  return repDeltas.map((delta) => `${delta > 0 ? '+' : ''}${delta}`).join(', ');
}

function sameLoadRepDeltaDirection(repDeltas = []) {
  if (repDeltas.length === 0) return 'not_comparable';
  if (repDeltas.every((delta) => delta > 0)) return 'all_rep_counts_higher';
  if (repDeltas.every((delta) => delta <= 0)) return 'no_rep_count_higher';
  return 'mixed_rep_delta';
}

export function compareSessionToObservations(snapshot, {
  sessionId = null,
  observationLimit = 5,
  includeOutcomeHistory = false,
  today = new Date()
} = {}) {
  const sortedSessions = sortedSessionsNewestFirst(snapshot);
  const session = sessionId
    ? sortedSessions.find((candidate) => candidate.id === sessionId)
    : sortedSessions[0] ?? null;
  const observationTool = getCurrentCoachObservations(snapshot, { limit: observationLimit, includeOutcomeHistory, today });
  const rows = [];
  if (session) {
    for (const observation of observationTool.rows) {
      const canCompareProgression = isSessionExerciseProgressionObservation(observation.kind);
      const evidence = canCompareProgression
        ? sameLoadRepDeltaEvidence(sortedSessions, session, observation)
        : null;
      if (evidence) {
        rows.push({
          observationId: observation.id,
          sessionId: session.id ?? null,
          evidenceType: 'same_load_rep_delta',
          direction: sameLoadRepDeltaDirection(evidence.repDeltas),
          evidenceSummary: `Today's ${evidence.exerciseName} logged ${formatComparisonRepDeltas(evidence.repDeltas)} reps at the same load vs previous ${evidence.previousLabel} on ${evidence.previousDate}.`,
          evidence
        });
      } else {
        rows.push({
          observationId: observation.id,
          sessionId: session.id ?? null,
          evidenceType: canCompareProgression
            ? 'no_direct_same_load_rep_delta'
            : 'not_applicable_to_session_rep_delta',
          direction: 'not_comparable',
          evidenceSummary: canCompareProgression
            ? 'The latest session does not contain directly comparable same-load logged sets for this observation.'
            : 'This observation is not an exercise progression observation, so same-load rep deltas are not attached as reconciliation evidence.',
          evidence: {}
        });
      }
    }
  }

  const sourceIds = uniqueArray([
    session?.id,
    ...rows.map((row) => row.observationId),
    ...rows.map((row) => row.evidence?.previousSessionId)
  ]);
  return coachToolResult('compare_session_to_observations', { sessionId, observationLimit, includeOutcomeHistory, today: dateOnlyString(today) }, {
    rows,
    facts: {
      sessionId: session?.id ?? null,
      comparisonCount: rows.length
    },
    sourceIds,
    sourceTimestamp: latestSourceTimestampFromDates([
      session ? completionDateForSession(session) : null,
      ...observationTool.rows.map((row) => row.generatedAt ?? row.windowEnd)
    ]),
    missingDataFlags: [
      ...(session ? [] : ['no_session_to_compare']),
      ...(observationTool.rows.length > 0 ? [] : ['no_current_coach_observations'])
    ]
  });
}
