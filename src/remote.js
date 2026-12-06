import { buildAppAskRequest, readAskEventStream, summarizeAskResponse } from './ask-app-parity.js';
import { askMissingObservationFollowUpContext, askObservationFollowUpContext, askRoutedContext } from './ask-coach.js';
import { contractVersion, writeCommandSchema } from './contract.js';
import { readSnapshot } from './local.js';
import { sanitizeHistory } from './prompt-security.js';
import { executeCoachReadTool as executeLocalCoachReadTool, executeReadCommand, shouldKeepCurrentCoachObservation } from './queries.js';
import { healthHistoryCommandParams } from './queries/health.js';
import { fetchService, resolveConfiguredBaseUrl, resolveServiceUrl } from './service-url.js';
import { readJsonFile, requireJsonObject } from './validate.js';

const WRITE_PAYLOAD_ARRAYS = {
  'programs-create': ['days'],
  'programs-propose': ['days'],
  'sessions-import': ['sessions'],
  'increment-score-upload': ['snapshots']
};

// Check the payload's outer shape locally, so an unrelated JSON file is never
// uploaded. The service still validates the full payload.
async function readWritePayloadFile(commandId, filePath) {
  const arrays = WRITE_PAYLOAD_ARRAYS[commandId];
  return requireJsonObject(await readJsonFile(filePath, '--file'), '--file', { required: arrays, arrays });
}

// Identify current CLI traffic so the server can reserve missing metadata for
// legacy mobile compatibility without accidentally granting current CLI access.
const fetch = (input, init = {}) => fetchService(input, {
  ...init,
  headers: {
    'X-INCREMNT-Client-Platform': 'cli',
    ...(init.headers ?? {}),
  },
});

function notImplementedError() {
  const error = new Error('Remote read mode is not implemented yet. Use --input or INCREMNT_SNAPSHOT for now.');
  error.code = 'REMOTE_NOT_IMPLEMENTED';
  return error;
}

function expiredSessionError() {
  const error = new Error('Session expired. Run incremnt login again.');
  error.code = 'SESSION_EXPIRED';
  return error;
}

function authenticationFailedError() {
  const error = new Error('Authentication failed. Run incremnt login again.');
  error.code = 'REMOTE_AUTH_ERROR';
  return error;
}

function insufficientScopeError(message = 'This agent token is read-only. Create or use a write-capable agent token for this command.') {
  const error = new Error(message);
  error.code = 'INSUFFICIENT_SCOPE';
  // Structured remedy so an agent can act instead of retry-looping. Minting a
  // write token requires a human login, so this is an escalation, not something
  // the agent can self-correct.
  error.requiredAccess = 'write';
  error.requiresHuman = true;
  error.remedy = 'A write-capable agent token is required. Minting one needs a human login: run `incremnt login`, then `incremnt agents create --access write`.';
  return error;
}

function remoteContractMismatchError(remoteVersion) {
  const parsedRemoteVersion = Number(remoteVersion);
  const remoteLabel = remoteVersion == null ? 'missing' : `v${remoteVersion}`;
  const action = Number.isFinite(parsedRemoteVersion) && parsedRemoteVersion > contractVersion
    ? 'Update the incremnt CLI, then run incremnt login again.'
    : 'Run incremnt login again after the service updates.';
  const error = new Error(`Remote incremnt sync service is incompatible with this CLI. Expected contract v${contractVersion}, got ${remoteLabel}. ${action}`);
  error.code = 'REMOTE_CONTRACT_MISMATCH';
  return error;
}

function remoteTimeoutError(timeoutMs = REMOTE_ASK_PLAN_TIMEOUT_MS) {
  const error = new Error(`Remote Ask planning timed out after ${Math.round(timeoutMs / 1000)} seconds.`);
  error.code = 'REMOTE_TIMEOUT';
  return error;
}

function assertValidAskPlanQuestion(question) {
  if (!question || typeof question !== 'string' || question.trim().length === 0) {
    const error = new Error('question is required');
    error.code = 'VALIDATION_ERROR';
    throw error;
  }
  if (question.length > 500) {
    const error = new Error('question must be 500 characters or fewer');
    error.code = 'VALIDATION_ERROR';
    throw error;
  }
}

const requiredAccessByWriteCommandId = new Map(
  writeCommandSchema.map((command) => [command.id, command.requiredAccess ?? 'write'])
);

function requiredAccessForCommand(commandId) {
  return requiredAccessByWriteCommandId.get(commandId) ?? 'read';
}

// Fail-closed gate for the write dispatch path: anything routed as a write
// command must be write-scoped UNLESS the contract explicitly marks it
// 'read'-access. An unknown id (e.g. a future write handler missing its schema
// entry) defaults to requiring write, so a read-only token can never slip
// through the client gate.
function writeCommandRequiresWriteScope(commandId) {
  return (requiredAccessByWriteCommandId.get(commandId) ?? 'write') === 'write';
}

async function ensureCompatibleRemoteContract(sessionState, transportOptions = {}) {
  const baseUrl = sessionState.session?.transport?.baseUrl;
  let remoteVersion = sessionState.session?.transport?.contractVersion;
  if (sessionState.session?.transport?.uncheckedContract && transportOptions.resolveContract) {
    const remoteContract = await transportOptions.resolveContract();
    sessionState.session.transport = {
      ...(sessionState.session.transport ?? {}),
      contractVersion: remoteContract.contractVersion,
      capabilities: remoteContract.capabilities ?? null,
      uncheckedContract: false
    };
    remoteVersion = remoteContract.contractVersion;
  }
  if (!baseUrl) return;
  if (remoteVersion == null) {
    throw remoteContractMismatchError(remoteVersion);
  }
  if (Number(remoteVersion) !== contractVersion) {
    throw remoteContractMismatchError(remoteVersion);
  }
}

