# incremnt cli

Command-line tool and MCP server for reading your INCREMNT strength training data from a terminal or an AI assistant.

## Use

With Node.js 22 or later, sign in and list your five most recent workouts.

```sh
npm install -g incremnt
incremnt login
incremnt sessions list --limit 5
```

For MCP access, run `incremnt mcp install` and restart your assistant.

Run `incremnt --help` for commands and options or `incremnt contract` for the command schema in JSON.

## Test from a checkout

```sh
npm ci
npm test
```

## license

MIT, see [LICENSE](LICENSE).
