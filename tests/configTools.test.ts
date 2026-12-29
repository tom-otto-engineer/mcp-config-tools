import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkClientConfig } from '../src/clientConfig.ts';
import { CONVERT_TARGETS, convertFor, duplicateKeys, guessName, guessTarget, parseAnyConfig, validateConfig } from '../src/configTools.ts';

const desktop = `{
  "mcpServers": {
    "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "<your-token>" } },
    "linear": { "url": "https://mcp.linear.app/mcp" }
  }
}`;

test('reads every input format into the same servers', () => {
  assert.equal(parseAnyConfig(desktop).servers.length, 2);
  assert.equal(parseAnyConfig(desktop).format, 'mcpServers-json');
  const vscode = parseAnyConfig('{ // mine\n "servers": { "pw": { "type": "stdio", "command": "npx", "args": ["@playwright/mcp@latest"], }, } }');
  assert.equal(vscode.format, 'vscode-json');
  assert.deepEqual(vscode.servers[0], { name: 'pw', config: { command: 'npx', args: ['@playwright/mcp@latest'] } });
  const toml = parseAnyConfig('[mcp_servers.docs]\ncommand = "npx"\nargs = [\n  "-y",\n  "mcp-docs"\n]\n\n[mcp_servers.docs.env]\nAPI_KEY = "abc"\n\n[mcp_servers.remote]\nurl = "https://x.dev/mcp"\nhttp_headers = { "Authorization" = "Bearer t" }');
  assert.deepEqual(toml.servers, [
    { name: 'docs', config: { command: 'npx', args: ['-y', 'mcp-docs'], env: { API_KEY: 'abc' } } },
    { name: 'remote', config: { url: 'https://x.dev/mcp', headers: { Authorization: 'Bearer t' } } },
  ]);
  const add = parseAnyConfig('claude mcp add github -e TOKEN=abc -- npx -y @modelcontextprotocol/server-github\nclaude mcp add --transport http linear https://mcp.linear.app/mcp');
  assert.deepEqual(add.servers.map((s) => s.name), ['github', 'linear']);
  assert.deepEqual(add.servers[0].config, { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { TOKEN: 'abc' } });
  assert.deepEqual(parseAnyConfig('codex mcp add ctx --url https://mcp.context7.com/mcp').servers[0], { name: 'ctx', config: { url: 'https://mcp.context7.com/mcp' } });
  assert.equal(parseAnyConfig('npx -y @upstash/context7-mcp').servers[0].name, 'context7');
  assert.equal(parseAnyConfig('https://mcp.notion.com/mcp').servers[0].name, 'notion');
  assert.equal(parseAnyConfig('"github": { "command": "npx", "args": ["-y", "x"] }').servers[0].name, 'github');
  assert.deepEqual(parseAnyConfig('{"command":"npx -y mcp-server-fetch"}').servers[0].config, { command: 'npx', args: ['-y', 'mcp-server-fetch'] });
  assert.ok(parseAnyConfig('hello there').error);
});

test('names from packages and hosts', () => {
  assert.equal(guessName({ command: 'uvx', args: ['mcp-server-fetch'] }), 'fetch');
  assert.equal(guessName({ command: 'docker', args: ['run', '-i', '--rm', 'ghcr.io/github/github-mcp-server'] }), 'github');
  assert.equal(guessName({ url: 'https://api.githubcopilot.com/mcp/' }), 'githubcopilot');
});

test('converted output passes each app\'s own format check', () => {
  const { servers } = parseAnyConfig(desktop);
  for (const client of CONVERT_TARGETS) {
    const out = convertFor(servers, client);
    if (out.output === null) continue;
    for (const piece of [out.output, ...out.separate]) {
      const check = checkClientConfig(client, piece);
      assert.ok(check.ok, `${client}: ${check.problems.join('; ')}\n${piece}`);
    }
  }
  const vs = convertFor(servers, 'vs-code').output!;
  assert.match(vs, /"servers"/);
  assert.match(vs, /"type": "http"/);
  assert.match(convertFor(servers, 'codex').output!, /\[mcp_servers\.github\]/);
  assert.equal(convertFor(servers, 'claude-desktop').separate[0], 'https://mcp.linear.app/mcp');
  assert.deepEqual(convertFor(servers, 'chatgpt').skipped.map((s) => s.name), ['github']);
});

test('validator catches the common mistakes', () => {
  const msgs = (text: string, target = guessTarget(text)) => validateConfig(text, target as never).findings.map((f) => `${f.level}: ${f.message}`).join('\n');
  assert.match(msgs('{ "mcpServers": { "a": { "command": "npx", "args": ["x"], } } }', 'cursor'), /error: A comma before/);
  assert.match(msgs('{ "mcpServers": { "a": { "command": "npx", "args": ["-y","x"] }, "a": { "command": "uvx", "args": ["y"] } } }'), /"a" appears twice/);
  assert.match(msgs('{ “mcpServers”: {} }'), /Curly quotes/);
  assert.match(msgs('{ "mcpServers": { "a": { "command": "node", "args": ["C:\\Users\\me\\s.js"] } } }'), /Windows path/);
  assert.match(msgs('{ "mcpServers": { "a": { "command": "npx", "args": ["x"] } } }'), /without -y/);
  assert.match(msgs('{ "mcpServers": { "a": { "command": "npx -y x" } } }'), /whole command line/);
  assert.match(msgs('{ "mcpServers": { "a": { "url": "https://x.dev/mcp" } } }', 'claude-desktop'), /only runs local commands/);
  assert.doesNotMatch(msgs('{ "mcpServers": { "a": { "url": "https://x.dev/mcp" } } }', 'claude-desktop'), /does not read: url/);
  assert.match(msgs('{ "mcpServers": { "a": { "command": "npx", "args": ["-y","x"] } } }', 'vs-code'), /VS Code reads "servers"/);
  assert.match(msgs('{ "servers": { "a": { "type": "streamable-http", "url": "https://x.dev/mcp" } } }', 'vs-code'), /type must be stdio, http or sse/);
  assert.match(msgs('{ "mcpServers": { "a": { "command": "docker", "args": ["run","--rm","img"] } } }'), /without -i/);
  assert.match(msgs(desktop, 'cursor'), /placeholder/);
  assert.match(msgs('{ "mcpServers": { "a": { "command": "npx", "args": ["-y","x"], "env": { "K": "ghp_abcdefghijklmnopqrstuvwxyz0123456789" } } } }'), /real secret/);
  assert.match(msgs('{ "mcpServers": { "a": { "command": "npx", "args": ["-y" "x"] } } }'), /does not parse \(near line 1/);
  const clean = validateConfig('{ "mcpServers": { "fetch": { "command": "uvx", "args": ["mcp-server-fetch"] } } }', 'cursor').findings;
  assert.ok(!clean.some((f) => f.level !== 'tip'), JSON.stringify(clean));
});

test('duplicate keys only within one object', () => {
  assert.deepEqual(duplicateKeys('{"a":{"x":1},"b":{"x":2}}'), []);
  assert.deepEqual(duplicateKeys('{"a":1,"a":2}'), ['a']);
});
