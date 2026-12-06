import { classifyAskIntent, healthEvidenceForQuestion, isGoalRecallQuestion } from './routing.js';
import {
  dateOnlyString,
  observationExerciseCandidates,
  relativeDateString,
  uniqueArray
} from '../queries.js';

const ASK_FACT_KIND_BY_ROUTE = Object.freeze({
  general: ['goal_signal', 'preference', 'constraint', 'injury', 'tone'],
  progress_review: ['goal_signal', 'preference', 'constraint', 'injury', 'tone'],
  exercise_progress: ['goal_signal', 'injury', 'constraint', 'preference', 'tone'],
  exercise_progress_summary: ['goal_signal', 'injury', 'constraint', 'preference', 'tone'],
  program_progress: ['goal_signal', 'preference', 'constraint', 'injury', 'tone'],
  program_schedule_action: ['goal_signal', 'preference', 'constraint', 'injury', 'tone'],
  training_profile: ['goal_signal', 'preference', 'constraint', 'injury', 'tone'],
  program_design: ['goal_signal', 'preference', 'constraint', 'injury', 'tone'],
  next_session: ['constraint', 'injury', 'preference', 'goal_signal', 'tone'],
  recent_session: ['injury', 'constraint', 'goal_signal', 'tone'],
  recovery: ['injury', 'constraint', 'tone'],
  body_weight: ['goal_signal', 'tone'],
  volume: ['goal_signal', 'constraint', 'tone'],
  records: ['goal_signal', 'tone'],
  score: ['goal_signal', 'constraint', 'tone'],
  coach_observation_review: ['goal_signal', 'preference', 'constraint', 'injury', 'tone']
});

const ASK_ROUTE_REQUIRED_TOOLS = Object.freeze({
  general: ['get_recent_sessions'],
  progress_review: ['get_athlete_snapshot', 'get_recent_sessions', 'get_weekly_volume', 'get_records', 'get_body_weight_snapshot', 'get_readiness_snapshot'],
  volume: ['get_weekly_volume'],
  next_session: ['get_next_session'],
  exercise_progress: ['get_exercise_history'],
  exercise_progress_summary: ['get_exercise_progress_summary'],
  program_progress: ['get_program_progress', 'get_exercise_progress_summary', 'get_cycle_progression_summary'],
  program_history: ['get_program_change_history'],
  program_schedule_action: ['get_program_progress', 'get_recent_sessions', 'get_readiness_snapshot'],
  training_profile: ['get_training_profile'],
  records: ['get_records'],
  recent_session: ['get_recent_sessions'],
  recovery: ['get_readiness_snapshot', 'get_recent_sessions'],
  body_weight: ['get_body_weight_snapshot'],
  score: ['get_increment_score'],
  program_design: ['get_recent_sessions'],
  coach_observation_review: ['get_current_coach_observations']
});

const ASK_OBSERVATION_FOLLOW_UP_INTENTS = new Set(['successor_plan', 'plan_adjustment']);

const ASK_DYNAMIC_EVIDENCE_MAX_TOOLS = 4;
const ASK_DYNAMIC_EVIDENCE_ROUTES = new Set(['general', 'recovery', 'training_profile']);

const BROAD_REVIEW_HEALTH_METRICS = ['sleep_duration', 'body_weight', 'dietary_protein', 'hrv', 'resting_heart_rate'];

