import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { accessModel, agentCommandSchema, capabilities, commandSchema, contractVersion, officialCommands, programDraftSchema, proposalSchema, readCommands, subscriptionAccessModel, writeCommands, writeCommandSchema, writePayloadSchemas } from './contract.js';
import {
  bootstrapSessionFromRemoteBaseUrl,
  bootstrapSessionFromRemoteBaseUrlWithAgentToken,
  bootstrapSessionFromRemoteBaseUrlWithDeviceFlow,
  bootstrapSessionFromRemoteBaseUrlWithEmail,
  bootstrapSessionFromSnapshot,
  createRemoteAgentToken,
  fetchRemoteAuthConfig,
  importSessionFile,
  listRemoteAgentTokens,
  revokeRemoteAgentToken
} from './auth.js';
import { clearSessionState, isSessionExpired, readSessionState, resolveConfigDir } from './state.js';
import { createTransport } from './transport.js';
import { formatPretty, formatHelp } from './format.js';
import { printLogo } from './logo.js';
import { runBrowseCli } from './browse.js';
import { ValidationError, validateOptions } from './validate.js';
import { projectFields } from './fields.js';
import { buildWriteRequest, executeAppAsk } from './remote.js';
import { resolveConfiguredBaseUrl } from './service-url.js';

const schemaById = new Map([
  ...commandSchema.map((c) => [c.id, c]),
  ...writeCommandSchema.map((c) => [c.id, c])
]);

function pageAllRecords(payload, commandEntry) {
  if (Array.isArray(payload)) return payload;
  const key = commandEntry?.pageAllKey;
  if (key && Array.isArray(payload?.[key])) return payload[key];
  return [payload];
}

function parseArgs(argv) {
  const commandTokens = [];
  const rest = [];
  let parsingOptions = false;

  for (const token of argv) {
    if (!parsingOptions && !token.startsWith('--')) {
      commandTokens.push(token);
      continue;
    }

    parsingOptions = true;
    rest.push(token);
  }

  const command = commandTokens.join(' ');
  const options = {};

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (!token.startsWith('--')) {
      continue;
    }

    const key = token.slice(2);
    const next = rest[index + 1];
    if (next === undefined || next.startsWith('--')) {
      options[key] = true;
    } else {
      options[key] = next;
      index += 1;
    }
  }

  return { command, options };
}

