# mcp-config-tools

Check an MCP server config before you paste it into your app, or rewrite it for a different app. No dependencies, nothing sent anywhere.

This is the code behind two free browser tools on [MCP Shelf](https://mcpshelf.co): the [MCP config validator](https://mcpshelf.co/tools/mcp-config-validator) and the [MCP config converter](https://mcpshelf.co/tools/mcp-config-converter). Use those if you just want to paste and go; use this repo to run the same checks in a terminal, a script or CI.

## What it reads

Any of these, in a file or on stdin:

- JSON with `mcpServers` (Claude Desktop, Cursor, Claude Code's `.mcp.json` and most other apps)
- VS Code `mcp.json` (`servers`, comments and trailing commas allowed)
- Windsurf `mcp_config.json` (`serverUrl`)
- Codex `config.toml` (`[mcp_servers.*]`)
- a `claude mcp add`, `codex mcp add` or `code --add-mcp` line
- a bare command such as `npx -y some-mcp-server`, or a server URL

## What it checks

Errors, warnings and tips for the app you name: broken JSON, curly quotes, duplicate keys, URLs in apps that only run local commands, the wrong top-level key for the app, placeholders like `<your-token>` left in `env`, real-looking secret keys, `npx` without `-y`, and more. Each finding says how to fix it.

## Use it

Needs Node.js 22.18 or newer (it runs the TypeScript directly).

```bash
git clone <this repo> && cd mcp-config-tools

# check a config for one app (exit code 1 when there is an error)
node src/cli.ts validate ~/Library/Application\ Support/Claude/claude_desktop_config.json --for claude-desktop

# rewrite a config for another app
node src/cli.ts convert .cursor/mcp.json --to codex

# stdin works too
echo 'claude mcp add --transport http docs https://example.com/mcp' | node src/cli.ts convert - --to vs-code
```

Apps for `--for`: `claude-desktop`, `cursor`, `vs-code`, `windsurf`, `codex`, `claude-code`.
Apps for `--to`: `claude-code`, `cursor`, `claude-desktop`, `vs-code`, `codex`, `windsurf`, `chatgpt`.

As a library:

```ts
import { validateConfig, parseAnyConfig, convertFor } from './src/configTools.ts';

const { findings } = validateConfig(text, 'cursor');
const out = convertFor(parseAnyConfig(text).servers, 'codex');
```

## Tests

```bash
npm install   # only TypeScript, for the type check
npm test
npm run typecheck
```

## Finding a server to put in the config

[MCP Shelf](https://mcpshelf.co) is a hand-picked list of MCP servers with install steps checked against each project's README, and a ready-made config for every app above.

## License

MIT
