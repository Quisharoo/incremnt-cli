import { readSnapshot, resolveSnapshotSource } from './local.js';
import { createRemoteTransport } from './remote.js';
import { askMissingObservationFollowUpContext, askObservationFollowUpContext, askRoutedContext } from './ask-coach.js';
import { contractVersion } from './contract.js';
import { sanitizeHistory } from './prompt-security.js';
import { executeCoachReadTool, executeReadCommand, shouldKeepCurrentCoachObservation } from './queries.js';
import { isSessionExpired } from './state.js';
import { fetchRemoteContract, refreshRemoteContractMetadata, refreshRemoteSession } from './auth.js';
import { resolveConfiguredBaseUrl } from './service-url.js';

function prefersLocal(options) {
  return Boolean(options.input || process.env.INCREMNT_SNAPSHOT || process.env.ONEMORE_SNAPSHOT);
}

function snapshotNotFoundError() {
  const error = new Error('No snapshot found. Pass --input <file> or set INCREMNT_SNAPSHOT.');
  error.code = 'SNAPSHOT_NOT_FOUND';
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

function createLocalTransport(snapshotSource) {
  return {
    kind: 'local',
    snapshotSource,
    async executeReadCommand(normalizedCommand, options) {
      if (!snapshotSource) {
        throw snapshotNotFoundError();
      }

      const snapshot = await readSnapshot(snapshotSource.path);
      const result = executeReadCommand(snapshot, normalizedCommand, options);

      if (!result.ok) {
        const error = new Error(result.error);
        error.code = 'READ_COMMAND_ERROR';
        throw error;
      }

      return result.payload;
    },
    async executeCoachReadTool(toolName, input = {}) {
      if (!snapshotSource) {
        throw snapshotNotFoundError();
      }

      const snapshot = await readSnapshot(snapshotSource.path);
      return executeCoachReadTool(snapshot, toolName, input);
    },
    async planAskInteraction(input = {}) {
      if (!snapshotSource) {
        throw snapshotNotFoundError();
      }
      assertValidAskPlanQuestion(input.question);

      const snapshot = await readSnapshot(snapshotSource.path);
      const exclude = new Set(String(input.exclude ?? '').split(',').map((item) => item.trim()).filter(Boolean));
      if (input.coachObservation) {
        const observationId = String(input.coachObservation.id ?? '').trim();
        const snapshotObservation = (snapshot.coachObservations ?? [])
          .find((observation) => (
            String(observation?.id ?? '') === observationId &&
            shouldKeepCurrentCoachObservation(observation, { includeOutcomeHistory: true })
          ));
        const routedContext = snapshotObservation
          ? askObservationFollowUpContext(snapshot, input.question, snapshotObservation, {
              exclude,
              intent: input.coachObservation.intent
            })
          : askMissingObservationFollowUpContext(snapshot, input.question, input.coachObservation, {
              exclude,
              intent: input.coachObservation.intent
            });
        return {
          contextBundle: routedContext.contextBundle,
          metadata: routedContext.metadata
        };
      }
      const routedContext = askRoutedContext(snapshot, input.question, {
        exclude,
        history: sanitizeHistory(input.history)
      });
      return {
        contextBundle: routedContext.contextBundle,
        metadata: routedContext.metadata
      };
    },
    async executeWriteCommand() {
      const error = new Error('Write commands require a remote session. Run incremnt login first.');
      error.code = 'WRITE_REQUIRES_REMOTE';
      throw error;
    }
  };
}

export async function createTransport(options, sessionState) {
  if (prefersLocal(options)) {
    const snapshotSource = await resolveSnapshotSource(options.input);
    return createLocalTransport(snapshotSource);
  }

  const envAgentToken = String(process.env.INCREMNT_AGENT_TOKEN ?? '').trim();
  if (envAgentToken) {
    const baseUrl = resolveConfiguredBaseUrl(options, sessionState.session);
    if (baseUrl) {
      return {
        ...createRemoteTransport({
          exists: false,
          path: sessionState.path,
          session: {
            version: 1,
            mode: 'remote',
            account: null,
            auth: {
              accessToken: envAgentToken,
              refreshToken: null,
              expiresAt: null,
              type: 'agent-token',
              source: 'env',
              access: null
            },
            transport: {
              baseUrl,
              contractVersion: null,
              capabilities: null,
              uncheckedContract: true
            }
          }
        }, {
          credentialSource: 'env',
          resolveContract: () => fetchRemoteContract(baseUrl, envAgentToken)
        }),
        expired: false,
        snapshotSource: null
      };
    }
  }

  if (sessionState.session) {
    let session = sessionState.session;
    let expired = isSessionExpired(session);
    const isAgentToken = session.auth?.type === 'agent-token';
    const baseUrl = session.transport?.baseUrl;

    if (expired && !isAgentToken && baseUrl && session.auth?.accessToken) {
      try {
        const refreshed = await refreshRemoteSession(baseUrl, session.auth.accessToken, session);
        session = refreshed.session;
        expired = false;
      } catch (error) {
        if (error?.code === 'SESSION_EXPIRED') {
          expired = true;
        } else {
          throw error;
        }
      }
    }

    if (!options['dry-run'] && !expired && baseUrl && session.auth?.accessToken && Number(session.transport?.contractVersion) !== contractVersion) {
      const refreshed = await refreshRemoteContractMetadata(baseUrl, session.auth.accessToken, session);
      session = refreshed.session;
    }

    return {
      ...createRemoteTransport({
        ...sessionState,
        session
      }, {
        expired,
        credentialSource: session.auth?.source ?? 'session'
      }),
      expired,
      snapshotSource: null
    };
  }

  const snapshotSource = await resolveSnapshotSource(options.input);
  return createLocalTransport(snapshotSource);
}