export async function runCli(argv, stdout, stderr) {
  const { command, options } = parseArgs(argv);
  const normalizedCommand = ({
    ...Object.fromEntries(commandSchema.map((c) => [c.command, c.id])),
    ...Object.fromEntries(writeCommandSchema.map((c) => [c.command, c.id])),
    insights: 'session-insights',
    history: 'exercise-history',
    prs: 'records',
    program: 'program-summary',
    compare: 'planned-vs-actual',
    explain: 'why-did-this-change',
    propose: 'programs-propose',
    proposals: 'programs-proposals',
    dismiss: 'proposal-dismiss',
    browse: 'browse',
    tui: 'browse'
  })[command] ?? command;

  const sessionState = await readSessionState();
  const isAuthenticated = Boolean(sessionState?.session && !isSessionExpired(sessionState.session));

  if (!command || options.help) {
    await printLogo(stdout);
    stdout.write(`${formatHelp({ isAuthenticated, commandEntry: options.help ? schemaById.get(normalizedCommand) : null })}\n`);
    return 0;
  }

  const entry = schemaById.get(normalizedCommand);
  if (entry) {
    const allowed = new Set(['json', 'input', 'base-url', 'help', 'fields', 'page-all', 'dry-run', ...entry.options.map(option => option.name), ...(normalizedCommand === 'exercise-history' ? ['exercise'] : [])]);
    const unknown = Object.keys(options).find(name => !allowed.has(name));
    if (unknown) {
      const error = { error: `Unknown option --${unknown} for ${entry.command}. Run incremnt ${entry.command} --help.`, code: 'UNKNOWN_OPTION', option: unknown };
      if (options.json) stdout.write(`${JSON.stringify(error)}\n`);
      else stderr.write(`${error.error}\n`);
      return 1;
    }
  }

  let transport;
  const isSupportedDryRun = Boolean(options['dry-run'] && schemaById.get(normalizedCommand)?.dryRun);
  const needsTransport = !isSupportedDryRun && !new Set(['contract', 'logout', 'mcp install', 'login']).has(normalizedCommand);
  if (needsTransport) {
    try {
      transport = await createTransport(options, sessionState);
    } catch (error) {
      // `status` is a diagnostic command: if the transport can't be built (e.g. the
      // refresh endpoint is unreachable), still report local session state plus the
      // transport error rather than hard-failing. Other commands fail with exit 1.
      if (normalizedCommand === 'status') {
        stdout.write(`${JSON.stringify({
          contractVersion,
          capabilities,
          mode: null,
          config: {
            dir: resolveConfigDir(),
            sessionPath: sessionState.path
          },
          auth: {
            loggedIn: Boolean(sessionState.session),
            sessionExists: sessionState.exists,
            sessionSchemaVersion: sessionState.session?.version ?? null,
            expired: isSessionExpired(sessionState.session),
            error: sessionState.error,
            account: sessionState.session?.account ?? null,
            credential: null,
            authExpired: isSessionExpired(sessionState.session),
            reauthCommand: 'incremnt login'
          },
          transportError: cliErrorPayload(error)
        }, null, 2)}\n`);
        return 0;
      }
      if (options.json) {
        stdout.write(`${JSON.stringify(cliErrorPayload(error), null, 2)}\n`);
      } else {
        stderr.write(`${error.message}\n`);
      }
      return 1;
    }
  }

  if (normalizedCommand === 'status') {
    stdout.write(`${JSON.stringify({
      contractVersion,
      capabilities,
      mode: transport.kind,
      config: {
        dir: resolveConfigDir(),
        sessionPath: sessionState.path
      },
      auth: {
        loggedIn: Boolean(sessionState.session || transport.credential?.source === 'env'),
        sessionExists: sessionState.exists,
        sessionSchemaVersion: sessionState.session?.version ?? null,
        expired: transport.expired ?? isSessionExpired(sessionState.session),
        error: sessionState.error,
        account: transport.account ?? sessionState.session?.account ?? null,
        credential: transport.kind === 'remote'
          ? {
              source: transport.credential?.source ?? null,
              type: transport.credential?.type ?? null,
              access: transport.credential?.access ?? null,
              expiresAt: transport.credential?.expiresAt ?? null,
              canRefresh: transport.credential?.canRefresh ?? false,
              reauthCommand: transport.credential?.type === 'agent-token'
                ? 'incremnt login --agent-token <token>'
                : 'incremnt login'
            }
          : null,
        authExpired: transport.expired ?? isSessionExpired(sessionState.session),
        reauthCommand: 'incremnt login'
      },
      remote: {
        bootstrap: transport.kind === 'remote' ? transport.bootstrap ?? false : false,
        source: transport.kind === 'remote' ? transport.source ?? null : null,
        baseUrl: transport.kind === 'remote' ? transport.baseUrl ?? null : null,
        contractVersion: transport.kind === 'remote' ? transport.contractVersion ?? null : null,
        capabilities: transport.kind === 'remote' ? transport.capabilities ?? null : null,
        fixturePath: transport.kind === 'remote' ? transport.fixturePath ?? null : null,
        contractUnchecked: transport.kind === 'remote' ? transport.contractUnchecked ?? false : false
      },
      snapshot: {
        source: transport.snapshotSource?.source ?? null,
        path: transport.snapshotSource?.path ?? null
      }
    }, null, 2)}\n`);
    return 0;
  }

  if (normalizedCommand === 'contract') {
    stdout.write(`${JSON.stringify({
      contractVersion,
      binary: 'incremnt',
      capabilities,
      officialCommands,
      schema: commandSchema,
      writeSchema: writeCommandSchema,
      agentSchema: agentCommandSchema,
      accessModel,
      subscriptionAccess: subscriptionAccessModel,
      programDraftSchema,
      writePayloadSchemas,
      proposalSchema
    }, null, 2)}\n`);
    return 0;
  }

  if (normalizedCommand === 'logout') {
    try {
      const result = await clearSessionState();
      stdout.write(`${JSON.stringify({
        ok: true,
        cleared: result.cleared,
        sessionPath: result.path
      }, null, 2)}\n`);
      return 0;
    } catch (error) {
      stderr.write(`${error.message}\n`);
      return 1;
    }
  }

  if (normalizedCommand === 'mcp install') {
    try {
      const mcpBin = resolveMcpBin();
      const installed = [];

      // Claude Desktop
      const desktopPath = claudeDesktopConfigPath();
      let desktopConfig = {};
      try {
        desktopConfig = JSON.parse(await fs.readFile(desktopPath, 'utf8'));
      } catch { /* file doesn't exist yet */ }
      desktopConfig.mcpServers = { ...desktopConfig.mcpServers, incremnt: { command: mcpBin } };
      await fs.mkdir(path.dirname(desktopPath), { recursive: true });
      await fs.writeFile(desktopPath, JSON.stringify(desktopConfig, null, 2) + '\n');
      installed.push(`  Claude Desktop: ${desktopPath}`);

      // Claude Code CLI
      const cliPath = path.join(os.homedir(), '.claude.json');
      let cliConfig = {};
      try {
        cliConfig = JSON.parse(await fs.readFile(cliPath, 'utf8'));
      } catch { /* file doesn't exist yet */ }
      cliConfig.mcpServers = { ...cliConfig.mcpServers, incremnt: { type: 'stdio', command: mcpBin } };
      await fs.writeFile(cliPath, JSON.stringify(cliConfig, null, 2) + '\n');
      installed.push(`  Claude Code:    ${cliPath}`);

      // Codex CLI
      const codexPath = path.join(os.homedir(), '.codex', 'config.toml');
      try {
        let codexConfig = '';
        try {
          codexConfig = await fs.readFile(codexPath, 'utf8');
        } catch { /* file doesn't exist yet */ }
        const block = `[mcp_servers.incremnt]\ncommand = "${mcpBin}"\n`;
        if (!codexConfig.includes('[mcp_servers.incremnt]')) {
          await fs.mkdir(path.dirname(codexPath), { recursive: true });
          await fs.writeFile(codexPath, codexConfig + (codexConfig && !codexConfig.endsWith('\n') ? '\n' : '') + block);
          installed.push(`  Codex CLI:      ${codexPath}`);
        } else {
          installed.push(`  Codex CLI:      ${codexPath} (already registered)`);
        }
      } catch (error) {
        installed.push(`  Codex CLI:      skipped (${error.message})`);
      }

      stdout.write(`Registered incremnt MCP server in:\n${installed.join('\n')}\n\nRestart Claude/Codex for the changes to take effect.\n`);
      return 0;
    } catch (error) {
      stderr.write(`${error.message}\n`);
      return 1;
    }
  }

  if (normalizedCommand === 'login') {
    if (options.snapshot) {
      try {
        const result = await bootstrapSessionFromSnapshot(options.snapshot);
        stdout.write(`${JSON.stringify({
          ok: true,
          sessionPath: result.path,
          account: result.session.account,
          transport: result.session.transport
        }, null, 2)}\n`);
        return 0;
      } catch (error) {
        stderr.write(`${error.message}\n`);
        return 1;
      }
    }

    if (options['session-file']) {
      try {
        const result = await importSessionFile(options['session-file']);
        stdout.write(`${JSON.stringify({
          ok: true,
          sessionPath: result.path,
          account: result.session.account
        }, null, 2)}\n`);
        return 0;
      } catch (error) {
        stderr.write(`${error.message}\n`);
        return 1;
      }
    }

    const loginBaseUrl = resolveLoginBaseUrl(options, sessionState);

    if (loginBaseUrl) {
      if (options['agent-token']) {
        try {
          const result = await bootstrapSessionFromRemoteBaseUrlWithAgentToken(loginBaseUrl, options['agent-token']);
          stdout.write(`${JSON.stringify({
            ok: true,
            sessionPath: result.path,
            account: result.session.account,
            credential: result.session.auth ? {
              type: result.session.auth.type ?? null,
              access: result.session.auth.access ?? null
            } : null,
            remoteContractVersion: result.session.transport?.contractVersion ?? null,
            transport: result.session.transport
          }, null, 2)}\n`);
          return 0;
        } catch (error) {
          stderr.write(`${error.message}\n`);
          return 1;
        }
      }

      if (options.token && options.email) {
        stderr.write('Pass either --token or --email with --base-url, not both\n');
        return 1;
      }

      if (!options.token && !options.email) {
        try {
          const authConfig = await fetchRemoteAuthConfig(loginBaseUrl);
          const result = await bootstrapSessionFromRemoteBaseUrlWithDeviceFlow(loginBaseUrl, {
            authConfig,
            onChallenge: async (challenge, auth) => {
              const baseUrlNormalized = loginBaseUrl.replace(/\/$/, '');
              const userCodeParam = encodeURIComponent(challenge.userCode);
              const providers = configuredAuthProviders(auth);

              // Skip the approval form and go straight to the provider when there's exactly one
              let verificationUrl;
              if (!challenge.providerSelectionRequired && providers.length === 1 && auth?.providers?.apple?.configured) {
                verificationUrl = `${baseUrlNormalized}/auth/apple/start?userCode=${userCodeParam}`;
              } else if (!challenge.providerSelectionRequired && providers.length === 1 && auth?.providers?.google?.configured) {
                verificationUrl = `${baseUrlNormalized}/auth/google/start?userCode=${userCodeParam}`;
              } else {
                const path = challenge.verificationUri ?? '/auth/device/approve';
                if (!/^\/[a-zA-Z0-9\-._~/]+$/.test(path)) {
                  throw new Error(`Server returned an invalid verificationUri: ${path}`);
                }
                verificationUrl = `${baseUrlNormalized}${path}?userCode=${userCodeParam}`;
              }

              stderr.write('Signing in...\n');
              const headless = isHeadlessLoginEnvironment(options);
              const opened = headless ? false : await maybeOpenBrowser(verificationUrl);
              if (opened) {
                stderr.write('Opened your browser to sign in.\n');
              } else {
                stderr.write(`Open this URL on any device to sign in: ${verificationUrl}\n`);
                if (headless) {
                  stderr.write('Browser launch is disabled in SSH/headless environments. Pass --no-browser explicitly or set INCREMNT_DISABLE_BROWSER=1 to silence this.\n');
                }
              }
              stderr.write(`If asked, your verification code is: ${challenge.userCode}\n`);
              if (challenge.providerSelectionRequired) {
                stderr.write("Choose Apple, Google or email on the sign-in page.\n");
              } else if (providers.length > 1) {
                stderr.write(`Continue with one of: ${providers.join(', ')}.\n`);
              } else if (providers.length === 0) {
                stderr.write('If you are using the local dev sync service, run its approve-device helper with that code.\n');
              }
            }
          });
          stdout.write(`${JSON.stringify({
            ok: true,
            sessionPath: result.path,
            account: result.session.account,
            remoteContractVersion: result.session.transport?.contractVersion ?? null,
            transport: result.session.transport
          }, null, 2)}\n`);
          return 0;
        } catch (error) {
          stderr.write(`${error.message}\n`);
          return 1;
        }
      }

      if (options.email) {
        try {
          const result = await bootstrapSessionFromRemoteBaseUrlWithEmail(loginBaseUrl, options.email, options['user-id']);
          stdout.write(`${JSON.stringify({
            ok: true,
            sessionPath: result.path,
            account: result.session.account,
            remoteContractVersion: result.session.transport?.contractVersion ?? null,
            transport: result.session.transport
          }, null, 2)}\n`);
          return 0;
        } catch (error) {
          stderr.write(`${error.message}\n`);
          return 1;
        }
      }

      try {
        const result = await bootstrapSessionFromRemoteBaseUrl(loginBaseUrl, options.token);
        stdout.write(`${JSON.stringify({
          ok: true,
          sessionPath: result.path,
          account: result.session.account,
          remoteContractVersion: result.session.transport?.contractVersion ?? null,
          transport: result.session.transport
        }, null, 2)}\n`);
        return 0;
      } catch (error) {
        stderr.write(`${error.message}\n`);
        return 1;
      }
    }

    // loginBaseUrl always resolves (falls back to DEFAULT_BASE_URL) so this is unreachable
    // unless INCREMNT_BASE_URL is explicitly set to empty string to disable the default
    stderr.write('Pass --snapshot or --session-file, or run incremnt login to sign in.\n');
    return 1;
  }

  if (normalizedCommand === 'agents create' || normalizedCommand === 'agents list' || normalizedCommand === 'agents revoke') {
    const currentSessionState = await readSessionState();
    const currentSession = currentSessionState.session ?? sessionState.session;
    const baseUrl = options['base-url'] ?? currentSession?.transport?.baseUrl ?? null;
    const bearerToken = currentSession?.auth?.type === 'agent-token'
      ? null
      : currentSession?.auth?.accessToken;

    if (!baseUrl || !bearerToken) {
      const message = 'Agent token management requires a human login. Run incremnt login first.';
      if (options.json) {
        stdout.write(`${JSON.stringify({ error: message, code: 'REMOTE_AUTH_REQUIRED', reauthCommand: 'incremnt login' }, null, 2)}\n`);
      } else {
        stderr.write(`${message}\n`);
      }
      return 1;
    }

    try {
      if (normalizedCommand === 'agents create') {
        const name = typeof options.name === 'string' ? options.name.trim() : '';
        if (!name) {
          throw Object.assign(new Error('--name is required for agents create.'), { code: 'MISSING_OPTION' });
        }
        const access = options.access ?? 'read';
        const expiresDays = options['expires-days'] ?? 90;
        const payload = await createRemoteAgentToken(baseUrl, bearerToken, {
          name,
          access,
          expiresDays
        });
        let stored = null;
        let warning = null;
        if (options.store) {
          try {
            const storedSession = await bootstrapSessionFromRemoteBaseUrlWithAgentToken(baseUrl, payload.agentToken.token, {
              access: payload.agentToken.access,
              expiresAt: payload.agentToken.expiresAt ?? null
            });
            stored = {
              ok: true,
              sessionPath: storedSession.path,
              credential: {
                type: storedSession.session.auth?.type ?? null,
                access: storedSession.session.auth?.access ?? null
              }
            };
            // --store replaces the active CLI session with this agent token. The
            // human login that authorised this command is now gone; flag it so the
            // caller isn't silently demoted (token management needs a human login).
            warning = 'The active CLI session is now this agent token. Run `incremnt login` to restore your human session (required for agent token management).';
          } catch (error) {
            stored = {
              ok: false,
              error: error?.message ?? String(error),
              code: error?.code ?? null
            };
            // The token was minted server-side and is shown once below. Do NOT fail
            // the command — a non-zero exit invites callers to discard stdout and
            // retry, orphaning a live token. Surface the salvage instruction instead.
            warning = 'Token was created but could not be stored locally. Capture agentToken.token now — it cannot be retrieved again — and set INCREMNT_AGENT_TOKEN manually.';
          }
        }
        stdout.write(`${JSON.stringify({
          ...payload,
          tokenIssued: true,
          ...(options.store ? { persisted: Boolean(stored?.ok) } : {}),
          stored,
          ...(warning ? { warning } : {})
        }, null, 2)}\n`);
        // Exit 0: the primary operation (minting the token) succeeded regardless of
        // local persistence. Persistence failures are reported via `persisted`/`warning`.
        return 0;
      }

      if (normalizedCommand === 'agents list') {
        const payload = await listRemoteAgentTokens(baseUrl, bearerToken);
        stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
        return 0;
      }

      const id = typeof options.id === 'string' ? options.id.trim() : '';
      if (!id) {
        throw Object.assign(new Error('--id is required for agents revoke.'), { code: 'MISSING_OPTION' });
      }
      const payload = await revokeRemoteAgentToken(baseUrl, bearerToken, id);
      stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      return 0;
    } catch (error) {
      if (options.json) {
        stdout.write(`${JSON.stringify(cliErrorPayload(error), null, 2)}\n`);
      } else {
        stderr.write(`${error.message}\n`);
      }
      return 1;
    }
  }

  if (normalizedCommand === 'browse') {
    if (!(stdout.isTTY ?? false) || !(process.stdin.isTTY ?? false)) {
      stderr.write('browse requires an interactive TTY.\n');
      return 1;
    }

    return runBrowseCli({ transport, stdout, stderr, options });
  }

  const wantJson = options.json || !(stdout.isTTY ?? false);
  const explicitJson = Boolean(options.json);

  // Reject --dry-run on any command that doesn't declare dryRun support
  // (reads, unknown commands, and writes without dryRun: true). Without this
  // guard, --dry-run is silently dropped and the underlying command runs.
  if (options['dry-run'] && !schemaById.get(normalizedCommand)?.dryRun) {
    const cmdLabel = schemaById.get(normalizedCommand)?.command ?? command ?? normalizedCommand;
    const message = `--dry-run is not supported for ${cmdLabel}.`;
    if (explicitJson) {
      stdout.write(`${JSON.stringify({ error: message, code: 'UNSUPPORTED_DRY_RUN' }, null, 2)}\n`);
    } else {
      stderr.write(`${message}\n`);
    }
    return 1;
  }

  if (writeCommands.has(normalizedCommand)) {
    let validated;
    try {
      validated = validateOptions(schemaById.get(normalizedCommand), options);
    } catch (error) {
      if (error instanceof ValidationError) {
        if (explicitJson) {
          stdout.write(`${JSON.stringify({ error: error.message, code: error.code, option: error.option }, null, 2)}\n`);
        } else {
          stderr.write(`${error.message}\n`);
        }
        return 1;
      }
      throw error;
    }

    const cmdEntry = schemaById.get(normalizedCommand);
    if (options['dry-run']) {
      // Outer guard already verified cmdEntry.dryRun is true here.
      try {
        const request = await buildWriteRequest(normalizedCommand, validated, sessionState);
        stdout.write(`${JSON.stringify({
          dryRun: true,
          command: cmdEntry.command,
          request
        }, null, 2)}\n`);
        return 0;
      } catch (error) {
        if (explicitJson) {
          stdout.write(`${JSON.stringify(cliErrorPayload(error), null, 2)}\n`);
        } else {
          stderr.write(`${error.message}\n`);
        }
        return 1;
      }
    }

    try {
      // Signed-out onboarding turns need no session, so they skip the transport.
      const payload = normalizedCommand === 'ask' && validated.public
        ? await executeAppAsk(validated, { baseUrl: resolveConfiguredBaseUrl(options, sessionState.session) })
        : await transport.executeWriteCommand(normalizedCommand, validated);
      if (wantJson) {
        stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      } else {
        const pretty = formatPretty(normalizedCommand, payload);
        stdout.write(`${pretty ?? JSON.stringify(payload, null, 2)}\n`);
      }

      return 0;
    } catch (error) {
      if (explicitJson) {
        stdout.write(`${JSON.stringify(cliErrorPayload(error), null, 2)}\n`);
      } else {
        stderr.write(`${error.message}\n`);
      }

      return 1;
    }
  }

  if (!readCommands.has(normalizedCommand)) {
    const message = `Unknown command: ${command}`;
    if (explicitJson) {
      stdout.write(`${JSON.stringify({ error: message, code: 'UNKNOWN_COMMAND' }, null, 2)}\n`);
    } else {
      stderr.write(`${message}\n`);
    }

    return 1;
  }

  let validatedRead;
  try {
    validatedRead = validateOptions(schemaById.get(normalizedCommand), options);
  } catch (error) {
    if (error instanceof ValidationError) {
      if (explicitJson) {
        stdout.write(`${JSON.stringify({ error: error.message, code: error.code, option: error.option }, null, 2)}\n`);
      } else {
        stderr.write(`${error.message}\n`);
      }
      return 1;
    }
    throw error;
  }

  const readCmdEntry = schemaById.get(normalizedCommand);

  if (options.fields !== undefined && !readCmdEntry?.supportsFields) {
    const message = `--fields is not supported for ${readCmdEntry?.command ?? normalizedCommand}.`;
    if (explicitJson) {
      stdout.write(`${JSON.stringify({ error: message, code: 'UNSUPPORTED_FIELDS' }, null, 2)}\n`);
    } else {
      stderr.write(`${message}\n`);
    }
    return 1;
  }

  if (options['page-all'] && !readCmdEntry?.supportsPageAll) {
    const message = `--page-all is not supported for ${readCmdEntry?.command ?? normalizedCommand}.`;
    if (explicitJson) {
      stdout.write(`${JSON.stringify({ error: message, code: 'UNSUPPORTED_PAGE_ALL' }, null, 2)}\n`);
    } else {
      stderr.write(`${message}\n`);
    }
    return 1;
  }

  try {
    const payload = await transport.executeReadCommand(normalizedCommand, validatedRead);
    const projected = options.fields !== undefined ? projectFields(payload, options.fields) : payload;

    if (options['page-all'] && readCmdEntry?.supportsPageAll) {
      for (const record of pageAllRecords(projected, readCmdEntry)) {
        stdout.write(`${JSON.stringify(record)}\n`);
      }
      return 0;
    }

    if (wantJson) {
      stdout.write(`${JSON.stringify(projected, null, 2)}\n`);
    } else {
      const pretty = formatPretty(normalizedCommand, projected);
      stdout.write(`${pretty ?? JSON.stringify(projected, null, 2)}\n`);
    }

    return 0;
  } catch (error) {
    if (explicitJson) {
      stdout.write(`${JSON.stringify(cliErrorPayload(error), null, 2)}\n`);
    } else {
      stderr.write(`${error.message}\n`);
    }

    return 1;
  }
}