async function throwForbiddenResponse(response, sessionState, commandId) {
  const payload = await response.json().catch(() => null);
  const requiredAccess = requiredAccessForCommand(commandId);
  const auth = sessionState.session?.auth;
  const isAgentToken = auth?.type === 'agent-token';
  // A token we know to be write-capable hit a genuine authorization failure, not
  // a scope problem — never mask it as INSUFFICIENT_SCOPE.
  const knownWriteCapable = isAgentToken && auth?.access === 'write';
  // Trust the server's explicit code. Only synthesise a scope error when the
  // server returned no code at all (older/edge paths) for an agent token of
  // unknown-or-read scope hitting a write command — there a 403 can only be a
  // scope problem (the service runs its scope check before any ownership check).
  if (
    payload?.code === 'INSUFFICIENT_SCOPE'
    || (!payload?.code && isAgentToken && !knownWriteCapable && requiredAccess === 'write')
  ) {
    throw insufficientScopeError(payload?.error);
  }

  const error = new Error(payload?.error ?? `Remote request forbidden (HTTP ${response.status}).`);
  error.code = payload?.code ?? 'REMOTE_FORBIDDEN';
  error.requiresHuman = payload?.requiresHuman === true;
  error.retryable = payload?.retryable === true;
  error.capability = payload?.capability ?? commandId;
  throw error;
}

function remoteHttpResponseError(payload, response, capability, fallbackMessage) {
  const error = new Error(
    payload?.error
      ?? fallbackMessage
      ?? `Unexpected error from incremnt sync service (HTTP ${response.status}).`
  );
  error.code = payload?.code ?? 'REMOTE_HTTP_ERROR';
  error.requiresHuman = payload?.requiresHuman === true;
  error.retryable = payload?.retryable === true;
  error.capability = payload?.capability ?? capability;
  return error;
}

const remoteCommandHandlers = {
  'subscription-status': executeRemoteRead,
  'session-insights': executeRemoteRead,
  'session-show': executeRemoteRead,
  'external-changes': executeRemoteRead,
  'exercise-history': executeRemoteRead,
  records: executeRemoteRead,
  'program-list': executeRemoteRead,
  'program-summary': executeRemoteRead,
  'program-detail': executeRemoteRead,
  'program-progress': executeRemoteRead,
  'program-history': executeRemoteRead,
  'exercise-progress-summary': executeRemoteRead,
  'cycle-summary-list': executeRemoteRead,
  'cycle-summary-show': executeRemoteRead,
  'cycle-progression-summary': executeRemoteRead,
  'planned-vs-actual': executeRemoteRead,
  'why-did-this-change': executeRemoteRead,
  'goals-list': executeRemoteRead,
  'goals-show': executeRemoteRead,
  'health-summary': executeRemoteRead,
  'health-history': (options, sessionState) => executeRemoteCoachReadTool('get_health_history', healthHistoryCommandParams(options), sessionState),
  'health-ai': executeRemoteRead,
  'training-load': executeRemoteRead,
  'training-profile': executeRemoteRead,
  'ask-history': executeRemoteRead,
  'ask-show': executeRemoteRead,
  'program-share-fetch': executeRemoteRead,
  'increment-score-current': executeRemoteRead,
  'increment-score-history': executeRemoteRead,
  'coach-observations-current': executeRemoteRead
};

const REMOTE_ASK_PLAN_TIMEOUT_MS = 30_000;

async function fetchWithTimeout(url, init = {}, timeoutMs = REMOTE_ASK_PLAN_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

async function executeRemoteRead(options, sessionState, normalizedCommand) {
  const baseUrl = sessionState.session?.transport?.baseUrl;
  if (baseUrl) {
    return executeRemoteHttpRead(baseUrl, sessionState, normalizedCommand, options);
  }

  const fixturePath = sessionState.session?.transport?.fixturePath;
  if (!fixturePath) {
    throw notImplementedError();
  }

  const snapshot = await readSnapshot(fixturePath);
  const result = executeReadCommand(snapshot, normalizedCommand, options);
  if (!result.ok) {
    const error = new Error(result.error);
    error.code = 'REMOTE_READ_COMMAND_ERROR';
    throw error;
  }

  return result.payload;
}

async function executeRemoteHttpRead(baseUrl, sessionState, normalizedCommand, options) {
  const endpoint = endpointForCommand(baseUrl, normalizedCommand, options);
  const response = await fetch(endpoint, {
    headers: {
      Authorization: `Bearer ${sessionState.session?.auth?.accessToken ?? ''}`
    }
  });

  if (response.status === 401) {
    throw authenticationFailedError();
  }

  if (response.status === 403) {
    await throwForbiddenResponse(response, sessionState, normalizedCommand);
  }

  if (response.status === 404) {
    const error = new Error(resourceNotFoundMessage(normalizedCommand, options));
    error.code = 'REMOTE_NOT_FOUND';
    throw error;
  }

  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw remoteHttpResponseError(payload, response, normalizedCommand);
  }

  return response.json();
}