function foundationQuestionShape(question, exercises, { followUp = false } = {}) {
  const marker = '\uE000';
  let text = String(question).trim().toLowerCase().replaceAll('’', "'").replace(/\s+/g, ' ');
  if (text.includes(marker)) return null;
  const names = uniqueArray(exercises.flatMap(exercise => [exercise.displayName, exercise.canonical])
    .filter(Boolean).map(name => String(name).toLowerCase().replaceAll('’', "'").replace(/\s+/g, ' ')))
    .sort((left, right) => right.length - left.length);
  if (names.length) {
    const escaped = names.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}])(?:${escaped.join('|')})(?![\\p{L}\\p{N}])`, 'gu'), marker);
  }
  const exercise = `(?:my )?${marker}`;
  if (followUp) return new RegExp(`^(?:and|what about|how about) ${exercise}[?.!]?$`).test(text);
  const join = '(?:[?.] |,? and )';
  const window = '(?<window> (?:over |in )?(?:the )?(?:last|past|previous) (?<count>[1-9][0-9]*|one|two|three|four|five|six|several) (?<unit>days?|weeks?|months?)| since (?<since>[0-9]{4}-[0-9]{2}-[0-9]{2})| from (?<from>[0-9]{4}-[0-9]{2}-[0-9]{2}) to (?<until>[0-9]{4}-[0-9]{2}-[0-9]{2}))?';
  const progress = `(?:how (?:is ${exercise} (?:progressing|improving|going)|has ${exercise} (?:progressed|improved))|(?:show|summarize) ${exercise} progress)`;
  const firstBestLatest = `(?:${join}(?:include|show) (?:my |the )?first,? best,? and latest sessions?)?`;
  const advice = `(?<advice>${join}what should i (?:do|lift) (?:next time|next exposure))?`;
  const patterns = [
    ['next_session_prescription', `what should i lift(?: (?:on|for) (?<lift>${exercise}))? next (?:workout|session)`],
    ['next_session', `(?:what(?: is|'s) (?:my next (?:workout|session)|planned for my next (?:workout|session)|up next)|what should i do (?:in|for) my next (?:workout|session))`],
    ['progress', `${progress}${window}${firstBestLatest}${advice}`],
    ['records', `(?:what(?: is|'s) ${exercise} (?:pb|pr|personal best|personal record)(?:${join}when did i set it)?|(?:show|summarize) ${exercise} (?:pbs|prs|personal bests|personal records|records))`],
    ['history', `(?:(?:show|summarize) ${exercise} (?:history|recorded rir)|what (?:is|was) my (?:recorded )?(?:rir|reps in reserve) (?:for|on) ${exercise}|how (?:has ${exercise} (?:rir|reps in reserve) changed|close to failure have ${exercise} sets been)(?:${join}can you tell from my recorded (?:rir|reps in reserve))?)${window}`]
  ];
  for (const [kind, pattern] of patterns) {
    const match = text.match(new RegExp(`^(?:please )?${pattern}[?.!]?$`));
    if (match) return { kind, ...match.groups };
  }
  return null;
}