function resolveLoginBaseUrl(options, sessionState) {
  return resolveConfiguredBaseUrl(options, sessionState.session);
}

export function cliErrorPayload(error) {
  const code = error?.code ?? null;
  const isSubscriptionError = code === 'SUBSCRIPTION_REQUIRED'
    || code === 'SUBSCRIPTION_STATUS_UNAVAILABLE';
  return {
    error: error?.message ?? String(error),
    code,
    ...(code === 'SESSION_EXPIRED' ? { authExpired: true, reauthCommand: 'incremnt login' } : {}),
    ...(code === 'REMOTE_AUTH_ERROR' ? { reauthCommand: 'incremnt login' } : {}),
    ...(code === 'SNAPSHOT_NOT_FOUND' ? { reauthCommand: 'incremnt login' } : {}),
    ...(code === 'INSUFFICIENT_SCOPE' ? {
      requiredAccess: error?.requiredAccess ?? 'write',
      requiresHuman: error?.requiresHuman ?? true,
      remedy: error?.remedy ?? 'A write-capable agent token is required. Minting one needs a human login: run `incremnt login`, then `incremnt agents create --access write`.'
    } : {}),
    ...(isSubscriptionError ? {
      requiresHuman: error?.requiresHuman ?? code === 'SUBSCRIPTION_REQUIRED',
      retryable: error?.retryable ?? code === 'SUBSCRIPTION_STATUS_UNAVAILABLE',
      capability: error?.capability ?? null,
      remedy: error?.remedy ?? (
        code === 'SUBSCRIPTION_REQUIRED'
          ? 'Open INCREMNT on iPhone to subscribe or restore purchases.'
          : 'Retry after subscription status becomes available.'
      )
    } : {})
  };
}