function endpointForCommand(baseUrl, normalizedCommand, options) {
  switch (normalizedCommand) {
    case 'subscription-status':
      return resolveServiceUrl(baseUrl, '/subscription/status');
    case 'session-insights': {
      const sessionsUrl = resolveServiceUrl(baseUrl, '/cli/sessions');
      if (options.limit) {
        sessionsUrl.searchParams.set('limit', options.limit);
      }
      return sessionsUrl;
    }
    case 'session-show':
      return resolveServiceUrl(baseUrl, `/cli/sessions/${encodeURIComponent(options.id)}`);
    case 'planned-vs-actual':
      return resolveServiceUrl(baseUrl, `/cli/sessions/${encodeURIComponent(options['session-id'])}/compare`);
    case 'why-did-this-change':
      return resolveServiceUrl(baseUrl, `/cli/sessions/${encodeURIComponent(options['session-id'])}/explain`);
    case 'external-changes': {
      const url = resolveServiceUrl(baseUrl, '/cli/external-changes');
      if (options.status) url.searchParams.set('status', options.status);
      if (options.limit) url.searchParams.set('limit', options.limit);
      return url;
    }
    case 'program-list':
      return resolveServiceUrl(baseUrl, '/cli/programs');
    case 'program-summary':
      return resolveServiceUrl(baseUrl, '/cli/programs/current');
    case 'program-detail':
      return resolveServiceUrl(baseUrl, options.id ? `/cli/programs/${encodeURIComponent(options.id)}` : '/cli/programs/active');
    case 'program-progress': {
      const url = resolveServiceUrl(baseUrl, '/cli/programs/progress');
      if (options['program-id']) url.searchParams.set('program-id', options['program-id']);
      if (options.since) url.searchParams.set('since', options.since);
      if (options.limitExercises) url.searchParams.set('limitExercises', options.limitExercises);
      return url;
    }
    case 'program-history': {
      const url = resolveServiceUrl(baseUrl, '/cli/programs/history');
      if (options['program-id']) url.searchParams.set('program-id', options['program-id']);
      if (options.limit) url.searchParams.set('limit', options.limit);
      return url;
    }
    case 'cycle-summary-list': {
      const cyclesUrl = resolveServiceUrl(baseUrl, '/cli/cycles');
      if (options['program-id']) {
        cyclesUrl.searchParams.set('program-id', options['program-id']);
      }
      return cyclesUrl;
    }
    case 'cycle-summary-show':
      return resolveServiceUrl(baseUrl, `/cli/cycles/${encodeURIComponent(options.id)}`);
    case 'cycle-progression-summary': {
      const url = resolveServiceUrl(baseUrl, '/cli/cycles/progress');
      if (options['program-id']) url.searchParams.set('program-id', options['program-id']);
      if (options.limit) url.searchParams.set('limit', options.limit);
      return url;
    }
    case 'exercise-history': {
      const historyUrl = resolveServiceUrl(baseUrl, '/cli/exercises/history');
      historyUrl.searchParams.set('name', options.name ?? options.exercise);
      return historyUrl;
    }
    case 'exercise-progress-summary': {
      const url = resolveServiceUrl(baseUrl, '/cli/exercises/progress');
      if (options.name ?? options.exercise) url.searchParams.set('name', options.name ?? options.exercise);
      if (options.since) url.searchParams.set('since', options.since);
      if (options['program-id']) url.searchParams.set('program-id', options['program-id']);
      if (options.limit) url.searchParams.set('limit', options.limit);
      return url;
    }
    case 'records':
      return resolveServiceUrl(baseUrl, '/cli/records');
    case 'goals-list':
      return resolveServiceUrl(baseUrl, '/cli/goals');
    case 'goals-show':
      return resolveServiceUrl(baseUrl, options.id ? `/cli/goals/${encodeURIComponent(options.id)}` : '/cli/goals');
    case 'health-summary': {
      const healthUrl = resolveServiceUrl(baseUrl, '/cli/health/summary');
      if (options.days) {
        healthUrl.searchParams.set('days', options.days);
      }
      return healthUrl;
    }
    case 'health-ai':
      return resolveServiceUrl(baseUrl, '/cli/health/ai');
    case 'training-load':
      return resolveServiceUrl(baseUrl, '/cli/training-load');
    case 'training-profile': {
      const url = resolveServiceUrl(baseUrl, '/cli/training-profile');
      if (options.since) url.searchParams.set('since', options.since);
      return url;
    }
    case 'ask-history': {
      const askUrl = resolveServiceUrl(baseUrl, '/cli/ask/history');
      if (options.limit) {
        askUrl.searchParams.set('limit', options.limit);
      }
      return askUrl;
    }
    case 'ask-show':
      return resolveServiceUrl(baseUrl, `/cli/ask/history/${encodeURIComponent(options.id)}`);
    case 'program-share-fetch':
      return resolveServiceUrl(baseUrl, `/program-share/${encodeURIComponent(options.token)}`);
    case 'increment-score-current': {
      const url = resolveServiceUrl(baseUrl, '/cli/increment-score/current');
      if (options.historyDays) url.searchParams.set('historyDays', options.historyDays);
      return url;
    }
    case 'increment-score-history': {
      const url = resolveServiceUrl(baseUrl, '/mobile/score-snapshots');
      if (options.from) url.searchParams.set('from', options.from);
      if (options.to) url.searchParams.set('to', options.to);
      if (options.limit) url.searchParams.set('limit', options.limit);
      if (options['include-signals']) url.searchParams.set('includeSignals', 'true');
      return url;
    }
    case 'coach-observations-current': {
      const url = resolveServiceUrl(baseUrl, '/cli/coach-observations/current');
      if (options.limit) url.searchParams.set('limit', options.limit);
      return url;
    }
    default:
      return resolveServiceUrl(baseUrl, '/');
  }
}

function resourceNotFoundMessage(normalizedCommand, options) {
  if (normalizedCommand === 'session-show') {
    return `Session not found: ${options.id}`;
  }

  if (normalizedCommand === 'planned-vs-actual' || normalizedCommand === 'why-did-this-change') {
    return `Session not found: ${options['session-id']}`;
  }

  if (normalizedCommand === 'cycle-summary-show') {
    return `Cycle summary not found: ${options.id}`;
  }

  if (normalizedCommand === 'ask-show') {
    return `Conversation not found: ${options.id}`;
  }

  if (normalizedCommand === 'program-share-fetch') {
    return `Program share not found: ${options.token}`;
  }

  return 'Requested resource was not found.';
}

