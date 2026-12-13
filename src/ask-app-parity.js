import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { readJsonFile, ValidationError } from './validate.js';

// The iOS Ask Coach request contract, mirrored so agents can reproduce any
// in-app Coach turn from the CLI or MCP. Source of truth:
// StrengthTrackerIOS/StrengthTrackerIOS/AskTransport.swift (makeRequest,
// AskSSEParser) and AskView.swift (CoachInvocationContext.Surface).
// The check that fails when iOS sends a capability, body field, surface or
// stream event not listed here reads those Swift files, so it runs in the
// private app repository; this repo has no copy of them.

const onboardingCapabilities = Object.freeze(['program_draft_v2', 'coach_stream_revisions_v1', 'coach_body_weight_import_v1', 'coach_onboarding_script_v1']);

export const APP_ASK_CAPABILITIES = Object.freeze({
  account: Object.freeze(['session_proposal_v1', 'session_proposal_v2', 'session_next_time_v1', 'session_superset_v1', 'plan_prescription_v1', 'plan_rest_prescription_v1', 'plan_edit_day_scope_v1', 'plan_change_start_date_v1', 'session_swap_v1', 'session_bundle_v1', 'program_block_v1', 'program_draft_v2', 'workout_action_v1', 'workout_action_superset_v1', 'workout_action_timed_v1', 'workout_action_treadmill_v1', 'coach_stream_revisions_v1', 'coach_blocks_v2', 'exercise_favorites_v1', 'program_schedule_mode_v1', 'workout_calendar_v1', 'athlete_follow_ups_v1', 'increment_score_watch_v1']),
  onboarding: onboardingCapabilities,
  guidedOnboarding: Object.freeze([...onboardingCapabilities, 'guided_programme_edit_v1'])
});

export const APP_ASK_SURFACES = Object.freeze(['score', 'plan', 'exercise', 'workout_summary', 'logger', 'body', 'feed', 'onboarding']);

// Every top-level body key the app can send to /cli/ask or /public/ask.
export const APP_ASK_BODY_FIELDS = Object.freeze([
  'question', 'conversationId', 'requestId', 'capabilities', 'calendarTimeZone', 'history',
  'programDraftContext', 'programRequest', 'onboardingAnswers', 'guidedProgrammeEdit', 'workoutContext', 'image', 'guidedAnswer',
  'athleteFollowUpContext', 'invocationContext', 'exclude', 'starterPrompt', 'coachObservation', 'tone', 'snapshot'
]);

export const APP_ASK_STREAM_EVENTS = Object.freeze(['activity', 'activity_finished', 'phase', 'ready', 'delta', 'reset', 'completed', 'error']);

// The turn log keeps only a 1-8 digit appBuild. "0" is never a real build, so
// it marks CLI parity turns in logs and warehouse rows without impersonating
// one. The client platform header stays "cli" so subscription checks never
// treat agent traffic as the iOS app.
export const CLI_PARITY_APP_BUILD = '0';
export const CLI_PARITY_REQUEST_PREFIX = 'cliparity-';

const SURFACE_LABELS = {
  score: 'INCREMNT Score', plan: 'Plan', exercise: 'Exercise', workout_summary: 'Workout summary',
  logger: 'Workout logger', body: 'Body trends', feed: 'Feed', onboarding: 'Your first programme'
};

function invalidOption(message, option) {
  const error = new Error(message);
  error.code = 'INVALID_OPTION';
  if (option) error.option = option;
  return error;
}

function parseJsonOption(value, option, { array = false } = {}) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'object') return value;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw invalidOption(`--${option} must be valid JSON.`, option);
  }
  if (array ? !Array.isArray(parsed) : (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))) {
    throw invalidOption(`--${option} must be a JSON ${array ? 'array' : 'object'}.`, option);
  }
  return parsed;
}

function optionValue(options, ...names) {
  for (const name of names) {
    if (options[name] !== undefined) return options[name];
  }
  return undefined;
}

function flag(options, name, fallback) {
  const value = options[name];
  if (value === undefined) return fallback;
  if (typeof value === 'boolean') return value;
  return !['false', '0', 'no'].includes(String(value).trim().toLowerCase());
}

export function parseCapabilities(value) {
  if (value === undefined || value === null) return undefined;
  const raw = Array.isArray(value) ? value : String(value).split(',');
  const list = raw.map((item) => String(item).trim()).filter(Boolean);
  return list.length === 1 && list[0] === 'none' ? [] : [...new Set(list)];
}

