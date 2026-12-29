/**
 * Checks a setup snippet against the format its app actually reads, so a
 * config we print can be pasted without the app rejecting it. One checker per
 * app, written from each app's documented format (Claude Desktop's
 * claude_desktop_config.json, Cursor's mcp.json, VS Code's mcp.json, Windsurf's
 * mcp_config.json, Codex's config.toml, and the `claude mcp add` command).
 *
 * Kept free of `@/` imports so tests and scripts can load it directly.
 */

export type ClientId = 'claude-code' | 'cursor' | 'claude-desktop' | 'vs-code' | 'codex' | 'windsurf' | 'chatgpt';

export interface ConfigCheck {
  ok: boolean;
  problems: string[];
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isStringMap = (value: unknown) => isObject(value) && Object.values(value).every((v) => typeof v === 'string');
const isHttpUrl = (value: unknown) => typeof value === 'string' && /^https?:\/\/[^\s]+$/.test(value.trim());

/** Problems with one server entry, given the keys this app accepts. */
function entryProblems(name: string, entry: unknown, kind: 'desktop' | 'cursor' | 'vscode' | 'windsurf'): string[] {
  if (!isObject(entry)) return [`"${name}" is not an object`];
  const problems: string[] = [];
  const urlKey = kind === 'windsurf' ? 'serverUrl' : 'url';
  const hasCommand = 'command' in entry;
  const hasUrl = urlKey in entry;
  if (hasCommand === hasUrl) problems.push(`"${name}" needs exactly one of command or ${urlKey}`);
  if (hasCommand) {
    if (typeof entry.command !== 'string' || !entry.command.trim()) problems.push(`"${name}".command must be a non-empty string`);
    if ('args' in entry && (!Array.isArray(entry.args) || !entry.args.every((arg) => typeof arg === 'string'))) problems.push(`"${name}".args must be a list of strings`);
    if ('env' in entry && !isStringMap(entry.env)) problems.push(`"${name}".env values must be strings`);
  }
  if (hasUrl) {
    if (kind === 'desktop') problems.push(`"${name}": claude_desktop_config.json only runs local commands, not URLs`);
    if (!isHttpUrl(entry[urlKey])) problems.push(`"${name}".${urlKey} must be an http(s) URL`);
    if ('headers' in entry && !isStringMap(entry.headers)) problems.push(`"${name}".headers values must be strings`);
  }
  const allowed: Record<typeof kind, string[]> = {
    desktop: ['command', 'args', 'env'],
    cursor: ['command', 'args', 'env', 'envFile', 'type', 'url', 'headers', 'auth'],
    vscode: ['type', 'command', 'args', 'env', 'envFile', 'url', 'headers', 'cwd', 'dev'],
    windsurf: ['command', 'args', 'env', 'serverUrl', 'headers', 'disabled', 'disabledTools'],
  };
  for (const key of Object.keys(entry)) if (!allowed[kind].includes(key)) problems.push(`"${name}" has a key the app does not read: ${key}`);
  if (kind === 'vscode') {
    const type = entry.type;
    if (type !== undefined && !['stdio', 'http', 'sse'].includes(String(type))) problems.push(`"${name}".type must be stdio, http or sse`);
    if (hasCommand && type !== undefined && type !== 'stdio') problems.push(`"${name}" runs a command, so its type must be stdio`);
    if (hasUrl && type === 'stdio') problems.push(`"${name}" has a URL, so its type must be http or sse`);
  }
  return problems;
}

function jsonCheck(snippet: string, root: 'mcpServers' | 'servers', kind: 'desktop' | 'cursor' | 'vscode' | 'windsurf'): ConfigCheck {
  let parsed: unknown;
  try {
    parsed = JSON.parse(snippet);
  } catch (error) {
    return { ok: false, problems: [`not valid JSON: ${(error as Error).message}`] };
  }
  if (!isObject(parsed) || !isObject(parsed[root])) return { ok: false, problems: [`needs a top-level "${root}" object`] };
  const entries = Object.entries(parsed[root] as Record<string, unknown>);
  if (!entries.length) return { ok: false, problems: [`"${root}" is empty`] };
  const problems = entries.flatMap(([name, entry]) => entryProblems(name, entry, kind));
  return { ok: problems.length === 0, problems };
}

/** Splits a shell line into words, honouring single and double quotes. */
export function shellWords(line: string): string[] | null {
  const words: string[] = [];
  let current = '';
  let quote: string | null = null;
  let started = false;
  for (const char of line) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) words.push(current);
      current = '';
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (quote) return null;
  if (started) words.push(current);
  return words;
}

