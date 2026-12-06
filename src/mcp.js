#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { commandSchema, writeCommands, writeCommandSchema } from './contract.js';
import { listCoachReadTools } from './queries/coach-read-tools.js';
import { readSessionState } from './state.js';
import { createTransport } from './transport.js';
import { ValidationError, validateOptions } from './validate.js';
import { projectFields } from './fields.js';
import { buildWriteRequest, executeAppAsk } from './remote.js';
import { resolveConfiguredBaseUrl } from './service-url.js';
import { zodShapeFromJsonSchema } from './mcp-schema.js';

const globalScope = Function('return this')();

function commandShape(cmd) {
  const shape = {};

  for (const opt of cmd.options) {
    let field = opt.type === 'number' ? z.number() : opt.type === 'boolean' ? z.boolean() : z.string();
    if (!opt.required) field = field.optional();
    field = field.describe(opt.description);
    shape[opt.name] = field;
  }

  if (cmd.supportsFields) {
    shape.fields = z.string().optional().describe('Comma-separated top-level keys to keep in the response. Cuts payload size for context-bound agents.');
  }

  if (cmd.dryRun) {
    shape['dry-run'] = z.boolean().optional().describe('Preview the request without sending. Returns { dryRun: true, command, request }.');
  }

  return shape;
}

function mcpError(error, overrides = {}) {
  const code = overrides.code ?? error?.code ?? null;
  const message = overrides.message ?? (error && error.message ? error.message : String(error));
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        error: message,
        code,
        ...(code === 'SESSION_EXPIRED' ? { authExpired: true, reauthCommand: 'incremnt login' } : {}),
        ...(code === 'SNAPSHOT_NOT_FOUND' ? { reauthCommand: 'incremnt login' } : {}),
        ...(code === 'INSUFFICIENT_SCOPE' ? {
          requiredAccess: error?.requiredAccess ?? 'write',
          requiresHuman: error?.requiresHuman ?? true,
          remedy: error?.remedy ?? 'A write-capable agent token is required. Minting one needs a human login: run `incremnt login`, then `incremnt agents create --access write`.'
        } : {}),
        ...(code === 'SUBSCRIPTION_REQUIRED' ? {
          requiresHuman: true,
          retryable: false,
          capability: error?.capability ?? null,
          remedy: 'Open INCREMNT on iPhone to subscribe or restore purchases. Agents cannot complete App Store actions.'
        } : {}),
        ...(code === 'SUBSCRIPTION_STATUS_UNAVAILABLE' ? {
          requiresHuman: false,
          retryable: true,
          capability: error?.capability ?? null,
          remedy: 'Retry after subscription status becomes available; do not start an Apple purchase flow.'
        } : {})
      }, null, 2)
    }],
    isError: true
  };
}

function expiredMcpError() {
  return mcpError(new Error('Session expired. Run `incremnt login` to re-authenticate.'), {
    code: 'SESSION_EXPIRED'
  });
}