export function buildInvocationContext({ surface, invocationContext, now = new Date() } = {}) {
  if (!surface && !invocationContext) return undefined;
  const base = invocationContext ?? {};
  const resolvedSurface = surface ?? base.surface;
  if (!APP_ASK_SURFACES.includes(resolvedSurface)) {
    throw invalidOption(`--surface must be one of ${APP_ASK_SURFACES.join(', ')}.`, 'surface');
  }
  return {
    version: 1,
    displayLabel: SURFACE_LABELS[resolvedSurface],
    capabilities: ['ask'],
    capturedAt: now.toISOString(),
    ...base,
    surface: resolvedSurface
  };
}

// Mirrors AskTransport.stableRequestID so retries of the same turn are
// idempotent, with a prefix that keeps CLI parity turns findable in logs.
export function stableParityRequestId({ conversationId, historyCount, question, invocationContext, image }) {
  const invocation = invocationContext
    ? `${invocationContext.surface}|${invocationContext.subject?.kind ?? ''}|${invocationContext.subject?.id ?? ''}|${invocationContext.stateRevision ?? ''}`
    : '';
  const imageFingerprint = image ? `|${createHash('sha256').update(image).digest('hex')}` : '';
  const seed = `${conversationId}|${historyCount}|user|${question}|${invocation}${imageFingerprint}`;
  return `${CLI_PARITY_REQUEST_PREFIX}${createHash('sha256').update(seed).digest('hex')}`;
}

// The app keeps structured turns locally and derives these request fields from
// the newest assistant message carrying them (AskTransport.makeRequest).
export function deriveHistoryContext(history = [], { onboarding }) {
  const newest = (pick) => {
    for (let index = history.length - 1; index >= 0; index -= 1) {
      const value = pick(history[index] ?? {});
      if (value !== undefined && value !== null) return value;
    }
    return undefined;
  };
  if (onboarding) {
    return {
      programDraftContext: newest((message) => message.programDraft?.program),
      programRequest: newest((message) => message.structured?.requestScope?.programRequest ?? message.structured?.programRequest)
    };
  }
  return { workoutContext: newest((message) => message.structured?.workoutAction) };
}

export function appHistoryPayload(history = []) {
  return history.slice(-20).map((message) => ({
    role: String(message?.role ?? ''),
    content: String(message?.content ?? '').slice(0, 2_000)
  }));
}

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// Only a JPEG or PNG photo the server would accept is ever uploaded.
async function readImage(path) {
  const stat = await fs.stat(path);
  if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES) {
    throw invalidOption('--image must be a JPEG or PNG file smaller than 4 MB.', 'image');
  }
  const bytes = await fs.readFile(path);
  const png = bytes.subarray(0, 8).equals(PNG_SIGNATURE);
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (!png && !jpeg) throw invalidOption('--image must be a JPEG or PNG file smaller than 4 MB.', 'image');
  return { bytes, dataUrl: `data:image/${png ? 'png' : 'jpeg'};base64,${bytes.toString('base64')}` };
}

// Keys an app training snapshot carries. Requiring one keeps an unrelated JSON
// file, such as a credentials file, from being uploaded to the public route.
const SNAPSHOT_KEYS = ['sessions', 'programs', 'healthMetrics', 'strengthPlans', 'activeProgramId', 'exportedAt', 'schemaVersion', 'user'];

async function readSnapshot(path) {
  if (!path) return {};
  let parsed;
  try {
    parsed = await readJsonFile(path, '--snapshot');
  } catch (error) {
    if (error instanceof ValidationError) throw invalidOption(error.message, 'snapshot');
    throw error;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw invalidOption('--snapshot must point to a JSON object file.', 'snapshot');
  }
  const keys = Object.keys(parsed);
  if (keys.length && !keys.some((key) => SNAPSHOT_KEYS.includes(key))) {
    throw invalidOption(`--snapshot must be an app training snapshot with at least one of: ${SNAPSHOT_KEYS.join(', ')}.`, 'snapshot');
  }
  for (const key of ['sessions', 'programs']) {
    if (Object.hasOwn(parsed, key) && !Array.isArray(parsed[key])) {
      throw invalidOption(`--snapshot ${key} must be an array.`, 'snapshot');
    }
  }
  return parsed;
}