async function executeRemoteCoachReadTool(toolName, input, sessionState) {
  const baseUrl = sessionState.session?.transport?.baseUrl;
  if (baseUrl) {
    const endpoint = resolveServiceUrl(baseUrl, `/cli/coach-tools/${encodeURIComponent(toolName)}`);
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionState.session?.auth?.accessToken ?? ''}`
      },
      body: JSON.stringify(input ?? {})
    });

    if (response.status === 401) throw authenticationFailedError();
    if (response.status === 403) await throwForbiddenResponse(response, sessionState, 'coach-read-tool');
    if (response.status === 404) {
      const error = new Error(`Unknown coach read tool: ${toolName}`);
      error.code = 'REMOTE_NOT_FOUND';
      throw error;
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw remoteHttpResponseError(payload, response, 'coach-read-tool');
    }
    return response.json();
  }

  const fixturePath = sessionState.session?.transport?.fixturePath;
  if (!fixturePath) throw notImplementedError();
  const snapshot = await readSnapshot(fixturePath);
  return executeLocalCoachReadTool(snapshot, toolName, input);
}

async function executeRemoteAskPlan(input, sessionState) {
  const baseUrl = sessionState.session?.transport?.baseUrl;
  if (baseUrl) {
    const endpoint = resolveServiceUrl(baseUrl, '/cli/ask/plan');
    let response;
    try {
      response = await fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessionState.session?.auth?.accessToken ?? ''}`
        },
        body: JSON.stringify(input ?? {})
      });
    } catch (error) {
      if (error?.name === 'AbortError') throw remoteTimeoutError();
      throw error;
    }

    if (response.status === 401) throw authenticationFailedError();
    if (response.status === 403) await throwForbiddenResponse(response, sessionState, 'plan-ask-interaction');
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw remoteHttpResponseError(payload, response, 'plan-ask-interaction');
    }
    return response.json();
  }

  const fixturePath = sessionState.session?.transport?.fixturePath;
  if (!fixturePath) throw notImplementedError();
  assertValidAskPlanQuestion(input?.question);
  const snapshot = await readSnapshot(fixturePath);
  const exclude = new Set(String(input?.exclude ?? '').split(',').map((item) => item.trim()).filter(Boolean));
  if (input?.coachObservation) {
    const observationId = String(input.coachObservation.id ?? '').trim();
    const snapshotObservation = (snapshot.coachObservations ?? [])
      .find((observation) => (
        String(observation?.id ?? '') === observationId &&
        shouldKeepCurrentCoachObservation(observation, { includeOutcomeHistory: true })
      ));
    const routedContext = snapshotObservation
      ? askObservationFollowUpContext(snapshot, input?.question, snapshotObservation, {
          exclude,
          intent: input.coachObservation.intent
        })
      : askMissingObservationFollowUpContext(snapshot, input?.question, input.coachObservation, {
          exclude,
          intent: input.coachObservation.intent
        });
    return {
      contextBundle: routedContext.contextBundle,
      metadata: routedContext.metadata
    };
  }
  const routedContext = askRoutedContext(snapshot, input?.question, {
    exclude,
    history: sanitizeHistory(input?.history)
  });
  return {
    contextBundle: routedContext.contextBundle,
    metadata: routedContext.metadata
  };
}

// Build the shape of a write request without executing it.
// Returns { method, url, body }. body is a parsed JS object or null.
// Used by the --dry-run path. Keep endpoint and body changes in sync with the
// real write handlers below; the drift test in dry-run.test.js asserts both
// paths emit the same { method, url, body }.
function askErrorFromStream(error, commandId) {
  const status = Number(error?.status) || 502;
  if (status === 401) return authenticationFailedError();
  const failure = new Error(error?.message || `Ask Coach failed with HTTP ${status}.`);
  failure.code = status === 429 ? 'RATE_LIMITED' : 'REMOTE_HTTP_ERROR';
  failure.status = status;
  failure.capability = commandId;
  return failure;
}

/**
 * Sends one Ask Coach turn exactly as the iOS app would (see
 * ask-app-parity.js) and returns the server payload plus `appView`: the
 * rendered blocks, choices with ready-made replies, artifacts, the recorded
 * stream timeline and the history to send for the next turn.
 */
export async function executeAppAsk(options, { baseUrl, accessToken = null, sessionState = null, fetchImpl = fetch } = {}) {
  const request = await buildAppAskRequest(options);
  if (!request.isPublic && !accessToken) throw authenticationFailedError();
  const headers = { ...request.headers };
  if (!request.isPublic) headers.Authorization = `Bearer ${accessToken}`;
  const response = await fetchImpl(resolveServiceUrl(baseUrl, request.path), {
    method: 'POST',
    headers,
    body: JSON.stringify(request.body)
  });

  request.responseRequestId = response.headers.get('x-incremnt-request-id') ?? null;
  if (response.status === 401) throw authenticationFailedError();
  if (response.status === 403 && sessionState) await throwForbiddenResponse(response, sessionState, 'ask');
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw remoteHttpResponseError(payload, response, 'ask');
  }

  let payload;
  let stream = null;
  const contentType = String(response.headers.get('content-type') ?? '').toLowerCase();
  if (request.stream && contentType.includes('text/event-stream')) {
    const result = await readAskEventStream(response);
    stream = result.stream;
    if (!result.completed) {
      const error = askErrorFromStream(result.error ?? { status: 502, message: 'Ask Coach stream closed before completion.' }, 'ask');
      error.stream = stream;
      throw error;
    }
    payload = result.completed;
  } else {
    payload = await response.json();
    // The app accepts a JSON answer to a streaming request from older servers.
    if (request.stream) stream = { transport: 'json_fallback' };
  }

  const responseConversationId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : '';
  const result = { ...payload, conversationId: responseConversationId || request.body.conversationId };
  if (!request.appParity && !request.stream && options.view !== 'app') return result;
  let history = [];
  if (options.history) history = typeof options.history === 'string' ? JSON.parse(options.history) : options.history;
  const appView = summarizeAskResponse(result, { request, history, stream });
  return options.view === 'app' ? { conversationId: result.conversationId, appView } : { ...result, appView };
}

