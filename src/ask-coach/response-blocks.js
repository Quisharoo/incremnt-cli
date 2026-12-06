const RESPONSE_BLOCK_SCHEMA_VERSION = 1;
const MAX_BLOCKS = 8;
const MAX_ITEMS = 12;
import { requestedArtifactResult } from './artifact-fulfilment.js';
import { isoDateOffset } from '../queries/internal/dates.js';

export function boundedWorkingWeightComparison(value) {
  if (value?.mode !== 'same_working_weight') return null;
  return {
    mode: value.mode,
    requestedCount: finiteNumber(value.requestedCount),
    comparableCount: finiteNumber(value.comparableCount),
    workingWeightKg: finiteNumber(value.workingWeightKg),
    loadBasisKey: string(value.loadBasisKey, 160),
    metric: 'best_working_set_reps',
    searchedSessionCount: finiteNumber(value.searchedSessionCount),
    exhausted: value.exhausted === true,
    reasonCodes: (Array.isArray(value.reasonCodes) ? value.reasonCodes : []).filter((code) => typeof code === 'string' && /^[a-z_]{1,80}$/.test(code)).slice(0, 8)
  };
}

export const ASK_RESPONSE_BLOCK_TYPES = new Set([
  'verdict', 'choice', 'numberInput', 'exercisePicker', 'dateOrSessionPicker',
  'metricSummary', 'trendChart', 'comparisonTable', 'recommendation',
  'reviewableAction', 'outcomeCheck', 'statStrip', 'sessionCard'
]);

function string(value, maxLength = 500) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLength) : null;
}

function finiteNumber(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function boundedTopSet(value) {
  const reps = finiteNumber(value?.reps);
  const weight = finiteNumber(value?.weight);
  if (reps == null || reps <= 0) return null;
  return { ...(weight != null ? { weight } : {}), reps };
}

export function boundedSessionPrescription(value) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_ITEMS) return null;
  const sets = value.map(set => {
    const weight = finiteNumber(set?.weight), reps = finiteNumber(set?.reps);
    const duration = finiteNumber(set?.targetDurationSeconds);
    if (set?.targetDurationSeconds != null && !(Number.isInteger(duration) && duration > 0)) return null;
    if (weight == null || weight < 0 || !Number.isInteger(reps) || reps < 0
      || (reps === 0 && !(Number.isInteger(duration) && duration > 0))) return null;
    return { weight, reps, isWarmup: set.isWarmup === true,
      ...(duration != null && Number.isInteger(duration) && duration > 0 ? { targetDurationSeconds: duration } : {}) };
  });
  return sets.every(Boolean) ? sets : null;
}

function boundedRecordedSessionSets(value) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_ITEMS) return null;
  const sets = value.map(set => {
    const duration = finiteNumber(set?.durationSeconds), target = finiteNumber(set?.targetDurationSeconds);
    if (set?.durationSeconds != null && !(Number.isInteger(duration) && duration > 0)) return null;
    if (set?.targetDurationSeconds != null && !(Number.isInteger(target) && target > 0)) return null;
    const weight = finiteNumber(set?.weight), reps = finiteNumber(set?.reps);
    if (set?.weight != null && !(weight != null && weight >= 0)) return null;
    // A recorded body-weight set may carry no load; keep it rather than dropping the exercise.
    if (duration == null && target == null) {
      return Number.isInteger(reps) && reps > 0
        ? { ...(weight != null ? { weight } : {}), reps, isWarmup: set.isWarmup === true } : null;
    }
    if (set?.reps != null && !(Number.isInteger(reps) && reps >= 0)) return null;
    return { ...(weight != null ? { weight } : {}), ...(reps != null ? { reps } : {}), isWarmup: set.isWarmup === true,
      ...(duration != null ? { durationSeconds: duration } : {}), ...(target != null ? { targetDurationSeconds: target } : {}) };
  });
  return sets.every(Boolean) ? sets : null;
}

export function sanitizeAskSessionReference(value) {
  const programId = string(value?.programId, 160), dayTitle = string(value?.dayTitle, 160);
  if (!programId || !dayTitle || !Number.isInteger(value?.dayIndex) || value.dayIndex < 0
    || !Array.isArray(value.exercises) || !value.exercises.length || value.exercises.length > MAX_ITEMS) return null;
  const exercises = value.exercises.map(exercise => {
    const name = string(exercise?.name, 120), sets = boundedSessionPrescription(exercise?.sets);
    return name && sets ? { name, sets } : null;
  });
  if (!exercises.every(Boolean)) return null;
  return { programId, dayIndex: value.dayIndex, dayTitle,
    ...(string(value.dayId, 160) ? { dayId: string(value.dayId, 160) } : {}), exercises };
}