/**
 * Builds the exact request the iOS app would send for this turn. Pure apart
 * from reading --image/--snapshot files. Returns { path, isPublic, stream,
 * headers, body } with no Authorization header; the caller adds credentials.
 */
export async function buildAppAskRequest(options = {}, { now = new Date() } = {}) {
  const question = String(options.question ?? '').trim();
  if (!question) {
    const error = new Error('--question is required for ask.');
    error.code = 'MISSING_OPTION';
    throw error;
  }
  if (question.length > 500) throw invalidOption('--question must be 500 characters or fewer.', 'question');

  const appParity = flag(options, 'app-parity', true);
  const isPublic = flag(options, 'public', false);
  const stream = flag(options, 'stream', appParity);
  const history = parseJsonOption(options.history, 'history', { array: true });
  const conversationId = String(optionValue(options, 'conversation-id', 'conversationId') ?? '').trim() || randomUUID();

  const invocationContext = buildInvocationContext({
    surface: options.surface ?? (isPublic && !options['invocation-context'] ? 'onboarding' : undefined),
    invocationContext: parseJsonOption(options['invocation-context'], 'invocation-context'),
    now
  });
  const onboarding = invocationContext?.surface === 'onboarding';
  const guidedProgrammeEdit = onboarding
    ? parseJsonOption(options['guided-programme-edit'], 'guided-programme-edit')
    : undefined;
  const image = options.image ? await readImage(options.image) : null;

  const body = { question, conversationId };
  if (appParity) {
    body.requestId = options['request-id'] || stableParityRequestId({
      conversationId, historyCount: history?.length ?? 0, question, invocationContext, image: image?.bytes
    });
    const capabilitySet = guidedProgrammeEdit ? 'guidedOnboarding' : onboarding ? 'onboarding' : 'account';
    body.capabilities = APP_ASK_CAPABILITIES[capabilitySet];
    body.calendarTimeZone = String(options['calendar-time-zone'] ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC');
    body.history = appHistoryPayload(history ?? []);
  } else {
    if (options['request-id']) body.requestId = options['request-id'];
    if (history) body.history = history;
  }
  const explicitCapabilities = parseCapabilities(options.capabilities);
  if (explicitCapabilities) body.capabilities = explicitCapabilities;

  const derived = appParity ? deriveHistoryContext(history ?? [], { onboarding }) : {};
  const contextField = (name, option) => parseJsonOption(options[option], option) ?? derived[name];
  if (onboarding) {
    const programDraftContext = contextField('programDraftContext', 'program-draft-context');
    const programRequest = contextField('programRequest', 'program-request');
    if (programDraftContext) body.programDraftContext = programDraftContext;
    if (programRequest) body.programRequest = programRequest;
    const onboardingAnswers = parseJsonOption(options['onboarding-answers'], 'onboarding-answers');
    if (onboardingAnswers) body.onboardingAnswers = onboardingAnswers;
    if (guidedProgrammeEdit) body.guidedProgrammeEdit = guidedProgrammeEdit;
  } else {
    const workoutContext = contextField('workoutContext', 'workout-context');
    if (workoutContext) body.workoutContext = workoutContext;
    const followUps = parseJsonOption(options['athlete-follow-up-context'], 'athlete-follow-up-context', { array: true });
    if (followUps) body.athleteFollowUpContext = followUps;
  }
  if (image) body.image = image.dataUrl;
  const guidedAnswer = parseJsonOption(options['guided-answer'], 'guided-answer');
  if (guidedAnswer) {
    body.guidedAnswer = {
      questionId: guidedAnswer.questionId,
      originatingRequestId: guidedAnswer.originatingRequestId,
      kind: guidedAnswer.kind,
      valueIds: guidedAnswer.valueIds ?? []
    };
  }
  if (invocationContext) body.invocationContext = invocationContext;
  if (options.exclude) body.exclude = options.exclude;
  const starterPrompt = parseJsonOption(options['starter-prompt'], 'starter-prompt');
  if (starterPrompt) body.starterPrompt = starterPrompt;
  const coachObservation = parseJsonOption(options['coach-observation'], 'coach-observation');
  if (coachObservation) body.coachObservation = coachObservation;
  if (options.tone && options.tone !== 'default') body.tone = options.tone;
  if (isPublic) body.snapshot = await readSnapshot(options.snapshot);

  const headers = { 'Content-Type': 'application/json', 'X-INCREMNT-Request-ID': randomUUID() };
  if (stream) headers.Accept = 'text/event-stream';
  if (appParity || options['app-build']) headers['X-INCREMNT-App-Build'] = String(options['app-build'] ?? CLI_PARITY_APP_BUILD);

  return { path: isPublic ? '/public/ask' : '/cli/ask', isPublic, stream, appParity, headers, body };
}

// Incremental SSE parser matching AskSSEParser: blank line ends an event,
// ":" lines are comments, multiple data lines join with "\n".
export function createSseParser() {
  let buffer = '';
  let eventName = 'message';
  let dataLines = [];
  return {
    push(chunk) {
      buffer += chunk;
      const events = [];
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line === '') {
          if (dataLines.length) {
            let data;
            try { data = JSON.parse(dataLines.join('\n')); } catch { data = null; }
            events.push({ event: eventName, data });
          }
          eventName = 'message';
          dataLines = [];
        } else if (line.startsWith(':')) {
          continue;
        } else if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trim());
        }
      }
      return events;
    }
  };
}