function isHeadlessLoginEnvironment(options) {
  if (options['no-browser']) return true;
  if (process.env.INCREMNT_DISABLE_BROWSER === '1') return true;
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY || process.env.SSH_CLIENT) return true;
  return false;
}

async function maybeOpenBrowser(url) {
  if (process.env.INCREMNT_DISABLE_BROWSER === '1') {
    return false;
  }

  if (process.env.INCREMNT_BROWSER_CAPTURE_FILE) {
    await fs.writeFile(process.env.INCREMNT_BROWSER_CAPTURE_FILE, url);
    return true;
  }

  const command = browserCommandForPlatform();
  if (!command) {
    return false;
  }

  try {
    const child = spawn(command.bin, [...command.args, url], {
      stdio: 'ignore',
      detached: true
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function browserCommandForPlatform() {
  if (process.platform === 'darwin') {
    return { bin: 'open', args: [] };
  }

  if (process.platform === 'linux') {
    return { bin: 'xdg-open', args: [] };
  }

  if (process.platform === 'win32') {
    return { bin: 'cmd', args: ['/c', 'start', ''] };
  }

  return null;
}

function claudeDesktopConfigPath() {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
  }
  return path.join(os.homedir(), '.config', 'Claude', 'claude_desktop_config.json');
}

function resolveMcpBin() {
  try {
    return execFileSync('which', ['incremnt-mcp'], { encoding: 'utf8' }).trim();
  } catch {
    // fall back to sibling binary next to the current incremnt binary
    const dir = path.dirname(process.argv[1]);
    return path.join(dir, 'incremnt-mcp');
  }
}

function configuredAuthProviders(auth) {
  const providers = auth?.providers ?? {};
  const labels = [];

  if (providers.apple?.configured) {
    labels.push('Apple');
  }

  if (providers.google?.configured) {
    labels.push('Google');
  }

  return labels;
}
