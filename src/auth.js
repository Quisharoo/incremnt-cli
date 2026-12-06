import { contractVersion } from './contract.js';
import { writeSessionState } from './state.js';
import { readSnapshot } from './local.js';
import { fetchService as fetch, resolveServiceUrl } from './service-url.js';
import { readJsonFile } from './validate.js';

const AGENT_TOKEN_MANAGEMENT_TIMEOUT_MS = 15_000;

export async function importSessionFile(sessionFilePath) {
  const session = await readJsonFile(sessionFilePath, 'Session file');
  return writeSessionState(session);
}

export async function bootstrapSessionFromSnapshot(snapshotPath) {
  await readSnapshot(snapshotPath);

  return writeSessionState({
    version: 1,
    mode: 'remote',
    account: {
      id: 'bootstrap-user',
      email: null
    },
    auth: {
      accessToken: 'bootstrap-token',
      refreshToken: null,
      expiresAt: '2999-01-01T00:00:00Z'
    },
    transport: {
      fixturePath: snapshotPath
    }
  });
}

export async function bootstrapSessionFromRemoteBaseUrl(baseUrl, token, account = null) {
  const issuedSession = await issueRemoteSession(baseUrl, token);
  const remoteContract = await fetchRemoteContract(baseUrl, issuedSession.session.accessToken);

  return writeSessionState({
    version: 1,
    mode: 'remote',
    account: account ?? issuedSession.account ?? {
      id: 'remote-user',
      email: null
    },
    auth: {
      accessToken: issuedSession.session.accessToken,
      refreshToken: null,
      expiresAt: issuedSession.session.expiresAt
    },
    sync: {
      verifiedAt: new Date().toISOString()
    },
    transport: {
      baseUrl,
      contractVersion: remoteContract.contractVersion,
      capabilities: remoteContract.capabilities ?? null
    }
  });
}

export async function bootstrapSessionFromRemoteBaseUrlWithDeviceFlow(baseUrl, {
  authConfig = null,
  onChallenge = null,
  timeoutMs = 10 * 60 * 1000
} = {}) {
  const challenge = await startDeviceLogin(baseUrl);
  if (onChallenge) {
    await onChallenge(challenge, authConfig);
  }

  const expiresAt = Date.parse(challenge.expiresAt);
  const deadline = Math.min(Date.now() + timeoutMs, Number.isFinite(expiresAt) ? expiresAt : Infinity);
  while (Date.now() < deadline) {
    const result = await pollDeviceLogin(baseUrl, challenge.deviceCode);
    if (result.status === 'approved') {
      const remoteContract = await fetchRemoteContract(baseUrl, result.session.accessToken);
      return writeSessionState({
        version: 1,
        mode: 'remote',
        account: result.account ?? {
          id: 'remote-user',
          email: null
        },
        auth: {
          accessToken: result.session.accessToken,
          refreshToken: null,
          expiresAt: result.session.expiresAt
        },
        sync: {
          verifiedAt: new Date().toISOString()
        },
        transport: {
          baseUrl,
          contractVersion: remoteContract.contractVersion,
          capabilities: remoteContract.capabilities ?? null
        }
      });
    }

    if (result.status !== 'pending') {
      const error = new Error(result.message ?? 'Unable to complete device login.');
      error.code = result.code ?? 'REMOTE_AUTH_ERROR';
      throw error;
    }

    await delay((result.intervalSeconds ?? challenge.intervalSeconds ?? 1) * 1000);
  }

  throw new Error('Timed out waiting for device login approval.');
}

export async function bootstrapSessionFromRemoteBaseUrlWithEmail(baseUrl, email, userId = null) {
  const devLogin = await issueDevLogin(baseUrl, email, userId);
  return bootstrapSessionFromRemoteBaseUrl(baseUrl, devLogin.token, devLogin.account);
}

export async function bootstrapSessionFromRemoteBaseUrlWithAgentToken(baseUrl, agentToken, {
  access = null,
  expiresAt = null
} = {}) {
  const remoteContract = await fetchRemoteContract(baseUrl, agentToken);

  return writeSessionState({
    version: 1,
    mode: 'remote',
    account: null,
    auth: {
      accessToken: agentToken,
      refreshToken: null,
      expiresAt,
      type: 'agent-token',
      access: access === 'write' ? 'write' : access === 'read' ? 'read' : null
    },
    sync: {
      verifiedAt: new Date().toISOString()
    },
    transport: {
      baseUrl,
      contractVersion: remoteContract.contractVersion,
      capabilities: remoteContract.capabilities ?? null
    }
  });
}