const PREVIEW_TEXT_LIMIT = 600;

/**
 * Reads an SSE response the way the app does and records a compact event
 * timeline: consecutive deltas merge into one preview segment, so a reset
 * shows exactly which draft text the user saw replaced.
 */
export async function readAskEventStream(response, { now = () => Date.now() } = {}) {
  const startedAt = now();
  const parser = createSseParser();
  const decoder = new TextDecoder();
  const timeline = [];
  let preview = '';
  let segment = null;
  let resetCount = 0;
  let firstDeltaMs;
  let completed = null;
  let error = null;

  const handle = ({ event, data }) => {
    const atMs = now() - startedAt;
    if (event === 'delta') {
      const text = typeof data?.delta === 'string' ? data.delta : '';
      firstDeltaMs ??= atMs;
      preview += text;
      if (!segment) {
        segment = { event: 'delta', atMs, chunks: 0, text: '' };
        timeline.push(segment);
      }
      segment.chunks += 1;
      segment.text += text;
      return;
    }
    segment = null;
    if (event === 'reset') {
      resetCount += 1;
      timeline.push({ event, atMs, replacedChars: preview.length });
      preview = '';
    } else if (event === 'activity' || event === 'activity_finished') {
      timeline.push({ event, atMs, toolName: data?.toolName, ...(event === 'activity_finished' ? { succeeded: data?.succeeded === true } : {}) });
    } else if (event === 'phase') {
      timeline.push({ event, atMs, phase: data?.phase });
    } else if (event === 'completed') {
      completed = data;
      timeline.push({ event, atMs });
    } else if (event === 'error') {
      error = data;
      timeline.push({ event, atMs, status: data?.status, message: data?.message });
    } else {
      timeline.push({ event, atMs });
    }
  };

  const reader = response.body.getReader();
  try {
    while (!completed && !error) {
      const { value, done } = await reader.read();
      if (done) break;
      for (const event of parser.push(decoder.decode(value, { stream: true }))) {
        handle(event);
        if (completed || error) break;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  for (const entry of timeline) {
    if (entry.event === 'delta' && entry.text.length > PREVIEW_TEXT_LIMIT) {
      entry.chars = entry.text.length;
      entry.text = `${entry.text.slice(0, PREVIEW_TEXT_LIMIT)}…`;
    }
  }
  const finalAnswer = typeof completed?.answer === 'string' ? completed.answer : null;
  return {
    completed,
    error,
    stream: {
      transport: 'sse',
      resetCount,
      firstDeltaMs: firstDeltaMs ?? null,
      totalMs: now() - startedAt,
      tools: timeline.filter((entry) => entry.event === 'activity').map((entry) => entry.toolName),
      previewReplacedAtCompletion: finalAnswer !== null && preview.length > 0 && preview.trim() !== finalAnswer.trim(),
      terminal: completed ? 'completed' : error ? 'error' : 'closed_without_completion',
      timeline
    }
  };
}

function choiceView(block) {
  const interaction = block.interaction ?? null;
  const allowed = new Set(interaction?.allowedValueIds ?? []);
  return {
    blockId: block.id,
    title: block.title ?? null,
    questionId: interaction?.questionId ?? null,
    fieldKey: interaction?.fieldKey ?? null,
    required: interaction?.required ?? null,
    options: (block.items ?? []).map((item) => {
      // Same branch order as AskMessageRow.responseBlocksView.
      let reply = null;
      if (item.clientAction) {
        reply = { clientAction: item.clientAction, note: 'Performed on device by the app; not reproducible from the CLI.' };
      } else if (interaction?.originatingRequestId && allowed.has(item.id)) {
        reply = {
          question: item.message ?? item.label,
          guidedAnswer: { questionId: interaction.questionId, kind: interaction.kind, valueIds: [item.id], originatingRequestId: interaction.originatingRequestId }
        };
      } else if (item.message) {
        reply = { question: item.message };
      }
      return { id: item.id, label: item.label, ...(item.detail ? { detail: item.detail } : {}), reply };
    })
  };
}

function carriedAssistantEntry(payload) {
  const structured = payload?.structured ?? {};
  const carried = {};
  if (structured.requestScope?.programRequest) carried.requestScope = { programRequest: structured.requestScope.programRequest };
  if (structured.workoutAction) carried.workoutAction = structured.workoutAction;
  return {
    role: 'assistant',
    content: String(payload?.answer ?? ''),
    ...(Object.keys(carried).length ? { structured: carried } : {}),
    ...(payload?.programDraft ? { programDraft: payload.programDraft } : {})
  };
}

/**
 * Compact view of what the app would render for this answer, plus the inputs
 * an agent needs to send the next turn exactly as the app would.
 */
export function summarizeAskResponse(payload, { request, history = [], stream = null } = {}) {
  const structured = payload?.structured ?? {};
  const blocks = Array.isArray(structured.responseBlocks) ? structured.responseBlocks : [];
  const view = {
    route: request?.path ?? null,
    requestId: request?.body?.requestId ?? null,
    invocationSurface: request?.body?.invocationContext?.surface ?? null,
    capabilities: request?.body?.capabilities ?? [],
    answer: payload?.answer ?? null,
    deliveryDisposition: structured.deliveryDisposition ?? null,
    fulfilment: structured.fulfilment?.status ?? null,
    blocks: blocks.map((block) => ({ id: block.id, type: block.type, title: block.title ?? null, itemCount: block.items?.length ?? 0 })),
    choices: blocks.filter((block) => block.type === 'choice' || block.interaction).map(choiceView),
    followUps: structured.followUpSuggestions ?? [],
    clarification: structured.clarification ?? null,
    guidedInteraction: structured.guidedInteraction ?? null,
    artifacts: Object.fromEntries(Object.entries({
      sessionProposal: structured.sessionProposal,
      workoutAction: structured.workoutAction,
      programDraft: payload?.programDraft,
      planChangeset: payload?.planChangeset ?? structured.planChangeset,
      programScheduleAction: payload?.programScheduleAction ?? structured.programScheduleAction,
      programRequestState: structured.programRequestState
    }).filter(([, value]) => value !== undefined && value !== null)),
    answerVerification: structured.answerVerification ?? null,
    stream: stream ?? { transport: 'json' },
    // Same identifiers a phone turn leaves behind: open the Langfuse trace by
    // traceId (tags client:cli, app-parity, channel:*, invocation:*, transport:*),
    // and grep server logs / warehouse.coach_outcomes by requestId or httpRequestId.
    trace: {
      langfuseTraceId: payload?.metadata?.langfuseTraceId ?? null,
      langfuseObservationId: payload?.metadata?.langfuseObservationId ?? null,
      model: payload?.model ?? payload?.metadata?.model ?? null,
      promptVersion: payload?.metadata?.promptVersion ?? null,
      gitSha: payload?.metadata?.gitSha ?? null,
      requestId: payload?.metadata?.requestId ?? request?.body?.requestId ?? null,
      httpRequestId: request?.responseRequestId ?? request?.headers?.['X-INCREMNT-Request-ID'] ?? null,
      appBuild: request?.headers?.['X-INCREMNT-App-Build'] ?? null
    },
    nextTurn: {
      conversationId: payload?.conversationId ?? request?.body?.conversationId ?? null,
      surface: request?.body?.invocationContext?.surface ?? null,
      public: request?.isPublic ?? false,
      history: [...history, { role: 'user', content: request?.body?.question ?? '' }, carriedAssistantEntry(payload)]
    }
  };
  return view;
}