/** `claude mcp add [options] <name> -- <command> [args]` or `claude mcp add --transport http <name> <url>`. */
function claudeCodeLine(line: string): string[] {
  const words = shellWords(line.trim());
  if (!words) return ['unbalanced quotes'];
  if (words[0] !== 'claude' || words[1] !== 'mcp') return ['does not start with `claude mcp`'];
  const sub = words[2];
  if (sub === 'add-json') {
    if (words.length < 5 && !(words.length === 5 || words.length >= 4)) return ['add-json needs a name and JSON'];
    const json = words.filter((w) => w.startsWith('{')).at(-1);
    if (!json) return ['add-json needs a JSON object'];
    try {
      const entry = JSON.parse(json);
      return entryProblems('add-json', entry, 'cursor');
    } catch {
      return ['add-json JSON does not parse'];
    }
  }
  if (sub !== 'add') return sub === 'login' || sub === 'list' || sub === 'get' || sub === 'remove' ? [] : [`unknown subcommand ${sub}`];
  const rest = words.slice(3);
  const dash = rest.indexOf('--');
  const before = dash >= 0 ? rest.slice(0, dash) : rest;
  const after = dash >= 0 ? rest.slice(dash + 1) : [];
  const valueFlags = new Set(['-t', '--transport', '-e', '--env', '-H', '--header', '-s', '--scope', '--client-id', '--client-secret', '--callback-port']);
  const positional: string[] = [];
  let transport = 'stdio';
  const problems: string[] = [];
  for (let i = 0; i < before.length; i++) {
    const word = before[i];
    if (valueFlags.has(word)) {
      const value = before[++i];
      if (value === undefined) problems.push(`${word} needs a value`);
      else if (word === '-t' || word === '--transport') {
        if (!['stdio', 'http', 'sse'].includes(value)) problems.push(`unknown transport ${value}`);
        transport = value;
      } else if ((word === '-e' || word === '--env') && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) problems.push(`--env wants KEY=value, got ${value}`);
      else if ((word === '-s' || word === '--scope') && !['local', 'project', 'user'].includes(value)) problems.push(`unknown scope ${value}`);
      else if ((word === '-H' || word === '--header') && !/^[^:\s]+:\s*.+/.test(value)) problems.push(`--header wants "Name: value", got ${value}`);
    } else if (word.startsWith('--transport=')) {
      transport = word.slice(12);
    } else if (word.startsWith('-')) {
      if (!['--callback-port'].includes(word)) problems.push(`unknown option ${word}`);
    } else positional.push(word);
  }
  if (!positional.length) problems.push('needs a server name');
  if (transport === 'stdio') {
    const command = dash >= 0 ? after : positional.slice(1);
    if (!command.length) problems.push('a local server needs `-- <command>`');
    if (positional.length > 1 && dash >= 0) problems.push(`unexpected words before --: ${positional.slice(1).join(' ')}`);
  } else {
    if (positional.length !== 2) problems.push('a remote server needs a name and a URL');
    else if (!isHttpUrl(positional[1])) problems.push(`not a URL: ${positional[1]}`);
  }
  return problems;
}

const LAUNCHER = /^(npx|uvx|docker|node|python3?|bunx|deno|\/)\S*\s?/;

/** `codex mcp add <name> --url <url>` or `codex mcp add <name> [--env K=V] -- <command>`. */
function codexCli(text: string): ConfigCheck {
  const words = shellWords(text);
  if (!words) return { ok: false, problems: ['unbalanced quotes'] };
  const rest = words.slice(3);
  const problems: string[] = [];
  if (!rest[0] || rest[0].startsWith('-')) problems.push('needs a server name');
  const url = rest.indexOf('--url');
  const dash = rest.indexOf('--');
  if ((url >= 0) === (dash >= 0)) problems.push('needs exactly one of --url <url> or -- <command>');
  if (url >= 0 && !isHttpUrl(rest[url + 1])) problems.push('--url needs an http(s) URL');
  if (dash >= 0 && !rest[dash + 1]) problems.push('-- needs a command');
  return { ok: problems.length === 0, problems };
}

