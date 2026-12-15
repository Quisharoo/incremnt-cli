# incremnt

A CLI and MCP server for working with INCREMNT training data.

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