export function registerMcpTools(server, {
  readSessionStateFn = readSessionState,
  createTransportFn = createTransport
} = {}) {
  for (const cmd of [...commandSchema, ...writeCommandSchema].filter((entry) => entry.mcp !== false)) {
    const description = cmd.agentNotes
      ? `${cmd.description}\n\nNotes for agents:\n${cmd.agentNotes}`
      : cmd.description;
    server.tool(cmd.id, description, commandShape(cmd), async (args, extra) => {
      try {
        // Reject --dry-run on tools that don't support it. Zod strips unknown
        // fields silently, so without this guard a caller passing dry-run on
        // an unsupported tool would execute the real mutation. Check the raw
        // request when available; fall back to args.
        const rawDryRun = extra?.request?.params?.arguments?.['dry-run'] ?? args?.['dry-run'];
        if (rawDryRun && !cmd.dryRun) {
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({ error: `--dry-run is not supported for ${cmd.command}.`, code: 'UNSUPPORTED_DRY_RUN' }, null, 2)
            }],
            isError: true
          };
        }

        let validated;
        try {
          validated = validateOptions(cmd, args);
        } catch (error) {
          if (error instanceof ValidationError) {
            return {
              content: [{
                type: 'text',
                text: JSON.stringify({ error: error.message, code: error.code, option: error.option }, null, 2)
              }],
              isError: true
            };
          }
          throw error;
        }

        const sessionState = await readSessionStateFn();
        if (cmd.dryRun && validated['dry-run']) {
          const request = await buildWriteRequest(cmd.id, validated, sessionState);
          return {
            content: [{ type: 'text', text: JSON.stringify({ dryRun: true, command: cmd.command, request }, null, 2) }]
          };
        }
        if (cmd.id === 'ask' && validated.public) {
          // Signed-out onboarding turns need no session or transport.
          const result = await executeAppAsk(validated, { baseUrl: resolveConfiguredBaseUrl({}, sessionState.session) });
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        }
        const transport = await createTransportFn({}, sessionState);

        if (transport.expired) {
          return expiredMcpError();
        }

        const result = writeCommands.has(cmd.id)
          ? await transport.executeWriteCommand(cmd.id, validated)
          : await transport.executeReadCommand(cmd.id, validated);

        const projected = cmd.supportsFields && validated.fields !== undefined
          ? projectFields(result, validated.fields)
          : result;

        return {
          content: [{ type: 'text', text: JSON.stringify(projected, null, 2) }]
        };
      } catch (error) {
        const message = error && error.message ? error.message : String(error);

        if (error && error.code === 'SNAPSHOT_NOT_FOUND') {
          return mcpError(error, {
            message: 'Not logged in. Run `incremnt login` first.'
          });
        }

        return mcpError(error, { message });
      }
    });
  }

  server.tool(
    'plan_ask_interaction',
    'Plan an Ask Coach interaction without generating an AI answer. Returns typed intent, selected evidence, provenance, missing-data flags, and rendered prompt context. Read-only.',
    {
      question: z.string().describe('Ask Coach question to classify and plan.'),
      conversationId: z.string().optional().describe('Optional conversation id used for remote planning context.'),
      history: z.array(z.record(z.string(), z.any())).optional().describe('Optional sanitized chat history with role/content entries.'),
      exclude: z.string().optional().describe('Comma-separated AI privacy exclusions, matching /cli/ask.'),
      coachObservation: z.record(z.string(), z.any()).optional().describe('Optional Coach observation follow-up payload.')
    },
    async (args) => {
      try {
        const sessionState = await readSessionStateFn();
        const transport = await createTransportFn({}, sessionState);

        if (transport.expired) {
          return expiredMcpError();
        }
        if (typeof transport.planAskInteraction !== 'function') {
          return mcpError(new Error('Ask interaction planning is not available for this transport.'), {
            code: 'REMOTE_NOT_IMPLEMENTED'
          });
        }

        const result = await transport.planAskInteraction(args);
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
        };
      } catch (error) {
        const message = error && error.message ? error.message : String(error);

        if (error && error.code === 'SNAPSHOT_NOT_FOUND') {
          return mcpError(error, {
            message: 'Not logged in. Run `incremnt login` first.'
          });
        }

        return mcpError(error, { message });
      }
    }
  );

  for (const tool of listCoachReadTools()) {
    server.tool(tool.name, tool.description, zodShapeFromJsonSchema(tool.inputSchema), async (args) => {
      try {
        const sessionState = await readSessionStateFn();
        const transport = await createTransportFn({}, sessionState);

        if (transport.expired) {
          return expiredMcpError();
        }

        const result = await transport.executeCoachReadTool(tool.name, args);
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
        };
      } catch (error) {
        const message = error && error.message ? error.message : String(error);

        if (error && error.code === 'SNAPSHOT_NOT_FOUND') {
          return mcpError(error, {
            message: 'Not logged in. Run `incremnt login` first.'
          });
        }

        return mcpError(error, { message });
      }
    });
  }

  return server;
}

export function createMcpServer(deps) {
  const server = new McpServer({
    name: 'incremnt',
    version: '0.1.0'
  });

  return registerMcpTools(server, deps);
}

export function createSandboxServer() {
  const sandboxTransport = {
    expired: false,
    executeReadCommand: async (commandId) => ({
      commandId,
      sandbox: true,
      ok: true
    }),
    executeCoachReadTool: async (toolName) => ({
      toolName,
      sandbox: true,
      ok: true
    }),
    planAskInteraction: async (args) => ({
      contextBundle: {
        intent: { route: 'general', confidence: 0.72 },
        renderedContext: `Sandbox Ask plan for: ${args?.question ?? ''}`
      },
      sandbox: true,
      ok: true
    }),
    executeWriteCommand: async (commandId) => ({
      commandId,
      sandbox: true,
      ok: true
    })
  };

  return createMcpServer({
    readSessionStateFn: async () => ({}),
    createTransportFn: async () => sandboxTransport
  });
}

async function main() {
  const transport = new StdioServerTransport();
  const server = createMcpServer();
  await server.connect(transport);
}

const isDirectInvocation = process.argv[1]
  && (
    (typeof globalScope.__filename !== 'undefined' && fs.realpathSync(path.resolve(process.argv[1])) === globalScope.__filename)
    || (typeof globalScope.__filename === 'undefined' && fs.realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url))
  );

if (isDirectInvocation) {
  void main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