export function foundationReadPlan(intent, { question = '', completionRequest, image = null,
  weeklyReview = null, programRequest = null, canPrepareWorkout = false, history = [], today = new Date() } = {}) {
  const agent = reason => ({ version: 1, mode: 'agent', reason, reads: [] });
  const completion = completionRequest;
  if (!completion || !completion.supported || completion.proposalKind || completion.allowedProposalKind
    || canPrepareWorkout || programRequest?.status === 'active'
    || !['answer', 'single_session'].includes(completion.scope)) return agent('action');
  if (image || weeklyReview || intent.turnPlan || completion.requestedArtifacts?.length
    || completion.answerPurpose || completion.evidencePurpose || intent.healthEvidence?.metrics?.length) return agent('unsupported_scope');
  if (intent.ambiguityFlags?.length || intent.entities?.sessionReference) return agent('unresolved_scope');
  if (intent.isFollowUp && intent.requestedAction === 'compare_previous_topic'
    && intent.previousRoute === 'exercise_progress_summary' && intent.route === 'exercise_progress_summary'
    && completion.scope === 'answer' && !intent.entities?.sessionLabel && intent.entities?.exercises?.length === 1
    && foundationQuestionShape(question, intent.entities.exercises, { followUp: true })) {
    const { since, until = dateOnlyString(today) } = intent.timeframe ?? {};
    if (since && since <= until) {
      const exercise = intent.entities.exercises[0];
      return { version: 1, mode: 'prefetch', reason: 'exercise_follow_up', reads: [
        { name: 'get_exercise_progress_summary', args: { exercises: [exercise.displayName ?? exercise.canonical], since, until } }
      ] };
    }
  }
  if (history.some(message => message.role === 'user') || intent.isFollowUp) return agent('unresolved_scope');
  if (intent.entities?.sessionLabel) {
    return (intent.effectiveRoute ?? intent.route) === 'next_session'
      ? { version: 1, mode: 'prefetch', reason: 'next_session', reads: [{ name: 'get_next_session', args: {} }] }
      : agent('unresolved_scope');
  }
  if (!['explain_exercise', 'explain_progress', 'recommend_action', 'recommend_next_session',
    'summarize_records', 'answer_training_question'].includes(intent.requestedAction)) return agent('unsupported_action');
  const route = intent.effectiveRoute ?? intent.route;
  const exercises = intent.entities?.exercises ?? [];
  if (!['exercise_progress', 'exercise_progress_summary', 'records', 'next_session'].includes(route)
    || exercises.length > 1 || (route !== 'next_session' && exercises.length !== 1)) return agent('unsupported_scope');
  const shape = foundationQuestionShape(question, exercises);
  if (!shape) return agent('unsupported_scope');
  if (shape.window ? !intent.timeframe?.since : intent.timeframe) return agent('unresolved_scope');
  const relativeDays = Number(shape.count) * ({ day: 1, week: 7, month: 30 }[shape.unit?.replace(/s$/, '')] ?? 0);
  if (relativeDays > 370) return agent('unresolved_scope');
  const explicitSince = shape.since ?? shape.from;
  if (explicitSince) {
    for (const date of [explicitSince, shape.until].filter(Boolean)) {
      const parsed = new Date(`${date}T00:00:00Z`);
      if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== date) return agent('unresolved_scope');
    }
    if (explicitSince !== intent.timeframe.since
      || (shape.until && (shape.until !== intent.timeframe.until || explicitSince > shape.until))) return agent('unresolved_scope');
  }
  if (shape.kind === 'next_session' || shape.kind === 'next_session_prescription') {
    const prescription = shape.kind === 'next_session_prescription';
    if (prescription && (exercises.length !== Number(Boolean(shape.lift)) || (shape.lift && !exercises[0].canonical))) {
      return agent('unresolved_scope');
    }
    return { version: 1, mode: 'prefetch', reason: 'next_session', reads: [{ name: 'get_next_session', args: {} }],
      ...(prescription ? { prescription: { exercise: exercises[0]?.canonical ?? null } } : {}) };
  }
  if (exercises.length !== 1) return agent('unresolved_scope');
  const names = exercises.map(exercise => exercise.displayName ?? exercise.canonical);
  const window = { ...(intent.timeframe?.since ? { since: intent.timeframe.since } : {}),
    ...(intent.timeframe ? { until: intent.timeframe.until ?? dateOnlyString(today) } : {}) };
  const reads = [];
  if (shape.kind === 'progress') reads.push({ name: 'get_exercise_progress_summary', args: { exercises: names, ...window } });
  if (shape.kind === 'records') reads.push({ name: 'get_records', args: { exercises: names } });
  if (shape.kind === 'history' || shape.advice) {
    reads.push({ name: 'get_exercise_history', args: { exercises: names, limit: intent.timeframe ? 20 : 6, ...window } });
  }
  return { version: 1, mode: 'prefetch', reason: 'exercise_evidence', reads };
}