export async function buildWriteRequest(commandId, options, sessionState) {
  if (commandId === 'ask') {
    const request = await buildAppAskRequest(options);
    const askBaseUrl = resolveConfiguredBaseUrl(options, sessionState.session);
    return {
      method: 'POST',
      url: resolveServiceUrl(askBaseUrl, request.path).toString(),
      headers: { ...request.headers, 'X-INCREMNT-Client-Platform': 'cli', ...(request.isPublic ? {} : { Authorization: 'Bearer [redacted]' }) },
      body: request.body.image ? { ...request.body, image: `[${request.body.image.length} chars]` } : request.body
    };
  }
  const baseUrl = sessionState.session?.transport?.baseUrl;
  if (!baseUrl) {
    const error = new Error('--dry-run requires a remote session. Run `incremnt login` first.');
    error.code = 'REMOTE_NOT_IMPLEMENTED';
    throw error;
  }

  switch (commandId) {
    case 'programs-create': {
      if (!options.file) {
        const error = new Error('--file is required for programs create.');
        error.code = 'MISSING_OPTION';
        throw error;
      }
      const draft = await readWritePayloadFile('programs-create', options.file);
      return {
        method: 'POST',
        url: resolveServiceUrl(baseUrl, '/cli/programs').toString(),
        body: draft
      };
    }
    case 'sessions-import': {
      if (!options.file) {
        const error = new Error('--file is required for sessions import.');
        error.code = 'MISSING_OPTION';
        throw error;
      }
      const payload = await readWritePayloadFile('sessions-import', options.file);
      return {
        method: 'POST',
        url: resolveServiceUrl(baseUrl, '/cli/external-changes').toString(),
        body: {
          kind: 'sessions.import',
          source: {
            surface: 'cli',
            command: 'sessions import',
            version: 1
          },
          payload
        }
      };
    }
    case 'external-changes-backfill': {
      return {
        method: 'POST',
        url: resolveServiceUrl(baseUrl, '/cli/external-changes/backfill').toString(),
        body: null
      };
    }
    case 'programs-propose': {
      if (!options.file) {
        const error = new Error('--file is required for programs propose.');
        error.code = 'MISSING_OPTION';
        throw error;
      }
      const proposal = await readWritePayloadFile('programs-propose', options.file);
      return {
        method: 'POST',
        url: resolveServiceUrl(baseUrl, '/cli/programs/proposals').toString(),
        body: proposal
      };
    }
    case 'proposal-dismiss': {
      if (!options.id) {
        const error = new Error('--id is required for proposal dismiss.');
        error.code = 'MISSING_OPTION';
        throw error;
      }
      return {
        method: 'PATCH',
        url: resolveServiceUrl(baseUrl, `/cli/programs/proposals/${encodeURIComponent(options.id)}`).toString(),
        body: { status: 'dismissed' }
      };
    }
    case 'program-share-create': {
      if (!options['program-id']) {
        const error = new Error('--program-id is required for programs share create.');
        error.code = 'MISSING_OPTION';
        throw error;
      }
      return {
        method: 'POST',
        url: resolveServiceUrl(baseUrl, `/cli/programs/${encodeURIComponent(options['program-id'])}/share`).toString(),
        body: null
      };
    }
    case 'program-share-revoke': {
      if (!options['share-id']) {
        const error = new Error('--share-id is required for programs share revoke.');
        error.code = 'MISSING_OPTION';
        throw error;
      }
      return {
        method: 'POST',
        url: resolveServiceUrl(baseUrl, `/cli/program-share/${encodeURIComponent(options['share-id'])}/revoke`).toString(),
        body: null
      };
    }
    case 'increment-score-upload': {
      if (!options.file) {
        const error = new Error('--file is required for increment-score upload.');
        error.code = 'MISSING_OPTION';
        throw error;
      }
      const body = await readWritePayloadFile('increment-score-upload', options.file);
      return {
        method: 'POST',
        url: resolveServiceUrl(baseUrl, '/mobile/score-snapshots').toString(),
        body
      };
    }
    case 'coach-observations-seen': {
      if (!options.id) {
        const error = new Error('--id is required for coach observations seen.');
        error.code = 'MISSING_OPTION';
        throw error;
      }
      const body = {};
      if (options.seenAt) body.seenAt = options.seenAt;
      return {
        method: 'POST',
        url: resolveServiceUrl(baseUrl, `/cli/coach-observations/${encodeURIComponent(options.id)}/seen`).toString(),
        body
      };
    }
    case 'coach-observations-dismiss': {
      if (!options.id) {
        const error = new Error('--id is required for coach observations dismiss.');
        error.code = 'MISSING_OPTION';
        throw error;
      }
      return {
        method: 'POST',
        url: resolveServiceUrl(baseUrl, `/cli/coach-observations/${encodeURIComponent(options.id)}/dismiss`).toString(),
        body: {}
      };
    }
    case 'coach-observations-outcome': {
      if (!options.id) {
        const error = new Error('--id is required for coach observations outcome.');
        error.code = 'MISSING_OPTION';
        throw error;
      }
      if (!options.status) {
        const error = new Error('--status is required for coach observations outcome.');
        error.code = 'MISSING_OPTION';
        throw error;
      }
      const body = { outcomeStatus: options.status };
      if (options.observedAt) body.outcomeObservedAt = options.observedAt;
      if (options.notes) body.outcomeNotes = options.notes;
      if (options.linkedFollowupObservationId) {
        body.linkedFollowupObservationId = options.linkedFollowupObservationId;
      }
      return {
        method: 'POST',
        url: resolveServiceUrl(baseUrl, `/cli/coach-observations/${encodeURIComponent(options.id)}/outcome`).toString(),
        body
      };
    }
    case 'coach-observations-feedback': {
      if (!options.id) {
        const error = new Error('--id is required for coach observations feedback.');
        error.code = 'MISSING_OPTION';
        throw error;
      }
      if (!options.status) {
        const error = new Error('--status is required for coach observations feedback.');
        error.code = 'MISSING_OPTION';
        throw error;
      }
      const body = { feedbackStatus: options.status };
      if (options.feedbackAt) body.feedbackAt = options.feedbackAt;
      return {
        method: 'POST',
        url: resolveServiceUrl(baseUrl, `/cli/coach-observations/${encodeURIComponent(options.id)}/feedback`).toString(),
        body
      };
    }
    default: {
      const error = new Error(`Command ${commandId} does not support --dry-run.`);
      error.code = 'UNSUPPORTED_DRY_RUN';
      throw error;
    }
  }
}