/** Codex's config.toml: one or more [mcp_servers.<name>] tables with command or url. */
function codexCheck(snippet: string): ConfigCheck {
  const tables = snippet.split(/^(?=\[mcp_servers\.)/m).filter((part) => part.startsWith('[mcp_servers.'));
  if (!tables.length) return { ok: false, problems: ['needs an [mcp_servers.<name>] table'] };
  const problems: string[] = [];
  for (const table of tables) {
    const header = table.match(/^\[mcp_servers\.("[^"]+"|[A-Za-z0-9_-]+)(\.[A-Za-z_]+)?\]/);
    if (!header) {
      problems.push(`bad table header: ${table.split('\n')[0]}`);
      continue;
    }
    if (header[2]) continue; // a sub-table such as .env or .http_headers
    const hasCommand = /^command\s*=\s*"[^"]+"/m.test(table);
    const hasUrl = /^url\s*=\s*"https?:\/\/[^"]+"/m.test(table);
    if (hasCommand === hasUrl) problems.push(`${header[0]} needs exactly one of command or url`);
    if (/^args\s*=/m.test(table) && !/^args\s*=\s*\[[\s\S]*?\]/m.test(table)) problems.push(`${header[0]} args must be a list`);
  }
  return { ok: problems.length === 0, problems };
}

/**
 * Checks one app's snippet. A null snippet passes (the caller explains why the
 * app cannot use the server). Prose or several commands: every line that is a
 * command for this app must be valid, and there must be at least one.
 */
export function checkClientConfig(client: ClientId, snippet: string | null): ConfigCheck {
  if (snippet === null) return { ok: true, problems: [] };
  const text = snippet.trim();
  switch (client) {
    case 'claude-desktop':
      if (isHttpUrl(text)) return { ok: true, problems: [] }; // pasted as a custom connector
      return jsonCheck(text, 'mcpServers', 'desktop');
    case 'cursor':
      return jsonCheck(text, 'mcpServers', 'cursor');
    case 'windsurf':
      return jsonCheck(text, 'mcpServers', 'windsurf');
    case 'vs-code':
      if (/^code\s+--add-mcp\s/.test(text)) {
        const json = shellWords(text)?.[2];
        try {
          const entry = JSON.parse(json ?? '');
          const { name, ...rest } = entry;
          const problems = typeof name === 'string' ? entryProblems(name, rest, 'vscode') : ['--add-mcp JSON needs a name'];
          return { ok: problems.length === 0, problems };
        } catch {
          return { ok: false, problems: ['--add-mcp JSON does not parse'] };
        }
      }
      return jsonCheck(text, 'servers', 'vscode');
    case 'codex':
      if (/^codex mcp add\s/.test(text)) return codexCli(text);
      return codexCheck(text);
    case 'chatgpt':
      // A URL to paste, or (for the desktop app) the command that starts the server's own HTTP mode.
      if (isHttpUrl(text) || (!text.includes('\n') && LAUNCHER.test(text))) return { ok: true, problems: [] };
      return { ok: false, problems: ['ChatGPT takes a server URL'] };
    case 'claude-code': {
      // Join lines continued with a trailing backslash, then check every `claude mcp` line.
      const all = text
        .replace(/\\\n\s*/g, ' ')
        .split('\n')
        .map((line) => line.trim());
      const lines = all.filter((line) => line.startsWith('claude mcp'));
      // A plugin install (`/plugin marketplace add …`, `/plugin install …`) typed inside Claude Code.
      const plugin = all.filter((line) => /^\/plugin (marketplace add|install) \S+/.test(line));
      if (!lines.length && plugin.length) return { ok: true, problems: [] };
      if (!lines.length) return { ok: false, problems: ['no `claude mcp add` command'] };
      const problems = lines.flatMap(claudeCodeLine);
      return { ok: problems.length === 0, problems };
    }
  }
}