// An ordinary answer carries the athlete's recent context (sleep, body weight,
// cardio and training rhythm), so Coach can connect it when it explains the
// answer. Drafting, programme planning and onboarding keep their own focus, and
// a saved weekly review stays inside its own window. Only a conversation's
// opening question reads it automatically: earlier user messages may limit
// what Coach should read, and later turns can request the tools themselves.
export function foundationAmbientContext(intent, { completionRequest = null, programRequest = null,
  invocationContext = null, weeklyReview = null, history = [], question = '' } = {}) {
  return !weeklyReview && !history.some(message => message.role === 'user') && !isGoalRecallQuestion(question) && invocationContext?.surface !== 'onboarding' && programRequest?.status !== 'active'
    && !completionRequest?.proposalKind
    && !['draft_plan', 'draft_changeset', 'schedule_program_action', 'explain_exercise'].includes(intent?.requestedAction);
}

export function foundationTrainingRhythmRead(ambient) {
  return ambient ? { limit: 12, recencyCutoffDays: 42, includeStale: true } : null;
}

export function foundationHealthRead(intent, { question = '', today = new Date(), weeklyReview = null, requiresTrainingEvidence = false, ambient = false } = {}) {
  if (isGoalRecallQuestion(question) && !intent.healthEvidence?.metrics?.length) return null;
  const savedWindow = weeklyReview?.report?.version === 1 ? weeklyReview.report.window : null;
  const route = intent.effectiveRoute ?? intent.route;
  const explicitMetrics = intent.healthEvidence?.metrics?.length ? intent.healthEvidence.metrics
    : savedWindow && route === 'body_weight' ? ['body_weight'] : [];
  const mutation = ['draft_plan', 'draft_changeset', 'schedule_program_action'].includes(intent.requestedAction);
  const broadReview = !mutation && (ambient || requiresTrainingEvidence
    || ['progress_review', 'program_progress', 'recovery'].includes(route));
  const metrics = explicitMetrics.length ? explicitMetrics : !savedWindow && broadReview ? BROAD_REVIEW_HEALTH_METRICS : [];
  if (!metrics.length) return null;
  const until = intent.timeframe?.until ?? savedWindow?.endDate ?? dateOnlyString(today);
  const since = intent.timeframe?.since ?? savedWindow?.startDate ?? relativeDateString(until, -29);
  if (savedWindow && (since < savedWindow.startDate || until > savedWindow.endDate)) return null;
  return { metrics: [...metrics], since, until };
}

export function foundationCardioRead(intent, { question = '', today = new Date(), weeklyReview = null, ambient = false } = {}) {
  if (!ambient && !/\b(?:cardio|runs?|running|cycling|cycled|bike rides?|walks?|walked|swimming|swam|zone\s*2|aerobic)\b/i.test(question)) return null;
  const savedWindow = weeklyReview?.report?.version === 1 ? weeklyReview.report.window : null;
  let until = intent.timeframe?.until ?? savedWindow?.endDate ?? dateOnlyString(today);
  let since = intent.timeframe?.since ?? savedWindow?.startDate ?? relativeDateString(until, -29);
  if (!savedWindow && /\b(?:last|previous) week\b/i.test(question)) {
    const anchor = dateOnlyString(today);
    const weekday = new Date(`${anchor}T12:00:00Z`).getUTCDay() || 7;
    until = relativeDateString(anchor, -weekday);
    since = relativeDateString(until, -6);
  }
  if (savedWindow && (since < savedWindow.startDate || until > savedWindow.endDate)) return null;
  return { since, until, limit: 20 };
}

const READINESS_OBSERVATION_KINDS = new Set([
  'recovery_load_spacing_pattern',
  'health_recovery_drift',
  'health_recovery_uptrend'
]);

const BODY_WEIGHT_OBSERVATION_KINDS = new Set([
  'growth_bodyweight_mismatch',
  'growth_bodyweight_aligned'
]);

export function coachFactKindsForAskRoute(route) {
  return ASK_FACT_KIND_BY_ROUTE[route] ?? ASK_FACT_KIND_BY_ROUTE.general;
}

export function coachFactKindsForAskQuestion(snapshot, question, options = {}) {
  const intent = classifyAskIntent(snapshot, question, options);
  const effectiveRoute = intent.effectiveRoute ?? intent.route ?? 'general';
  return coachFactKindsForAskRoute(effectiveRoute);
}