const remoteWriteCommandHandlers = {
  'programs-create': async (options, sessionState) => {
    const baseUrl = sessionState.session?.transport?.baseUrl;
    if (!baseUrl) throw notImplementedError();

    const filePath = options.file;
    if (!filePath) {
      const error = new Error('--file is required for programs create.');
      error.code = 'MISSING_OPTION';
      throw error;
    }

    const draft = await readWritePayloadFile('programs-create', filePath);

    const endpoint = resolveServiceUrl(baseUrl, '/cli/programs');
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionState.session?.auth?.accessToken ?? ''}`
      },
      body: JSON.stringify(draft)
    });

    if (response.status === 401) throw authenticationFailedError();
    if (response.status === 403) await throwForbiddenResponse(response, sessionState, 'programs-create');
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw remoteHttpResponseError(payload, response, 'programs-create');
    }

    return response.json();
  },

  'programs-propose': async (options, sessionState) => {
    const baseUrl = sessionState.session?.transport?.baseUrl;
    if (!baseUrl) throw notImplementedError();

    const filePath = options.file;
    if (!filePath) {
      const error = new Error('--file is required for programs propose.');
      error.code = 'MISSING_OPTION';
      throw error;
    }

    const proposal = await readWritePayloadFile('programs-propose', filePath);

    const endpoint = resolveServiceUrl(baseUrl, '/cli/programs/proposals');
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionState.session?.auth?.accessToken ?? ''}`
      },
      body: JSON.stringify(proposal)
    });

    if (response.status === 401) throw authenticationFailedError();
    if (response.status === 403) await throwForbiddenResponse(response, sessionState, 'programs-propose');
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw remoteHttpResponseError(payload, response, 'programs-propose');
    }

    return response.json();
  },

  'sessions-import': async (options, sessionState) => {
    const baseUrl = sessionState.session?.transport?.baseUrl;
    if (!baseUrl) throw notImplementedError();

    const filePath = options.file;
    if (!filePath) {
      const error = new Error('--file is required for sessions import.');
      error.code = 'MISSING_OPTION';
      throw error;
    }

    const payload = await readWritePayloadFile('sessions-import', filePath);
    const body = {
      kind: 'sessions.import',
      source: {
        surface: 'cli',
        command: 'sessions import',
        version: 1
      },
      payload
    };

    const endpoint = resolveServiceUrl(baseUrl, '/cli/external-changes');
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionState.session?.auth?.accessToken ?? ''}`
      },
      body: JSON.stringify(body)
    });

    if (response.status === 401) throw authenticationFailedError();
    if (response.status === 403) await throwForbiddenResponse(response, sessionState, 'sessions-import');
    if (!response.ok) {
      const responsePayload = await response.json().catch(() => null);
      throw remoteHttpResponseError(responsePayload, response, 'sessions-import');
    }

    return response.json();
  },

  'programs-proposals': async (options, sessionState) => {
    const baseUrl = sessionState.session?.transport?.baseUrl;
    if (!baseUrl) throw notImplementedError();

    const endpoint = resolveServiceUrl(baseUrl, '/cli/programs/proposals');
    if (options.status) {
      endpoint.searchParams.set('status', options.status);
    }

    const response = await fetch(endpoint, {
      headers: {
        Authorization: `Bearer ${sessionState.session?.auth?.accessToken ?? ''}`
      }
    });

    if (response.status === 401) throw authenticationFailedError();
    if (response.status === 403) await throwForbiddenResponse(response, sessionState, 'programs-proposals');
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw remoteHttpResponseError(payload, response, 'programs-proposals');
    }

    return response.json();
  },

  'proposal-dismiss': async (options, sessionState) => {
    const baseUrl = sessionState.session?.transport?.baseUrl;
    if (!baseUrl) throw notImplementedError();

    if (!options.id) {
      const error = new Error('--id is required for proposal dismiss.');
      error.code = 'MISSING_OPTION';
      throw error;
    }

    const endpoint = resolveServiceUrl(baseUrl, `/cli/programs/proposals/${encodeURIComponent(options.id)}`);
    const response = await fetch(endpoint, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionState.session?.auth?.accessToken ?? ''}`
      },
      body: JSON.stringify({ status: 'dismissed' })
    });

    if (response.status === 401) throw authenticationFailedError();
    if (response.status === 403) await throwForbiddenResponse(response, sessionState, 'proposal-dismiss');
    if (response.status === 404) {
      const error = new Error(`Proposal not found: ${options.id}`);
      error.code = 'REMOTE_NOT_FOUND';
      throw error;
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw remoteHttpResponseError(payload, response, 'proposal-dismiss');
    }

    return response.json();
  },

  'external-changes-backfill': async (_options, sessionState) => {
    const baseUrl = sessionState.session?.transport?.baseUrl;
    if (!baseUrl) throw notImplementedError();

    const endpoint = resolveServiceUrl(baseUrl, '/cli/external-changes/backfill');
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sessionState.session?.auth?.accessToken ?? ''}`
      }
    });

    if (response.status === 401) throw authenticationFailedError();
    if (response.status === 403) await throwForbiddenResponse(response, sessionState, 'external-changes-backfill');
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw remoteHttpResponseError(payload, response, 'external-changes-backfill');
    }

    return response.json();
  },

  'program-share-create': async (options, sessionState) => {
    const baseUrl = sessionState.session?.transport?.baseUrl;
    if (!baseUrl) throw notImplementedError();
    if (!options['program-id']) {
      const error = new Error('--program-id is required for programs share create.');
      error.code = 'MISSING_OPTION';
      throw error;
    }

    const endpoint = resolveServiceUrl(baseUrl, `/cli/programs/${encodeURIComponent(options['program-id'])}/share`);
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sessionState.session?.auth?.accessToken ?? ''}`
      }
    });

    if (response.status === 401) throw authenticationFailedError();
    if (response.status === 403) await throwForbiddenResponse(response, sessionState, 'program-share-create');
    if (response.status === 404) {
      const error = new Error(`Program not found: ${options['program-id']}`);
      error.code = 'REMOTE_NOT_FOUND';
      throw error;
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw remoteHttpResponseError(payload, response, 'program-share-create');
    }
    return response.json();
  },

  'program-share-list': async (options, sessionState) => {
    const baseUrl = sessionState.session?.transport?.baseUrl;
    if (!baseUrl) throw notImplementedError();
    if (!options['program-id']) {
      const error = new Error('--program-id is required for programs share list.');
      error.code = 'MISSING_OPTION';
      throw error;
    }

    const endpoint = resolveServiceUrl(baseUrl, `/cli/programs/${encodeURIComponent(options['program-id'])}/shares`);
    const response = await fetch(endpoint, {
      headers: {
        Authorization: `Bearer ${sessionState.session?.auth?.accessToken ?? ''}`
      }
    });

    if (response.status === 401) throw authenticationFailedError();
    if (response.status === 403) await throwForbiddenResponse(response, sessionState, 'program-share-list');
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw remoteHttpResponseError(payload, response, 'program-share-list');
    }
    return response.json();
  },

  'increment-score-upload': async (options, sessionState) => {
    const baseUrl = sessionState.session?.transport?.baseUrl;
    if (!baseUrl) throw notImplementedError();
    if (!options.file) {
      const error = new Error('--file is required for increment-score upload.');
      error.code = 'MISSING_OPTION';
      throw error;
    }

    const body = await readWritePayloadFile('increment-score-upload', options.file);

    const endpoint = resolveServiceUrl(baseUrl, '/mobile/score-snapshots');
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionState.session?.auth?.accessToken ?? ''}`
      },
      body: JSON.stringify(body)
    });

    if (response.status === 401) throw authenticationFailedError();
    if (response.status === 403) await throwForbiddenResponse(response, sessionState, 'increment-score-upload');
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw remoteHttpResponseError(payload, response, 'increment-score-upload');
    }

    return response.json();
  },

  'program-share-revoke': async (options, sessionState) => {
    const baseUrl = sessionState.session?.transport?.baseUrl;
    if (!baseUrl) throw notImplementedError();
    if (!options['share-id']) {
      const error = new Error('--share-id is required for programs share revoke.');
      error.code = 'MISSING_OPTION';
      throw error;
    }

    const endpoint = resolveServiceUrl(baseUrl, `/cli/program-share/${encodeURIComponent(options['share-id'])}/revoke`);
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sessionState.session?.auth?.accessToken ?? ''}`
      }
    });

    if (response.status === 401) throw authenticationFailedError();
    if (response.status === 403) await throwForbiddenResponse(response, sessionState, 'program-share-revoke');
    if (response.status === 404) {
      const error = new Error(`Program share not found: ${options['share-id']}`);
      error.code = 'REMOTE_NOT_FOUND';
      throw error;
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw remoteHttpResponseError(payload, response, 'program-share-revoke');
    }
    return response.json();
  },

  'coach-observations-seen': async (options, sessionState) => {
    const baseUrl = sessionState.session?.transport?.baseUrl;
    if (!baseUrl) throw notImplementedError();
    if (!options.id) {
      const error = new Error('--id is required for coach observations seen.');
      error.code = 'MISSING_OPTION';
      throw error;
    }

    const body = {};
    if (options.seenAt) body.seenAt = options.seenAt;
    const endpoint = resolveServiceUrl(baseUrl, `/cli/coach-observations/${encodeURIComponent(options.id)}/seen`);
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionState.session?.auth?.accessToken ?? ''}`
      },
      body: JSON.stringify(body)
    });

    if (response.status === 401) throw authenticationFailedError();
    if (response.status === 403) await throwForbiddenResponse(response, sessionState, 'coach-observations-seen');
    if (response.status === 404) {
      const error = new Error(`Coach observation not found: ${options.id}`);
      error.code = 'REMOTE_NOT_FOUND';
      throw error;
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw remoteHttpResponseError(payload, response, 'coach-observations-seen');
    }
    return response.json();
  },

  'coach-observations-dismiss': async (options, sessionState) => {
    const baseUrl = sessionState.session?.transport?.baseUrl;
    if (!baseUrl) throw notImplementedError();
    if (!options.id) {
      const error = new Error('--id is required for coach observations dismiss.');
      error.code = 'MISSING_OPTION';
      throw error;
    }

    const endpoint = resolveServiceUrl(baseUrl, `/cli/coach-observations/${encodeURIComponent(options.id)}/dismiss`);
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionState.session?.auth?.accessToken ?? ''}`
      },
      body: JSON.stringify({})
    });

    if (response.status === 401) throw authenticationFailedError();
    if (response.status === 403) await throwForbiddenResponse(response, sessionState, 'coach-observations-dismiss');
    if (response.status === 404) {
      const error = new Error(`Coach observation not found: ${options.id}`);
      error.code = 'REMOTE_NOT_FOUND';
      throw error;
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw remoteHttpResponseError(payload, response, 'coach-observations-dismiss');
    }
    return response.json();
  },

  'coach-observations-outcome': async (options, sessionState) => {
    const baseUrl = sessionState.session?.transport?.baseUrl;
    if (!baseUrl) throw notImplementedError();
    if (!options.id) {
      const error = new Error('--id is required for coach observations outcome.');
      error.code = 'MISSING_OPTION';
      throw error;
    }
    if (!options.status) {
      const error = new Error('--status is required for coach observations outcome.');
      error.code = 'MISSING_OPTION';
      throw error;
    }

    const body = { outcomeStatus: options.status };
    if (options.observedAt) body.outcomeObservedAt = options.observedAt;
    if (options.notes) body.outcomeNotes = options.notes;
    if (options.linkedFollowupObservationId) {
      body.linkedFollowupObservationId = options.linkedFollowupObservationId;
    }
    const endpoint = resolveServiceUrl(baseUrl, `/cli/coach-observations/${encodeURIComponent(options.id)}/outcome`);
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionState.session?.auth?.accessToken ?? ''}`
      },
      body: JSON.stringify(body)
    });

    if (response.status === 401) throw authenticationFailedError();
    if (response.status === 403) await throwForbiddenResponse(response, sessionState, 'coach-observations-outcome');
    if (response.status === 404) {
      const error = new Error(`Coach observation not found: ${options.id}`);
      error.code = 'REMOTE_NOT_FOUND';
      throw error;
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw remoteHttpResponseError(payload, response, 'coach-observations-outcome');
    }
    return response.json();
  },

  'coach-observations-feedback': async (options, sessionState) => {
    const baseUrl = sessionState.session?.transport?.baseUrl;
    if (!baseUrl) throw notImplementedError();
    if (!options.id) {
      const error = new Error('--id is required for coach observations feedback.');
      error.code = 'MISSING_OPTION';
      throw error;
    }
    if (!options.status) {
      const error = new Error('--status is required for coach observations feedback.');
      error.code = 'MISSING_OPTION';
      throw error;
    }

    const body = { feedbackStatus: options.status };
    if (options.feedbackAt) body.feedbackAt = options.feedbackAt;
    const endpoint = resolveServiceUrl(baseUrl, `/cli/coach-observations/${encodeURIComponent(options.id)}/feedback`);
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionState.session?.auth?.accessToken ?? ''}`
      },
      body: JSON.stringify(body)
    });

    if (response.status === 401) throw authenticationFailedError();
    if (response.status === 403) await throwForbiddenResponse(response, sessionState, 'coach-observations-feedback');
    if (response.status === 404) {
      const error = new Error(`Coach observation not found: ${options.id}`);
      error.code = 'REMOTE_NOT_FOUND';
      throw error;
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw remoteHttpResponseError(payload, response, 'coach-observations-feedback');
    }
    return response.json();
  },

  'ask': async (options, sessionState) => {
    const baseUrl = sessionState.session?.transport?.baseUrl;
    if (!baseUrl) throw notImplementedError();
    return executeAppAsk(options, {
      baseUrl,
      accessToken: sessionState.session?.auth?.accessToken ?? '',
      sessionState
    });
  }
};