// Persist only the exercise identity needed to bind a visual to its read.
export function boundedResponseBlockEvidenceScope(toolName, params) {
  if (!['get_exercise_history', 'get_exercise_progress_summary'].includes(toolName)) return null;
  const exerciseNames = (Array.isArray(params?.exercises) ? params.exercises : [params?.exercise])
    .map((exercise) => string(
      typeof exercise === 'object'
        ? exercise?.displayName ?? exercise?.name ?? exercise?.canonical
        : exercise,
      120
    ))
    .filter(Boolean)
    .slice(0, 3);
  return exerciseNames.length > 0 ? { exerciseNames } : null;
}

function boundedExerciseHistoryRows(tool) {
  return (Array.isArray(tool?.rows) ? tool.rows : []).slice(0, MAX_ITEMS).map((row) => {
    const date = string(row?.date, 10);
    const exerciseName = string(row?.exerciseName, 120);
    const topSet = boundedTopSet(row?.topSet);
    const loadBasisKey = string(row?.loadBasisKey, 160);
    const sessionId = string(row?.sessionId, 160);
    const canonical = string(row?.canonical, 160);
    const comparisonSet = boundedTopSet(row?.comparisonSet);
    const sets = (Array.isArray(row?.sets) ? row.sets : []).slice(0, MAX_ITEMS).map(boundedTopSet).filter(Boolean);
    return date && exerciseName && topSet
      ? { date, exerciseName, ...(loadBasisKey ? { loadBasisKey } : {}), topSet,
          ...(sessionId ? { sessionId } : {}), ...(canonical ? { canonical } : {}),
          ...(comparisonSet ? { comparisonSet } : {}), ...(sets.length ? { sets } : {}) }
      : null;
  }).filter(Boolean);
}