export function requiredToolsForAskRoute(route) {
  return ASK_ROUTE_REQUIRED_TOOLS[route] ?? ASK_ROUTE_REQUIRED_TOOLS.general;
}

function askObservationCheckPlan({ exclude = new Set(), route } = {}) {
  if (exclude.has('coach_observations')) return [];
  const checks = [
    {
      kind: 'current_observations',
      toolName: 'get_current_coach_observations',
      status: 'planned'
    }
  ];
  if (route === 'recent_session') {
    checks.push({
      kind: 'session_observation_reconciliation',
      toolName: 'compare_session_to_observations',
      status: 'conditional',
      requires: ['current_observations']
    });
  }
  return checks;
}

export function shouldUseReadinessForObservation(observation) {
  return READINESS_OBSERVATION_KINDS.has(String(observation?.kind ?? '').trim());
}

export function shouldUseBodyWeightForObservation(observation) {
  return BODY_WEIGHT_OBSERVATION_KINDS.has(String(observation?.kind ?? '').trim());
}

export function askObservationFollowUpRequiredTools(observation) {
  const tools = ['get_recent_sessions', 'compare_session_to_observations'];
  const exercises = observationExerciseCandidates(observation);
  if (exercises.length > 0) tools.push('get_exercise_history');
  if (shouldUseReadinessForObservation(observation)) tools.push('get_readiness_snapshot');
  if (shouldUseBodyWeightForObservation(observation)) tools.push('get_body_weight_snapshot');
  return uniqueArray(tools);
}