export async function fetchRemoteAuthConfig(baseUrl) {
  let response;

  try {
    const url = resolveServiceUrl(baseUrl, '/auth/config');
    response = await fetch(url);
  } catch {
    return null;
  }

  if (response.status === 404) {
    return null;
  }

  if (!response.ok) {
    const payload = await response.json().catch(() => ({ error: null }));
    const error = new Error(payload.error ?? 'Unable to fetch incremnt sync auth config.');
    error.code = 'REMOTE_AUTH_ERROR';
    throw error;
  }

  return response.json();
}

async function startDeviceLogin(baseUrl) {
  let response;

  try {
    const url = resolveServiceUrl(baseUrl, '/auth/device/start');
    response = await fetch(url, {
      method: 'POST'
    });
  } catch {
    const error = new Error('Unable to reach incremnt sync service.');
    error.code = 'REMOTE_HTTP_ERROR';
    throw error;
  }

  if (!response.ok) {
    const payload = await response.json().catch(() => ({ error: null }));
    const error = new Error(payload.error ?? 'Unable to start device login.');
    error.code = 'REMOTE_AUTH_ERROR';
    throw error;
  }

  return response.json();
}

async function pollDeviceLogin(baseUrl, deviceCode) {
  let response;

  try {
    const url = resolveServiceUrl(baseUrl, '/auth/device/poll');
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json'
      },
      body: JSON.stringify({ deviceCode })
    });
  } catch {
    const error = new Error('Unable to reach incremnt sync service.');
    error.code = 'REMOTE_HTTP_ERROR';
    throw error;
  }

  if (response.status === 202) {
    const payload = await response.json();
    return {
      status: 'pending',
      intervalSeconds: payload.intervalSeconds ?? 1
    };
  }

  if (response.status === 410) {
    return {
      status: 'failed',
      code: 'REMOTE_AUTH_EXPIRED',
      message: 'Device login expired. Run incremnt login again.'
    };
  }

  if (!response.ok) {
    const payload = await response.json().catch(() => ({ error: null }));
    return {
      status: 'failed',
      code: 'REMOTE_AUTH_ERROR',
      message: payload.error ?? 'Unable to complete device login.'
    };
  }

  const payload = await response.json();
  return {
    status: 'approved',
    session: payload.session,
    account: payload.account
  };
}

async function issueRemoteSession(baseUrl, token) {
  let response;

  try {
    const url = resolveServiceUrl(baseUrl, '/auth/session');
    response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`
      }
    });
  } catch {
    const error = new Error('Unable to reach incremnt sync service.');
    error.code = 'REMOTE_HTTP_ERROR';
    throw error;
  }

  if (response.status === 401 || response.status === 403) {
    const error = new Error('Authentication failed. Check your token and run incremnt login again.');
    error.code = 'REMOTE_AUTH_ERROR';
    throw error;
  }

  if (!response.ok) {
    const payload = await response.json().catch(() => ({ error: null }));
    const error = new Error(payload.error ?? 'Unable to issue a remote session.');
    error.code = 'REMOTE_AUTH_ERROR';
    throw error;
  }

  return response.json();
}

export async function fetchRemoteContract(baseUrl, token) {
  // Timeout-guarded: this gates every env-agent-token command and every refresh,
  // so an unreachable/cold service must fail fast rather than hang the caller.
  const response = await fetchWithAuthTimeout(resolveServiceUrl(baseUrl, '/cli/contract'), {
    headers: {
      Authorization: `Bearer ${token}`
    }
  });

  if (response.status === 401 || response.status === 403) {
    const error = new Error('Authentication failed. Check your token and run incremnt login again.');
    error.code = 'REMOTE_AUTH_ERROR';
    throw error;
  }

  if (!response.ok) {
    const error = new Error('Unable to reach incremnt sync service.');
    error.code = 'REMOTE_HTTP_ERROR';
    throw error;
  }

  const payload = await response.json();
  if (payload.contractVersion !== contractVersion) {
    const error = new Error(`Remote incremnt sync service is incompatible with this CLI. Expected contract v${contractVersion}, got v${payload.contractVersion}.`);
    error.code = 'REMOTE_CONTRACT_MISMATCH';
    throw error;
  }

  return payload;
}

export async function refreshRemoteSession(baseUrl, token, previousSession = null) {
  // Timeout-guarded: createTransport awaits this on every expired session, so a
  // hung /auth/refresh must not wedge the CLI or the MCP server.
  const response = await fetchWithAuthTimeout(resolveServiceUrl(baseUrl, '/auth/refresh'), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`
    }
  });

  if (response.status === 401 || response.status === 403) {
    const error = new Error('Session expired. Run incremnt login again.');
    error.code = 'SESSION_EXPIRED';
    throw error;
  }

  if (!response.ok) {
    const payload = await response.json().catch(() => ({ error: null }));
    const error = new Error(payload.error ?? 'Unable to refresh incremnt session.');
    error.code = 'REMOTE_HTTP_ERROR';
    throw error;
  }

  const payload = await response.json().catch(() => null);
  if (!payload?.session?.accessToken) {
    // A malformed 200 (partial deploy, proxy returning HTML-as-JSON) must surface
    // a labelled error, not a raw TypeError on the deref below.
    const error = new Error('Unable to refresh incremnt session: malformed response from sync service.');
    error.code = 'REMOTE_HTTP_ERROR';
    throw error;
  }
  const remoteContract = await fetchRemoteContract(baseUrl, payload.session.accessToken);

  return writeSessionState({
    version: previousSession?.version ?? 1,
    mode: 'remote',
    account: payload.account ?? previousSession?.account ?? null,
    auth: {
      accessToken: payload.session.accessToken,
      refreshToken: previousSession?.auth?.refreshToken ?? null,
      expiresAt: payload.session.expiresAt
    },
    sync: {
      ...(previousSession?.sync ?? {}),
      verifiedAt: new Date().toISOString(),
      refreshedAt: new Date().toISOString()
    },
    transport: {
      ...(previousSession?.transport ?? {}),
      baseUrl,
      contractVersion: remoteContract.contractVersion,
      capabilities: remoteContract.capabilities ?? null
    }
  });
}