export function boundedResponseBlockEvidenceFacts(tool) {
  if (!tool || typeof tool !== 'object') return null;
  if (tool.toolName === 'get_session') {
    const session = tool.facts?.session;
    const sessionId = string(session?.sessionId, 160), sessionDate = string(session?.sessionDate, 10);
    if (!sessionId || !/^\d{4}-\d{2}-\d{2}$/.test(sessionDate ?? '')) return null;
    const exercises = (Array.isArray(session.exercises) ? session.exercises : []).slice(0, MAX_ITEMS).flatMap(exercise => {
      const name = string(exercise?.name, 120);
      const sets = boundedRecordedSessionSets(exercise?.sets);
      return name && sets ? [{ name, sets }] : [];
    });
    return { session: { sessionId, sessionDate,
      ...(string(session.dayName, 160) ? { dayName: string(session.dayName, 160) } : {}), exercises } };
  }
  if (tool.toolName === 'get_recent_sessions') {
    const rows = (tool.rows ?? []).filter(row => row.sessionId && /^\d{4}-\d{2}-\d{2}$/.test(row.date ?? ''))
      .slice(0, MAX_ITEMS).map(row => ({ sessionId: row.sessionId, date: row.date }));
    const historySince = tool.params?.includeStale === true ? null
      : tool.params?.includeStale === false && /^\d{4}-\d{2}-\d{2}$/.test(tool.params.today ?? '')
        && Number.isInteger(tool.params.recencyCutoffDays)
        ? isoDateOffset(tool.params.today, -tool.params.recencyCutoffDays) : undefined;
    return { rows, historyTruncated: (tool.rows?.length ?? 0) > MAX_ITEMS
      || (tool.rows?.length ?? 0) >= (tool.params?.limit ?? MAX_ITEMS),
      ...(historySince !== undefined ? { historySince } : {}) };
  }
  if (tool.toolName === 'get_exercise_history') {
    const rows = boundedExerciseHistoryRows(tool);
    const exerciseLabels = (Array.isArray(tool.facts?.exerciseLabels) ? tool.facts.exerciseLabels : []).map((label) => string(label, 120)).filter(Boolean).slice(0, 3);
    const comparison = boundedWorkingWeightComparison(tool.facts?.comparison);
    return { rows, ...(exerciseLabels.length > 0 ? { exerciseLabels } : {}), ...(comparison ? { comparison } : {}) };
  }
  if (tool.toolName === 'get_exercise_progress_summary') {
    const point = (value) => {
      const date = string(value?.date, 10);
      const topSet = boundedTopSet(value);
      const progressMetric = ['e1rm', 'reps'].includes(value?.progressMetric) ? value.progressMetric : null;
      const progressValue = finiteNumber(value?.progressValue);
      return date && topSet && progressMetric && progressValue != null
        ? { date, ...topSet, progressMetric, progressValue,
            ...(string(value?.sessionId, 160) ? { sessionId: string(value.sessionId, 160) } : {}) }
        : null;
    };
    const rows = (tool.rows ?? []).slice(0, 6).map((row) => {
      const exerciseName = string(row?.exerciseName, 120);
      const first = point(row?.first);
      const best = point(row?.best);
      const latest = point(row?.latest);
      const latestDeltaFromFirst = finiteNumber(row?.latestDeltaFromFirst);
      return exerciseName && first && best && latest
        ? { exerciseName, first, best, latest, ...(latestDeltaFromFirst != null ? { latestDeltaFromFirst } : {}) }
        : null;
    }).filter(Boolean);
    return { rows };
  }
  if (tool.toolName === 'get_next_session') {
    const rows = boundedExerciseHistoryRows(tool);
    const programId = string(tool.facts?.programId, 160);
    const programName = string(tool.facts?.programName, 160);
    const dayTitle = string(tool.facts?.dayTitle, 160);
    const dayIndex = Number.isInteger(tool.facts?.dayIndex) && tool.facts.dayIndex >= 0
      ? tool.facts.dayIndex : null;
    const exercises = (Array.isArray(tool.facts?.exercises) ? tool.facts.exercises : [])
      .slice(0, MAX_ITEMS)
      .map((exercise) => {
        const name = string(exercise?.name, 120);
        const plannedSets = string(exercise?.plannedSets, 500);
        const prescription = boundedSessionPrescription(exercise?.prescription);
        return name && plannedSets ? { name, plannedSets, ...(prescription ? { prescription } : {}) } : null;
      })
      .filter(Boolean);
    return {
      rows,
      ...(programId ? { programId } : {}),
      ...(programName ? { programName } : {}),
      ...(dayTitle ? { dayTitle } : {}),
      ...(string(tool.facts?.dayId, 160) ? { dayId: string(tool.facts.dayId, 160) } : {}),
      ...(dayIndex != null ? { dayIndex } : {}),
      exercises,
      exerciseCount: tool.facts?.exerciseCount ?? exercises.length,
      workingSetCount: tool.facts?.workingSetCount ?? null
    };
  }
  if (tool.toolName === 'get_weekly_volume') {
    const facts = {};
    for (const key of ['currentWeekVolume', 'currentWeekSessionCount', 'previousWeekVolume', 'previousWeekSessionCount', 'deltaPct']) {
      const value = finiteNumber(tool.facts?.[key]);
      if (value != null) facts[key] = value;
    }
    if (tool.facts?.currentWeekIsPartial === true) facts.currentWeekIsPartial = true;
    return facts;
  }
  if (tool.toolName === 'get_body_weight_snapshot') {
    const rows = (tool.rows ?? []).slice(-90).map((row) => {
      const date = string(row?.date, 10);
      const weightKg = finiteNumber(row?.weightKg);
      return date && weightKg != null ? { date, weightKg } : null;
    }).filter(Boolean);
    return { rows };
  }
  return null;
}

function blockId(value, fallback) {
  return string(value, 80)?.replace(/[^a-zA-Z0-9._:-]/g, '-') ?? fallback;
}

function sanitizeItems(items, { allowBodyWeightImport = false } = {}) {
  if (!Array.isArray(items)) return [];
  return items.slice(0, MAX_ITEMS).map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const label = string(item.label, 120);
    if (!label) return null;
    const detail = string(item.detail, 240);
    const message = string(item.message, 240);
    const unit = string(item.unit, 24);
    const value = finiteNumber(item.value);
    return {
      id: blockId(item.id, `item-${index + 1}`), label,
      ...(detail ? { detail } : {}), ...(message ? { message } : {}),
      ...(allowBodyWeightImport && item.clientAction === 'import_body_weight' ? { clientAction: item.clientAction } : {}),
      ...(value !== null ? { value } : {}), ...(unit ? { unit } : {})
    };
  }).filter(Boolean);
}

const ASK_GUIDED_INPUT_KINDS = new Set([
  'singleChoice', 'multipleChoice', 'number', 'exercise', 'session', 'date', 'confirmation', 'freeText'
]);
const OPTIONAL_ONBOARDING_CALIBRATION_FIELDS = new Set(['bodyWeight', 'strengthBaseline']);

