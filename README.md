# incremnt cli

Command-line tool and MCP server for reading your INCREMNT strength training data from a terminal or an AI assistant.

## use

You need Node 22 or later and the [INCREMNT iPhone app](https://www.incremnt.app/), where all workout data comes from. Turn on cloud sync in the app (connect with Apple), then:

```sh
npm install -g incremnt
incremnt login                 # opens a browser; add --no-browser over SSH
incremnt mcp install           # registers incremnt-mcp with Claude Desktop, Claude Code and Codex CLI
incremnt sessions list --limit 5
incremnt exercises history --name "Bench Press"
incremnt browse                # interactive terminal browser
```

The package installs two binaries: `incremnt` (the CLI) and `incremnt-mcp` (an MCP server over stdio). Restart your assistant after `mcp install`. Run it again to repair an existing registration.

Under [fnm](https://github.com/Schniz/fnm), `incremnt-mcp` on your PATH is a per-shell path that fnm deletes later, so `mcp install` registers fnm's default alias instead (or the node version your shell uses, if the default alias has no `incremnt`). It writes the `node` next to that bin as the command, because desktop apps do not load fnm's shell setup.

`incremnt --help` lists every command. `incremnt contract` prints the full command and option schema as JSON, and `incremnt status` shows the current mode and sign-in. Output is JSON when stdout is not a terminal; pass `--json` to force it.

### mcp server

To register the server by hand, add it to your MCP config (for Claude Code, `.mcp.json`):

```json
{
  "mcpServers": {
    "incremnt": { "type": "stdio", "command": "incremnt-mcp" }
  }
}
```

It exposes the CLI's commands as tools, plus typed coach read tools defined in `src/queries/coach-read-tools.js`. Write tools need a token with write access; otherwise they return JSON with `code: "INSUFFICIENT_SCOPE"`.

### agent tokens

For cron jobs and headless MCP hosts, mint a named agent token from a signed-in session. Tokens are read-only by default, expire after 90 days and are shown once.

```sh
incremnt agents create --name "morning report"
export INCREMNT_AGENT_TOKEN=incr_agent_...
incremnt sessions list --limit 5      # or run incremnt-mcp

incremnt agents create --name "coach writer" --access write --expires-days 30
incremnt agents list
incremnt agents revoke --id agt_...
```

`INCREMNT_AGENT_TOKEN` takes precedence over the stored session and is never written to disk. `agents create --store` or `login --agent-token <token>` saves a token into the session file instead. Agent tokens cannot manage other agent tokens. Keep them out of source control.

### offline snapshots

To work without the hosted service, sign in from a snapshot exported by the app:

```sh
incremnt login --snapshot ~/Downloads/export.onemore.json
```

`INCREMNT_SNAPSHOT=<file>` or `--input <file>` reads a snapshot for a single command. Write commands always need a hosted session.

### health history

```sh
incremnt health history --metrics body_weight,steps,sleep_duration,active_energy --since 2026-08-01 --until 2026-09-06
```

Omit `--metrics` for every metric, or the dates for the last 30 days; the window is capped at 365 days. Missing days are unknown, not zero, and each metric reports its coverage and freshness. Active energy is not food intake or total expenditure. Resting energy and nutrition (`dietary_energy`, `dietary_protein`, `dietary_fat`, `dietary_carbohydrates`) appear only after you share them in the app's Coach data sources and sync; food logs can be incomplete.

### environment

- `INCREMNT_BASE_URL`: sync service, default `https://incremnt-sync.onrender.com`. Must be HTTPS; plain HTTP is allowed only on loopback.
- `INCREMNT_AGENT_TOKEN`: agent token to use instead of the stored session.
- `INCREMNT_CONFIG_DIR`: where the session file lives.
- `INCREMNT_SNAPSHOT`: local snapshot to read instead of the service.

## how it works

One schema owns the data commands. `commandSchema` and `writeCommandSchema` in `src/contract.js` drive the CLI parser, option validation, `--help`, the `incremnt contract` JSON and the MCP tool list, so a command added there appears everywhere at once and the CLI and MCP server cannot disagree about it. Local commands (`login`, `logout`, `mcp install`, `status`, `contract`, `browse`) are listed once in `localCommandSchema`, which `--help` and `incremnt contract` both read.

Both binaries share one transport (`src/transport.js`) and one session file. It picks a local snapshot when one is given, then an `INCREMNT_AGENT_TOKEN`, then the stored session, refreshing an expired login. Every request to the service goes through `src/service-url.js`, which requires HTTPS and rejects redirects so a token is never sent to another host.

## develop

```sh
npm ci
npm test
```

The tests use a temporary home and config directory, so no sign-in or workout history is needed and your own session and MCP configs are never touched.

- `test/read-commands.test.js` runs the documented read commands against `test/fixtures/snapshot.json`.
- `test/mcp-install.test.js` runs `mcp install` from a fake fnm shell and checks the three config files.
- `test/command-surface.test.js` fails if a command the CLI handles is missing from `--help` or `incremnt contract`.
- `test/training-volume-policy.test.js` pins `src/training-volume-policy.js`, which is generated in the private INCREMNT app repository. This repo cannot check it against its source, so a regenerated copy that changes values must also update `test/fixtures/training-volume-policy.json`, which makes the change visible in review.
- `test/session-date.test.js` guards a date bug: a workout recorded as a Sunday date must still show as Sunday in Los Angeles.

## license

MIT, see [LICENSE](LICENSE).