export function normalizeObservationFollowUpIntent(intent) {
  const normalized = String(intent ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  return ASK_OBSERVATION_FOLLOW_UP_INTENTS.has(normalized) ? normalized : null;
}

export function observationFollowUpChecks(requiredTools) {
  return requiredTools.map((toolName) => ({
    kind: 'observation_followup_verification',
    toolName,
    status: 'planned'
  }));
}

function askRouteMissingDataFlagsForTool(tool) {
  if (tool?.toolName === 'get_athlete_snapshot') return [];
  return tool?.missingDataFlags ?? [];
}

function evidenceGapsFromTools(tools = []) {
  return uniqueArray(tools.flatMap(askRouteMissingDataFlagsForTool));
}

export function immutableArray(values = []) {
  return Object.freeze([...values]);
}

export function immutableObservationChecks(checks = []) {
  return immutableArray(checks.map((check) => Object.freeze({ ...check })));
}

function executedObservationChecks(plan, tools = []) {
  const toolByName = new Map(tools.map((tool) => [tool.toolName, tool]));
  return (plan.observationChecks ?? []).map((check) => {
    const tool = toolByName.get(check.toolName);
    if (!tool) return check;
    const hasEvidence = ['get_current_coach_observations', 'compare_session_to_observations'].includes(check.toolName)
      ? (tool.rows?.length ?? 0) > 0
      : (tool.rows?.length ?? 0) > 0 || Object.keys(tool.facts ?? {}).length > 0;
    return {
      ...check,
      status: hasEvidence ? 'executed' : 'no_evidence'
    };
  });
}

export function finalizeEvidencePlan(plan, tools = []) {
  const required = new Set(plan.requiredTools ?? []);
  const requiredTools = tools.filter((tool) => required.has(tool.toolName));
  const dynamic = new Set((plan.dynamicTools ?? []).map((item) => item.toolName));
  const expansive = new Set((plan.expansiveTools ?? []).map((item) => item.toolName));
  return {
    ...plan,
    requiredTools: immutableArray(plan.requiredTools),
    optionalTools: immutableArray(plan.optionalTools),
    dynamicTools: immutableArray(plan.dynamicTools),
    expansiveTools: immutableArray(plan.expansiveTools ?? []),
    observationChecks: immutableObservationChecks(executedObservationChecks(plan, tools)),
    executedTools: immutableArray(uniqueArray(tools.map((tool) => tool.toolName))),
    executedDynamicTools: immutableArray(uniqueArray(tools
      .filter((tool) => dynamic.has(tool.toolName))
      .map((tool) => tool.toolName))),
    executedExpansiveTools: immutableArray(uniqueArray(tools
      .filter((tool) => expansive.has(tool.toolName))
      .map((tool) => tool.toolName))),
    evidenceGaps: immutableArray(evidenceGapsFromTools(requiredTools))
  };
}

function athleteSnapshotExclude(exclude = new Set()) {
  const mapped = new Set(exclude);
  if (exclude.has('bodyWeight')) mapped.add('bodyWeight');
  if (exclude.has('recovery_metrics')) mapped.add('recovery_metrics');
  return [...mapped];
}

function planDynamicAskEvidence({ effectiveRoute, question, exclude = new Set(), since = null, today = new Date() } = {}) {
  if (!ASK_DYNAMIC_EVIDENCE_ROUTES.has(effectiveRoute)) return [];
  const text = String(question ?? '').toLowerCase();
  const plans = [];
  const add = (toolName, section, params, reason) => {
    if (plans.length >= ASK_DYNAMIC_EVIDENCE_MAX_TOOLS) return;
    if (plans.some((item) => item.toolName === toolName)) return;
    plans.push(Object.freeze({ toolName, section, params, reason }));
  };

  add('get_athlete_snapshot', 'athlete_snapshot', {
    today,
    windowDays: since ? 60 : 35,
    exclude: athleteSnapshotExclude(exclude)
  }, 'broad_warm_start');

  if (/\b(focus|next|priority|prioritise|prioritize|story|honest|doing|bigger|coaching|read|balance|balanced|volume|muscle|coverage|training)\b/i.test(text)) {
    add('get_muscle_volume_trend', 'muscle_volume_trend', { today, weeks: 4 }, 'training_balance_or_focus_question');
  }

  if (/\b(tired|fatigue|recovery|recover|readiness|strain|hard|too much|sick|sleep|hrv|resting)\b/i.test(text)) {
    add('get_readiness_snapshot', 'readiness', {
      recentDays: 14,
      exclude: [...exclude],
      today
    }, 'recovery_or_load_question');
  }

  if (/\b(progress|stronger|strength|moving|stall|stalled|pr|prs|record|records|improve|improving)\b/i.test(text)) {
    add('get_records', 'records', {
      exercises: [],
      limit: 10,
      recentSince: since ?? relativeDateString(today, -35),
      today
    }, 'progress_or_records_question');
  }

  if (/\b(body ?weight|weight|lean|bulk|cut|scale)\b/i.test(text)) {
    add('get_body_weight_snapshot', 'body_weight', {
      recentDays: 30,
      exclude: [...exclude],
      today
    }, 'body_weight_question');
  }

  return plans;
}

export function planExpansiveAskEvidence({
  enabled = false,
  namedExercises = [],
  existingSections = [],
  omitSections = [],
  exclude = new Set(),
  today = new Date()
} = {}) {
  if (!enabled) return [];
  const sections = new Set(existingSections);
  const omitted = new Set(omitSections);
  const plans = [];
  const add = (toolName, section, params, reason) => {
    if (sections.has(section) || omitted.has(section)) return;
    if (plans.some((item) => item.toolName === toolName)) return;
    plans.push(Object.freeze({ toolName, section, params, reason }));
    sections.add(section);
  };

  add('get_weekly_volume', 'weekly_volume', { today }, 'expansive_profile');
  add('get_records', 'records', {
    exercises: namedExercises,
    limit: namedExercises.length > 0 ? Math.max(5, namedExercises.length) : 10,
    today
  }, 'expansive_profile');
  add('get_body_weight_snapshot', 'body_weight', {
    recentDays: 30,
    exclude: [...exclude],
    today
  }, 'expansive_profile');
  add('get_readiness_snapshot', 'readiness', {
    recentDays: 14,
    exclude: [...exclude],
    today
  }, 'expansive_profile');

  return plans;
}

export function withExpansiveAskEvidencePlan(plan, expansiveTools = []) {
  return {
    ...plan,
    expansiveTools: immutableArray(expansiveTools),
    optionalTools: immutableArray(uniqueArray([
      ...(plan.optionalTools ?? []),
      ...expansiveTools.map((item) => item.toolName)
    ]))
  };
}

export function planAskEvidence(snapshot, question, {
  exclude = new Set(),
  coachObservations = null,
  history = [],
  today = new Date()
} = {}) {
  const contextSnapshot = Array.isArray(coachObservations)
    ? { ...snapshot, coachObservations }
    : snapshot;
  const intent = classifyAskIntent(contextSnapshot, question, { history, today });
  const route = intent.route;
  const namedExerciseItems = intent.entities.exercises;
  const sessionLabel = intent.entities.sessionLabel ?? null;
  const sessionReference = intent.entities.sessionReference ?? (sessionLabel ? { label: sessionLabel, setHints: [] } : null);
  const healthEvidence = intent.healthEvidence ?? healthEvidenceForQuestion(question);
  const since = intent.timeframe?.since ?? (healthEvidence.cutting ? relativeDateString(today, -29) : null);
  const effectiveRoute = route === 'exercise_progress' && namedExerciseItems.length === 0 ? 'general' : route;
  const fallbackRoute = effectiveRoute === route ? null : effectiveRoute;
  const cardioRead = foundationCardioRead(intent, { question, today });
  const requiredTools = uniqueArray([
    ...requiredToolsForAskRoute(effectiveRoute),
    ...(intent.turnPlan?.requiredTools ?? []),
    ...(healthEvidence.metrics.length ? ['get_health_history'] : []),
    ...(cardioRead ? ['get_cardio_workout_history'] : [])
  ]);
  const observationChecks = askObservationCheckPlan({
    exclude,
    route: effectiveRoute
  });
  const requiredToolSet = new Set(requiredTools);
  const dynamicTools = planDynamicAskEvidence({
    effectiveRoute,
    question,
    exclude,
    since,
    today
  }).filter((tool) => !requiredToolSet.has(tool.toolName));
  if (cardioRead) dynamicTools.unshift(Object.freeze({ toolName: 'get_cardio_workout_history', section: 'cardio_workout_history', params: { ...cardioRead, exclude: [...exclude] }, reason: 'requested_cardio_history' }));
  if (healthEvidence.metrics.length) {
    dynamicTools.unshift(Object.freeze({
      toolName: 'get_health_history',
      section: 'health_history',
      params: { metrics: healthEvidence.metrics, since: since ?? relativeDateString(today, -29), until: dateOnlyString(today), exclude: [...exclude] },
      reason: healthEvidence.cutting ? 'cut_review' : 'requested_health_metrics'
    }));
  }
  const optionalTools = uniqueArray([
    ...dynamicTools.filter((item) => !requiredToolSet.has(item.toolName)).map((item) => item.toolName),
    ...observationChecks.map((check) => check.toolName)
  ]);

  return {
    route,
    effectiveRoute,
    fallbackRoute,
    namedExercises: namedExerciseItems.map((exercise) => exercise.canonical),
    namedExerciseLabels: namedExerciseItems.map((exercise) => exercise.displayName),
    sessionLabel,
    sessionReference,
    since,
    intent,
    ...(intent.turnPlan ? { turnPlan: intent.turnPlan } : {}),
    requiredTools: immutableArray(requiredTools),
    optionalTools: immutableArray(optionalTools),
    dynamicTools: immutableArray(dynamicTools),
    expansiveTools: immutableArray([]),
    observationChecks: immutableObservationChecks(observationChecks),
    evidenceGaps: immutableArray([]),
    plannedAt: dateOnlyString(today)
  };
}