export async function refreshRemoteContractMetadata(baseUrl, token, previousSession = null) {
  const remoteContract = await fetchRemoteContract(baseUrl, token);
  const checkedAt = new Date().toISOString();

  return writeSessionState({
    version: previousSession?.version ?? 1,
    mode: 'remote',
    account: previousSession?.account ?? null,
    auth: previousSession?.auth ?? {
      accessToken: token,
      refreshToken: null,
      expiresAt: null
    },
    sync: {
      ...(previousSession?.sync ?? {}),
      contractCheckedAt: checkedAt
    },
    transport: {
      ...(previousSession?.transport ?? {}),
      baseUrl,
      contractVersion: remoteContract.contractVersion,
      capabilities: remoteContract.capabilities ?? null
    }
  });
}

export async function createRemoteAgentToken(baseUrl, bearerToken, {
  name,
  access = 'read',
  expiresDays = 90
} = {}) {
  const response = await fetchWithAuthTimeout(resolveServiceUrl(baseUrl, '/cli/agent-tokens'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      Authorization: `Bearer ${bearerToken}`
    },
    body: JSON.stringify({ name, access, expiresDays })
  });

  return parseAgentTokenResponse(response, 'Unable to create agent token.');
}

export async function listRemoteAgentTokens(baseUrl, bearerToken) {
  const response = await fetchWithAuthTimeout(resolveServiceUrl(baseUrl, '/cli/agent-tokens'), {
    headers: {
      Authorization: `Bearer ${bearerToken}`
    }
  });

  return parseAgentTokenResponse(response, 'Unable to list agent tokens.');
}

export async function revokeRemoteAgentToken(baseUrl, bearerToken, id) {
  const response = await fetchWithAuthTimeout(resolveServiceUrl(baseUrl, `/cli/agent-tokens/${encodeURIComponent(id)}`), {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${bearerToken}`
    }
  });

  return parseAgentTokenResponse(response, 'Unable to revoke agent token.');
}

async function fetchWithAuthTimeout(url, init = {}, timeoutMs = AGENT_TOKEN_MANAGEMENT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal
    });
  } catch (error) {
    const message = error?.name === 'AbortError'
      ? `Timed out reaching incremnt sync service after ${Math.round(timeoutMs / 1000)} seconds.`
      : 'Unable to reach incremnt sync service.';
    const wrapped = new Error(message);
    wrapped.code = 'REMOTE_HTTP_ERROR';
    throw wrapped;
  } finally {
    clearTimeout(timer);
  }
}

async function parseAgentTokenResponse(response, fallbackMessage) {
  if (response.status === 401 || response.status === 403) {
    const error = new Error('Agent token management requires a human login. Run incremnt login again.');
    error.code = 'REMOTE_AUTH_ERROR';
    throw error;
  }

  if (!response.ok) {
    const payload = await response.json().catch(() => ({ error: null }));
    const error = new Error(payload.error ?? fallbackMessage);
    error.code = response.status === 404 ? 'REMOTE_NOT_FOUND' : 'REMOTE_HTTP_ERROR';
    throw error;
  }

  return response.json();
}

async function issueDevLogin(baseUrl, email, userId) {
  let response;

  try {
    const url = resolveServiceUrl(baseUrl, '/auth/dev-login');
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        email,
        userId
      })
    });
  } catch {
    const error = new Error('Unable to reach incremnt sync service.');
    error.code = 'REMOTE_HTTP_ERROR';
    throw error;
  }

  if (!response.ok) {
    const payload = await response.json().catch(() => ({ error: null }));
    const error = new Error(payload.error ?? 'Unable to issue a dev login token.');
    error.code = 'REMOTE_AUTH_ERROR';
    throw error;
  }

  return response.json();
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