function sanitizeInteraction(value, items) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const questionId = blockId(value.questionId, '');
  const kind = string(value.kind, 32);
  if (!questionId || !ASK_GUIDED_INPUT_KINDS.has(kind)) return null;
  const allowedValueIds = Array.isArray(value.allowedValueIds)
    ? [...new Set(value.allowedValueIds.map((id) => blockId(id, '')).filter(Boolean))].slice(0, MAX_ITEMS)
    : [];
  const itemIds = new Set(items.map((item) => item.id));
  if (allowedValueIds.some((id) => !itemIds.has(id))) return null;
  if (['singleChoice', 'multipleChoice', 'confirmation'].includes(kind) && allowedValueIds.length === 0) return null;
  return {
    questionId,
    kind,
    ...(allowedValueIds.length > 0 ? { allowedValueIds } : {}),
    ...(typeof value.required === 'boolean' ? { required: value.required } : {}),
    ...(OPTIONAL_ONBOARDING_CALIBRATION_FIELDS.has(value.fieldKey) ? { fieldKey: value.fieldKey } : {}),
    ...(string(value.originatingRequestId, 160) ? { originatingRequestId: string(value.originatingRequestId, 160) } : {})
  };
}

export function sanitizeAskResponseBlock(value, index = 0) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.schemaVersion != null && value.schemaVersion !== RESPONSE_BLOCK_SCHEMA_VERSION) return null;
  const type = string(value.type, 40);
  if (!ASK_RESPONSE_BLOCK_TYPES.has(type)) return null;
  const title = string(value.title, 160);
  const body = string(value.body, 800);
  const caption = string(value.caption, 300);
  const tone = string(value.tone, 24);
  const unit = string(value.unit, 24);
  const number = finiteNumber(value.value);
  const session = type === 'sessionCard' ? sanitizeAskSessionReference(value.session) : null;
  const followUps = sanitizeItems(value.followUps).slice(0, 2).filter(item => item.message);
  let items = sanitizeItems(value.items, { allowBodyWeightImport: type === 'choice'
    && value.interaction?.fieldKey === 'bodyWeight' && value.interaction?.required === false });
  const interaction = sanitizeInteraction(value.interaction, items);
  items = items.map(({ clientAction, ...item }) => ({ ...item,
    ...(clientAction && interaction?.kind === 'singleChoice' && interaction.allowedValueIds?.includes(item.id) ? { clientAction } : {}) }));
  if (!title && !body && items.length === 0) return null;
  return {
    schemaVersion: RESPONSE_BLOCK_SCHEMA_VERSION,
    id: blockId(value.id, `block-${index + 1}`), type,
    ...(title ? { title } : {}), ...(body ? { body } : {}),
    ...(caption ? { caption } : {}), ...(tone ? { tone } : {}),
    ...(unit ? { unit } : {}), ...(number !== null ? { value: number } : {}),
    ...(items.length > 0 ? { items } : {}), ...(interaction ? { interaction } : {}),
    ...(session ? { session } : {}), ...(followUps.length ? { followUps } : {})
  };
}

export function sanitizeAskResponseBlocks(value) {
  if (!Array.isArray(value)) return [];
  const ids = new Set();
  return value.slice(0, MAX_BLOCKS).map(sanitizeAskResponseBlock).filter((block) => {
    if (!block || ids.has(block.id)) return false;
    ids.add(block.id);
    return true;
  });
}

function clarificationBlock(clarification) {
  if (!clarification?.question || !Array.isArray(clarification.options)) return null;
  const id = blockId(clarification.id, 'coach-clarification');
  return { id, type: 'choice', title: clarification.question,
    items: clarification.options.map((option) => ({ id: option.id, label: option.label, message: option.message, clientAction: option.clientAction })),
    interaction: {
      questionId: id,
      kind: 'singleChoice',
      allowedValueIds: clarification.options.map((option) => option.id),
      required: clarification.required ?? true,
      ...(OPTIONAL_ONBOARDING_CALIBRATION_FIELDS.has(clarification.fieldKey) ? { fieldKey: clarification.fieldKey } : {})
    } };
}

export function buildAskResponseBlocks({ clarification, evidenceUsed = [], intent } = {}) {
  const requested = requestedArtifactResult(intent?.turnPlan, evidenceUsed);
  return sanitizeAskResponseBlocks([
    ...(requested?.blocks ?? []),
    clarificationBlock(clarification ?? intent?.artifactClarification)
  ].filter(Boolean));
}

export { RESPONSE_BLOCK_SCHEMA_VERSION, ASK_GUIDED_INPUT_KINDS };