export function createRemoteTransport(sessionState, transportOptions = {}) {
  const auth = sessionState.session?.auth ?? {};
  const credential = {
    source: transportOptions.credentialSource ?? auth.source ?? 'session',
    type: auth.type ?? (auth.accessToken ? 'session' : null),
    access: auth.access ?? null,
    expiresAt: auth.expiresAt ?? null,
    canRefresh: Boolean(auth.accessToken && auth.type !== 'agent-token' && sessionState.session?.transport?.baseUrl)
  };
  return {
    kind: 'remote',
    account: sessionState.session?.account ?? null,
    credential,
    bootstrap: Boolean(sessionState.session?.transport?.fixturePath || sessionState.session?.transport?.baseUrl),
    source: sessionState.session?.transport?.baseUrl
      ? 'http'
      : sessionState.session?.transport?.fixturePath
        ? 'fixture'
        : 'unconfigured',
    baseUrl: sessionState.session?.transport?.baseUrl ?? null,
    contractVersion: sessionState.session?.transport?.contractVersion ?? null,
    capabilities: sessionState.session?.transport?.capabilities ?? null,
    fixturePath: sessionState.session?.transport?.fixturePath ?? null,
    contractUnchecked: Boolean(sessionState.session?.transport?.uncheckedContract),
    async executeReadCommand(normalizedCommand, options = {}) {
      if (transportOptions.expired) {
        throw expiredSessionError();
      }
      await ensureCompatibleRemoteContract(sessionState, transportOptions);

      const handler = remoteCommandHandlers[normalizedCommand];
      if (!handler) {
        const error = new Error(`Unknown remote read command: ${normalizedCommand}`);
        error.code = 'UNKNOWN_REMOTE_COMMAND';
        throw error;
      }

      return handler(options, sessionState, normalizedCommand);
    },
    async executeCoachReadTool(toolName, input = {}) {
      if (transportOptions.expired) {
        throw expiredSessionError();
      }
      await ensureCompatibleRemoteContract(sessionState, transportOptions);

      return executeRemoteCoachReadTool(toolName, input, sessionState);
    },
    async planAskInteraction(input = {}) {
      if (transportOptions.expired) {
        throw expiredSessionError();
      }
      await ensureCompatibleRemoteContract(sessionState, transportOptions);

      return executeRemoteAskPlan(input, sessionState);
    },
    async executeWriteCommand(normalizedCommand, options = {}) {
      if (transportOptions.expired) {
        throw expiredSessionError();
      }
      if (credential.type === 'agent-token' && credential.access === 'read' && writeCommandRequiresWriteScope(normalizedCommand)) {
        throw insufficientScopeError();
      }
      await ensureCompatibleRemoteContract(sessionState, transportOptions);

      const handler = remoteWriteCommandHandlers[normalizedCommand];
      if (!handler) {
        const error = new Error(`Unknown remote write command: ${normalizedCommand}`);
        error.code = 'UNKNOWN_REMOTE_COMMAND';
        throw error;
      }

      return handler(options, sessionState);
    }
  };
}
