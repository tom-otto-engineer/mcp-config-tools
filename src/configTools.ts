/**
 * The two browser tools under /tools: the MCP config validator and the MCP
 * config converter. Both read whatever a person pastes (an app's JSON file,
 * Codex's TOML, a `claude mcp add` line, a bare `npx …` command or a URL),
 * turn it into plain server configs, and either list what is wrong or write
 * the same servers out in another app's format.
 *
 * Pure and free of server data, so it runs in the browser and in tests.
 */
import { checkClientConfig, shellWords, type ClientId } from './clientConfig.ts';
import { CLIENT_LABELS, CLIENTS, generatedInstall, type Client } from './installFormats.ts';
import type { McpConfig } from './types.ts';
import { combine } from './stack.ts';

export type InputFormat =
  | 'mcpServers-json'
  | 'vscode-json'
  | 'windsurf-json'
  | 'single-entry-json'
  | 'codex-toml'
  | 'claude-mcp-add'
  | 'codex-mcp-add'
  | 'vscode-add-mcp'
  | 'command'
  | 'url'
  | 'unknown';

export const FORMAT_LABELS: Record<InputFormat, string> = {
  'mcpServers-json': 'JSON with "mcpServers" (Claude Desktop, Cursor, Claude Code .mcp.json and most other apps)',
  'vscode-json': 'VS Code mcp.json ("servers")',
  'windsurf-json': 'Windsurf mcp_config.json ("serverUrl")',
  'single-entry-json': 'one server entry on its own',
  'codex-toml': 'Codex config.toml',
  'claude-mcp-add': 'a `claude mcp add` command',
  'codex-mcp-add': 'a `codex mcp add` command',
  'vscode-add-mcp': 'a `code --add-mcp` command',
  command: 'a command that starts a server',
  url: 'a server URL',
  unknown: 'nothing we recognise',
};

export interface NamedServer {
  name: string;
  config: McpConfig;
}

export interface Parsed {
  format: InputFormat;
  servers: NamedServer[];
  /** Why nothing could be read, when servers is empty. */
  error?: string;
}

export type Level = 'error' | 'warn' | 'tip';

export interface Finding {
  level: Level;
  message: string;
  fix: string;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/* ------------------------------------------------------------------ JSON */

/** Removes // and /* *\/ comments outside strings (VS Code reads mcp.json as JSON with comments). */
export function stripJsonComments(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      out += char;
      if (char === '\\') out += text[++i] ?? '';
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      out += char;
    } else if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
    } else out += char;
  }
  return out;
}

/** Drops commas that sit right before a closing brace or bracket, outside strings. */
export function stripTrailingCommas(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      out += char;
      if (char === '\\') out += text[++i] ?? '';
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      out += char;
    } else if (char === ',' && /^\s*[}\]]/.test(text.slice(i + 1))) continue;
    else out += char;
  }
  return out;
}

const hasComments = (text: string) => stripJsonComments(text).replace(/\s/g, '') !== text.replace(/\s/g, '');
const hasTrailingCommas = (text: string) => stripTrailingCommas(text) !== text;

/** Line and column of a character offset, both from 1. */
function lineCol(text: string, offset: number): string {
  const before = text.slice(0, offset).split('\n');
  return `line ${before.length}, column ${before.at(-1)!.length + 1}`;
}

/** Object keys that appear twice in the same object. JSON.parse keeps the last one silently. */
export function duplicateKeys(text: string): string[] {
  const dupes: string[] = [];
  const stack: Set<string>[] = [];
  let expectKey = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      let j = i + 1;
      let value = '';
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\') j++;
        value += text[j];
        j++;
      }
      if (expectKey && stack.length && /^\s*:/.test(text.slice(j + 1))) {
        const keys = stack[stack.length - 1];
        if (keys.has(value) && !dupes.includes(value)) dupes.push(value);
        keys.add(value);
      }
      expectKey = false;
      i = j;
    } else if (char === '{') {
      stack.push(new Set());
      expectKey = true;
    } else if (char === '}') stack.pop();
    else if (char === ',') expectKey = stack.length > 0;
  }
  return dupes;
}

/** Reads JSON the forgiving way (comments and trailing commas allowed), or explains why it cannot. */
function looseJson(text: string): { value?: unknown; error?: string } {
  try {
    return { value: JSON.parse(stripTrailingCommas(stripJsonComments(text))) };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

/** Turns one JSON server entry (any app's key names) into a plain config. */
function entryToConfig(entry: unknown): McpConfig | null {
  if (!isObject(entry)) return null;
  const url = [entry.url, entry.serverUrl, entry.httpUrl].find((v) => typeof v === 'string') as string | undefined;
  if (url) {
    const headers = isObject(entry.headers) ? stringMap(entry.headers) : undefined;
    return { url, ...(headers && Object.keys(headers).length ? { headers } : {}) };
  }
  if (typeof entry.command === 'string' && entry.command.trim()) {
    let command = entry.command.trim();
    let args = Array.isArray(entry.args) ? entry.args.map(String) : [];
    // "command": "npx -y some-server" with no args: split it, which is what the person meant.
    if (!args.length && /\s/.test(command)) {
      const words = shellWords(command);
      if (words && words.length > 1) [command, ...args] = words;
    }
    const env = isObject(entry.env) ? stringMap(entry.env) : undefined;
    return { command, args, ...(env && Object.keys(env).length ? { env } : {}) };
  }
  return null;
}

const stringMap = (value: Record<string, unknown>): Record<string, string> =>
  Object.fromEntries(Object.entries(value).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));

function serversFromJson(value: unknown): Parsed {
  if (!isObject(value)) return { format: 'unknown', servers: [], error: 'The JSON is not an object.' };
  // VS Code's older settings.json shape: { "mcp": { "servers": { … } } }.
  const root = isObject(value.mcp) && isObject(value.mcp.servers) ? value.mcp : value;
  for (const key of ['mcpServers', 'servers', 'mcp_servers', 'context_servers'] as const) {
    const block = root[key];
    if (!isObject(block)) continue;
    const servers = Object.entries(block).flatMap(([name, entry]) => {
      const config = entryToConfig(entry);
      return config ? [{ name, config }] : [];
    });
    const windsurf = Object.values(block).some((e) => isObject(e) && 'serverUrl' in e);
    const format: InputFormat = key === 'servers' ? 'vscode-json' : windsurf ? 'windsurf-json' : 'mcpServers-json';
    return servers.length ? { format, servers } : { format, servers, error: `"${key}" has no entry with a command or a URL.` };
  }
  // One entry pasted on its own: { "command": "npx", "args": [...] } or { "name": "x", "command": … }.
  const single = entryToConfig(value);
  if (single) return { format: 'single-entry-json', servers: [{ name: typeof value.name === 'string' ? value.name : guessName(single), config: single }] };
  // The inside of "mcpServers" without its wrapper: { "github": { "command": … } }.
  const inner = Object.entries(value).flatMap(([name, entry]) => {
    const config = entryToConfig(entry);
    return config ? [{ name, config }] : [];
  });
  if (inner.length) return { format: 'mcpServers-json', servers: inner };
  return { format: 'unknown', servers: [], error: 'No "mcpServers" or "servers" block, and no entry with a command or a URL.' };
}

/* ------------------------------------------------------------------ TOML */

/** A TOML value we need: a basic or literal string, a list of strings, or an inline table of strings. */
function tomlValue(raw: string): string | string[] | Record<string, string> | null {
  const text = raw.trim();
  const str = text.match(/^"((?:[^"\\]|\\.)*)"|^'([^']*)'/);
  if (str) return str[1] !== undefined ? (JSON.parse(`"${str[1]}"`) as string) : str[2];
  if (text.startsWith('[')) {
    const items = [...text.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => (m[1] !== undefined ? (JSON.parse(`"${m[1]}"`) as string) : m[2]));
    return items;
  }
  if (text.startsWith('{')) {
    const pairs = [...text.matchAll(/("(?:[^"\\]|\\.)*"|[A-Za-z0-9_-]+)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/g)];
    return Object.fromEntries(pairs.map((m) => [m[1].startsWith('"') ? (JSON.parse(m[1]) as string) : m[1], tomlValue(m[2]) as string]));
  }
  return null;
}

function serversFromToml(text: string): Parsed {
  const tables = new Map<string, Record<string, unknown>>();
  let current: Record<string, unknown> | null = null;
  // Multi-line arrays: join lines until the bracket closes.
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    const last = lines.at(-1);
    if (last !== undefined && (last.match(/\[/g)?.length ?? 0) > (last.match(/\]/g)?.length ?? 0) && /=\s*\[/.test(last)) lines[lines.length - 1] = `${last} ${line.trim()}`;
    else lines.push(line);
  }
  for (const line of lines) {
    const trimmed = line.replace(/\s+#.*$/, '').trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const header = trimmed.match(/^\[mcp_servers\.("[^"]+"|'[^']+'|[A-Za-z0-9_-]+)(?:\.(env|http_headers))?\]$/);
    if (header) {
      const name = header[1].replace(/^["']|["']$/g, '');
      if (!tables.has(name)) tables.set(name, {});
      const table = tables.get(name)!;
      if (header[2]) {
        table[header[2]] = (table[header[2]] as Record<string, string>) ?? {};
        current = table[header[2]] as Record<string, unknown>;
      } else current = table;
      continue;
    }
    if (trimmed.startsWith('[')) {
      current = null;
      continue;
    }
    const pair = trimmed.match(/^("[^"]+"|[A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (pair && current) current[pair[1].replace(/^"|"$/g, '')] = tomlValue(pair[2]);
  }
  const servers = [...tables.entries()].flatMap(([name, table]) => {
    const config = entryToConfig({ ...table, headers: table.http_headers });
    return config ? [{ name, config }] : [];
  });
  return servers.length ? { format: 'codex-toml', servers } : { format: 'codex-toml', servers, error: 'No [mcp_servers.<name>] table with a command or a url.' };
}

/* -------------------------------------------------------------- commands */

/** A short server name from a command or URL: "@modelcontextprotocol/server-github" → "github". */
export function guessName(config: McpConfig): string {
  if ('url' in config) {
    try {
      const host = new URL(config.url).hostname.replace(/^(www|mcp|api)\./, '');
      return host.split('.')[0] || 'server';
    } catch {
      return 'server';
    }
  }
  const pkg = config.args.find((arg) => !arg.startsWith('-') && !/^(run|exec|dlx|x|mcp|stdio)$/.test(arg)) ?? config.command;
  const base = pkg
    .replace(/@[\w.-]+$/, '')
    .split(/[/\\:]/)
    .filter(Boolean)
    .pop()!;
  const name = base
    .replace(/\.(js|mjs|py|exe)$/, '')
    .replace(/^(mcp-server-|server-|mcp-)/, '')
    .replace(/(-mcp-server|-mcp|_mcp)$/, '')
    .toLowerCase();
  return /^[a-z0-9][a-z0-9_-]*$/.test(name) ? name : 'server';
}

function parseClaudeAdd(words: string[]): Parsed {
  const rest = words.slice(3);
  const dash = rest.indexOf('--');
  const before = dash >= 0 ? rest.slice(0, dash) : rest;
  const after = dash >= 0 ? rest.slice(dash + 1) : [];
  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  const positional: string[] = [];
  let transport = 'stdio';
  for (let i = 0; i < before.length; i++) {
    const word = before[i];
    if (word === '-e' || word === '--env') {
      const [k, ...v] = (before[++i] ?? '').split('=');
      if (k) env[k] = v.join('=');
    } else if (word === '-H' || word === '--header') {
      const [k, ...v] = (before[++i] ?? '').split(':');
      if (k) headers[k.trim()] = v.join(':').trim();
    } else if (word === '-t' || word === '--transport') transport = before[++i] ?? 'stdio';
    else if (word.startsWith('--transport=')) transport = word.slice(12);
    else if (word === '-s' || word === '--scope' || word === '--client-id' || word === '--client-secret' || word === '--callback-port') i++;
    else if (!word.startsWith('-')) positional.push(word);
  }
  const name = positional[0] ?? 'server';
  if (transport !== 'stdio') {
    const url = positional[1];
    if (!url) return { format: 'claude-mcp-add', servers: [], error: 'A remote server needs a URL after its name.' };
    return { format: 'claude-mcp-add', servers: [{ name, config: { url, ...(Object.keys(headers).length ? { headers } : {}) } }] };
  }
  const command = after.length ? after : positional.slice(1);
  if (!command.length) return { format: 'claude-mcp-add', servers: [], error: 'A local server needs `-- <command>` after its name.' };
  return { format: 'claude-mcp-add', servers: [{ name, config: { command: command[0], args: command.slice(1), ...(Object.keys(env).length ? { env } : {}) } }] };
}

function parseCodexAdd(words: string[]): Parsed {
  const rest = words.slice(3);
  const name = rest[0] && !rest[0].startsWith('-') ? rest[0] : 'server';
  const urlAt = rest.indexOf('--url');
  if (urlAt >= 0 && rest[urlAt + 1]) return { format: 'codex-mcp-add', servers: [{ name, config: { url: rest[urlAt + 1] } }] };
  const dash = rest.indexOf('--');
  const env: Record<string, string> = {};
  rest.slice(0, dash < 0 ? rest.length : dash).forEach((word, i, list) => {
    if (word === '--env') {
      const [k, ...v] = (list[i + 1] ?? '').split('=');
      if (k) env[k] = v.join('=');
    }
  });
  const command = dash >= 0 ? rest.slice(dash + 1) : [];
  if (!command.length) return { format: 'codex-mcp-add', servers: [], error: 'Needs --url <url> or -- <command>.' };
  return { format: 'codex-mcp-add', servers: [{ name, config: { command: command[0], args: command.slice(1), ...(Object.keys(env).length ? { env } : {}) } }] };
}

const LAUNCHERS = /^(npx|uvx|uv|bunx|pnpm|yarn|docker|podman|node|python3?|deno|dnx|go|java|cargo|[\w.-]+\.(js|mjs|py|exe)|\/|\.{1,2}\/|[A-Za-z]:\\)/;

/**
 * Reads anything a person might paste. Several commands (one per line) are read
 * one by one; everything else is read as a whole.
 */
export function parseAnyConfig(input: string): Parsed {
  const text = input.trim().replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
  if (!text) return { format: 'unknown', servers: [], error: 'Paste a config first.' };
  if (/^\s*\[mcp_servers\./m.test(text)) return serversFromToml(text);
  if (/^[{[]/.test(text)) {
    const { value, error } = looseJson(text);
    if (error) return { format: 'unknown', servers: [], error: `This looks like JSON but does not parse: ${error}` };
    return serversFromJson(value);
  }
  if (/^"[^"]+"\s*:\s*\{/.test(text)) {
    // A server entry copied without the braces around it.
    const { value } = looseJson(`{${text.replace(/,\s*$/, '')}}`);
    if (value) return serversFromJson(value);
  }
  if (/^https?:\/\/\S+$/.test(text)) {
    const config: McpConfig = { url: text };
    return { format: 'url', servers: [{ name: guessName(config), config }] };
  }
  const lines = text
    .replace(/\\\n\s*/g, ' ')
    .split('\n')
    .map((line) => line.trim().replace(/^\$\s+/, ''))
    .filter((line) => line && !line.startsWith('#'));
  const results = lines.map((line): Parsed => {
    const words = shellWords(line);
    if (!words?.length) return { format: 'unknown', servers: [], error: 'Unbalanced quotes.' };
    if (words[0] === 'claude' && words[1] === 'mcp' && words[2] === 'add-json') {
      const json = words.find((w) => w.startsWith('{'));
      const parsed = json ? serversFromJson(looseJson(json).value) : null;
      const server = parsed?.servers[0];
      return server ? { format: 'claude-mcp-add', servers: [{ name: words[3] ?? server.name, config: server.config }] } : { format: 'claude-mcp-add', servers: [], error: 'add-json needs a JSON entry.' };
    }
    if (words[0] === 'claude' && words[1] === 'mcp' && words[2] === 'add') return parseClaudeAdd(words);
    if (words[0] === 'codex' && words[1] === 'mcp' && words[2] === 'add') return parseCodexAdd(words);
    if (/^code(-insiders)?$/.test(words[0]) && words[1] === '--add-mcp') {
      const value = looseJson(words[2] ?? '').value;
      const config = entryToConfig(value);
      const name = isObject(value) && typeof value.name === 'string' ? value.name : config ? guessName(config) : 'server';
      return config ? { format: 'vscode-add-mcp', servers: [{ name, config }] } : { format: 'vscode-add-mcp', servers: [], error: '--add-mcp needs a JSON entry.' };
    }
    // KEY=value npx … : leading environment variables.
    const env: Record<string, string> = {};
    while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) {
      const [k, ...v] = words.shift()!.split('=');
      env[k] = v.join('=');
    }
    if (words.length && LAUNCHERS.test(words[0])) {
      const config: McpConfig = { command: words[0], args: words.slice(1), ...(Object.keys(env).length ? { env } : {}) };
      return { format: 'command', servers: [{ name: guessName(config), config }] };
    }
    return { format: 'unknown', servers: [], error: `We could not read "${line.slice(0, 60)}".` };
  });
  const servers = results.flatMap((r) => r.servers);
  const formats = [...new Set(results.filter((r) => r.servers.length).map((r) => r.format))];
  const failed = results.find((r) => !r.servers.length);
  return {
    format: formats.length === 1 ? formats[0] : servers.length ? 'command' : (failed?.format ?? 'unknown'),
    servers: uniqueNames(servers),
    ...(servers.length ? {} : { error: failed?.error ?? 'We could not read that.' }),
  };
}

/** Two servers can't share a name in one config: number the repeats. */
function uniqueNames(servers: NamedServer[]): NamedServer[] {
  const seen = new Map<string, number>();
  return servers.map((s) => {
    const n = (seen.get(s.name) ?? 0) + 1;
    seen.set(s.name, n);
    return n === 1 ? s : { ...s, name: `${s.name}-${n}` };
  });
}

/* -------------------------------------------------------------- convert */

export interface Converted {
  client: Client;
  label: string;
  where: string;
  /** The block to paste, or null when the app cannot use any of these servers. */
  output: string | null;
  /** Lines to add one by one (a connector URL among JSON entries, for example). */
  separate: string[];
  /** Servers this app cannot use, with the reason. */
  skipped: { name: string; reason: string }[];
  notes: string[];
}

/** The parsed servers written out for one app, merged into one block, using the writers in installFormats.ts. */
export function convertFor(servers: NamedServer[], client: Client): Converted {
  const panels = servers.map((s) => ({ server: s, panel: generatedInstall(s.name, s.config, client) }));
  const usable = panels.filter((p) => p.panel.snippet);
  const { block, separate } = combine(usable.map((p) => p.panel.snippet!));
  const notes = [...new Set(usable.map((p) => p.panel.note).filter((n): n is string => Boolean(n)))];
  return {
    client,
    label: CLIENT_LABELS[client],
    where: usable[0]?.panel.where ?? panels[0]?.panel.where ?? '',
    output: usable.length ? block : null,
    separate,
    skipped: panels.filter((p) => !p.panel.snippet).map((p) => ({ name: p.server.name, reason: p.panel.note ?? 'Not supported in this app.' })),
    notes,
  };
}

export const CONVERT_TARGETS: Client[] = [...CLIENTS];

/* ------------------------------------------------------------- validate */

export const VALIDATE_TARGETS: { id: ClientId; label: string; where: string }[] = [
  { id: 'claude-desktop', label: 'Claude Desktop', where: 'claude_desktop_config.json' },
  { id: 'cursor', label: 'Cursor', where: '~/.cursor/mcp.json or .cursor/mcp.json' },
  { id: 'vs-code', label: 'VS Code', where: '.vscode/mcp.json' },
  { id: 'windsurf', label: 'Windsurf', where: '~/.codeium/windsurf/mcp_config.json' },
  { id: 'codex', label: 'Codex', where: '~/.codex/config.toml' },
  { id: 'claude-code', label: 'Claude Code', where: 'a `claude mcp add` command or .mcp.json' },
];

/** The app a pasted config was most likely written for. */
export function guessTarget(text: string): ClientId {
  const t = text.trim();
  if (/^\s*\[mcp_servers\./m.test(t) || /^codex mcp/.test(t)) return 'codex';
  if (/^claude mcp/m.test(t)) return 'claude-code';
  if (/"servers"\s*:/.test(t) || /^code(-insiders)? --add-mcp/.test(t)) return 'vs-code';
  if (/"serverUrl"\s*:/.test(t)) return 'windsurf';
  if (/"(url|type|headers)"\s*:/.test(t)) return 'cursor';
  return 'claude-desktop';
}

const PLACEHOLDER = /^(<[^>]+>|\$\{(?!input:|env:)[^}]+\}|your[_-][\w-]*|YOUR_[A-Z0-9_]+|[x*]{4,}|\.\.\.|…|changeme|replace[_-]?me|todo|insert[\w -]*|api[_-]?key[_-]?here|token[_-]?here|sk-\.\.\.)$/i;
const SECRET = /\b(ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|sk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}|xox[abpr]-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|glpat-[A-Za-z0-9_-]{20,}|sk_live_[A-Za-z0-9]{20,}|ntn_[A-Za-z0-9]{30,})\b/;

/** Everything wrong (and worth knowing) about a pasted config, for one app. */
export function validateConfig(input: string, target: ClientId): { parsed: Parsed; findings: Finding[] } {
  const findings: Finding[] = [];
  const add = (level: Level, message: string, fix: string) => findings.push({ level, message, fix });
  const raw = input.trim();
  const label = VALIDATE_TARGETS.find((t) => t.id === target)?.label ?? target;
  if (/[“”‘’]/.test(raw)) add('error', 'Curly quotes (“ ” or ‘ ’) instead of straight quotes.', 'Word processors, chat apps and some web pages swap quotes. Retype them as plain " in a code editor, or copy the config from the source again.');
  const text = raw.replace(/[“”]/g, '"').replace(/[‘’]/g, "'");

  // Strict JSON problems, reported before the forgiving parse reads past them.
  if (/^[{[]/.test(text) || /^"[^"]+"\s*:/.test(text)) {
    if (/^"[^"]+"\s*:/.test(text)) add('error', 'The config is missing its outer braces and root key.', `Wrap it: { "mcpServers": { … } }${target === 'vs-code' ? ' (VS Code uses "servers")' : ''}.`);
    if (hasComments(text)) {
      if (target === 'vs-code') add('tip', 'The file has comments. VS Code accepts them in mcp.json.', 'Remove them before copying this config to another app; most apps reject comments.');
      else add('error', 'The file has // or /* */ comments, which JSON does not allow.', `${label} reads strict JSON. Delete the comments.`);
    }
    if (hasTrailingCommas(text)) add(target === 'vs-code' ? 'warn' : 'error', 'A comma before a closing } or ].', 'Delete the last comma in that object or list. It is the most common reason a config silently fails to load.');
    if (/"[^"\n]*[A-Za-z]:\\(?!\\)[^"\n]*"/.test(text) && !/"[^"\n]*[A-Za-z]:\\\\[^"\n]*"/.test(text)) {
      add('error', 'A Windows path with single backslashes, such as "C:\\Users\\…".', 'In JSON a backslash starts an escape. Write C:\\\\Users\\\\… or use forward slashes: C:/Users/….');
    }
    try {
      JSON.parse(text);
    } catch (error) {
      const cleaned = stripTrailingCommas(stripJsonComments(text));
      try {
        JSON.parse(cleaned);
      } catch (inner) {
        const message = (inner as Error).message;
        const at = Number(message.match(/position (\d+)/)?.[1]);
        const where = Number.isFinite(at) ? ` (near ${lineCol(cleaned, at)})` : '';
        if (!findings.some((f) => f.level === 'error')) add('error', `The JSON does not parse${where}: ${message.replace(/^JSON\.parse: /, '')}`, 'Look for a missing comma between entries, a missing closing brace, or single quotes around keys and values (JSON needs double quotes).');
        return { parsed: { format: 'unknown', servers: [], error: message }, findings };
      }
      void error;
    }
    for (const key of duplicateKeys(stripJsonComments(text))) add('error', `"${key}" appears twice in the same object.`, 'The app keeps only the last one, so the first server or setting is lost without a warning. Give each server its own name.');
  }

  const parsed = parseAnyConfig(text);
  if (!parsed.servers.length) {
    if (!findings.some((f) => f.level === 'error')) add('error', parsed.error ?? 'We could not find a server in this.', 'Paste the whole config file, a `claude mcp add` command or a Codex [mcp_servers.…] table.');
    return { parsed, findings };
  }

  // Root key and shape for the chosen app.
  const json = /^[{]/.test(text) ? looseJson(text).value : undefined;
  const rootBlock = isObject(json) ? [json.mcpServers, json.servers].find(isObject) : undefined;
  for (const [name, entry] of Object.entries(rootBlock ?? {})) {
    if (!isObject(entry) || typeof entry.command !== 'string') continue;
    const command = entry.command.trim();
    const hasArgs = Array.isArray(entry.args) && entry.args.length > 0;
    if (/\s/.test(command) && !hasArgs && !/^([A-Za-z]:|\/)/.test(command)) {
      const [prog, ...rest] = command.split(/\s+/);
      add('error', `${name}: "command" holds a whole command line ("${command}").`, `Put only the program in "command" and each word in "args": "command": "${prog}", "args": [${rest.map((a) => `"${a}"`).join(', ')}].`);
    }
  }
  if (isObject(json)) {
    if (isObject(json.mcp) && isObject(json.mcp.servers)) add('warn', 'This is the old VS Code settings.json shape ("mcp": { "servers": … }).', 'VS Code now reads MCP servers from mcp.json. Run "MCP: Open User Configuration" or create .vscode/mcp.json and move the "servers" block there.');
    else if (target === 'vs-code' && isObject(json.mcpServers)) add('error', 'VS Code reads "servers", not "mcpServers".', 'Rename the top-level key to "servers" and give each local entry "type": "stdio". The converter on this site does it for you.');
    else if (target !== 'vs-code' && target !== 'codex' && target !== 'claude-code' && isObject(json.servers) && !isObject(json.mcpServers)) add('error', `${label} reads "mcpServers", not "servers".`, 'Rename the top-level key to "mcpServers" and drop the "type" fields, or use the converter.');
  }
  if (target === 'codex' && parsed.format !== 'codex-toml' && parsed.format !== 'codex-mcp-add') add('error', 'Codex reads TOML from ~/.codex/config.toml, not JSON.', 'Use the converter to turn this into [mcp_servers.<name>] tables, or add it with `codex mcp add`.');
  if (target === 'claude-code' && !['claude-mcp-add', 'mcpServers-json', 'single-entry-json'].includes(parsed.format)) add('warn', 'Claude Code takes a `claude mcp add` command or a .mcp.json file with "mcpServers".', 'Use the converter to get the command.');

  // The app's own format rules (clientConfig.ts).
  const strict = { 'claude-desktop': true, cursor: true, windsurf: true, 'vs-code': true } as Record<string, boolean>;
  if (strict[target] && isObject(json) && !findings.some((f) => f.level === 'error' && /root|reads "/.test(f.message))) {
    const root = target === 'vs-code' ? 'servers' : 'mcpServers';
    if (isObject(json[root])) {
      const problems = checkClientConfig(target, JSON.stringify({ [root]: json[root] })).problems;
      // One finding per remote entry in Claude Desktop: "only runs local commands" already says it all.
      const remoteInDesktop = new Set(problems.filter((p) => /only runs local commands/.test(p)).map((p) => p.match(/^"([^"]+)"/)?.[1]));
      for (const problem of problems) {
        const name = problem.match(/^"([^"]+)"/)?.[1];
        if (remoteInDesktop.has(name) && !/only runs local commands/.test(problem)) continue;
        add('error', sentence(problem), fixFor(problem, target));
      }
    }
  } else if ((target === 'codex' && parsed.format === 'codex-toml') || (target === 'claude-code' && parsed.format === 'claude-mcp-add')) {
    for (const problem of checkClientConfig(target, text).problems) add('error', sentence(problem), fixFor(problem, target));
  }

  // Per server: the mistakes that load fine but fail when the server starts.
  for (const { name, config } of parsed.servers) {
    if (!/^[A-Za-z0-9_-]+$/.test(name)) add('warn', `The name "${name}" has spaces or punctuation.`, 'Some apps build tool names from the server name and reject anything but letters, digits, - and _. Rename it, for example to ' + `"${name.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-|-$/g, '') || 'server'}".`);
    const values = 'url' in config ? Object.values(config.headers ?? {}) : Object.values(config.env ?? {});
    const placeholders = Object.entries('url' in config ? (config.headers ?? {}) : (config.env ?? {})).filter(([, v]) => PLACEHOLDER.test(v.replace(/^Bearer\s+/i, '').trim()) || v.trim() === '');
    for (const [key] of placeholders) add('warn', `${name}: ${key} still holds a placeholder.`, 'Put your real value in before you restart the app, or the server will start and then fail every call.');
    if ('url' in config) {
      if (/^http:\/\//.test(config.url) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])/.test(config.url)) add('warn', `${name}: the URL uses http, not https.`, 'Most apps refuse plain http for remote servers. Use the https address.');
      if (/\/sse\/?(\?|$)/.test(config.url)) add('tip', `${name}: the URL ends in /sse, the older transport.`, 'If the server also offers a Streamable HTTP endpoint (often /mcp), use that: SSE is deprecated in the MCP spec and some apps are dropping it.');
      if (target === 'claude-desktop') continue; // reported by the format check
    } else {
      const { command, args } = config;
      const prog = command.split(/[/\\]/).pop()!.split(/\s/)[0];
      if (prog === 'npx' && !args.includes('-y') && !args.includes('--yes')) add('tip', `${name}: npx runs without -y.`, 'Apps start servers without a terminal, so npx installs the package without asking. Run the same command in a terminal and it stops at "Ok to proceed?": add "-y" first so it behaves the same everywhere.');
      if (/^(\.\.?[/\\])/.test(command) || args.some((a) => /^\.\.?[/\\]/.test(a))) add('warn', `${name}: a relative path (./ or ../).`, 'Apps start servers from their own folder, not your project. Use the full path, such as /Users/you/project/server.js.');
      if (/^~[/\\]/.test(command) || args.some((a) => /^~[/\\]/.test(a))) add('warn', `${name}: a path starting with ~.`, 'There is no shell to expand ~, so the server gets a folder literally called "~". Write the full path to your home folder.');
      if (target === 'claude-desktop' && prog === 'npx') add('tip', `${name}: if Claude Desktop says it cannot find npx (common on Windows and with nvm).`, 'Use the full path from `which npx` (macOS, Linux) as the command, or on Windows set "command": "cmd" and put "/c", "npx" before the other args.');
      if (prog === 'uvx' || prog === 'uv') add('tip', `${name}: uses uv.`, 'uv must be installed and on the PATH the app sees. If the server does not start, use the full path from `which uvx`.');
      if (prog === 'docker' && args[0] === 'run' && !args.includes('-i') && !args.some((a) => /^-[a-z]*i[a-z]*$/.test(a))) add('error', `${name}: docker run without -i.`, 'A stdio server reads from standard input, so Docker needs -i (and usually --rm). Add "-i" after "run".');
    }
    if (values.some((v) => SECRET.test(v))) add('warn', `${name}: this looks like a real secret key.`, 'This tool never sends what you paste anywhere, but do not share the file or commit it. For project files, keep keys in an env file or in your app\'s secret inputs.');
  }
  if (!findings.some((f) => f.level === 'error')) {
    const n = parsed.servers.length;
    add('tip', `Read ${n} server${n === 1 ? '' : 's'} as ${FORMAT_LABELS[parsed.format]}.`, `Save the file, then fully quit and reopen ${label} (closing the window is not enough for most apps).`);
  }
  return { parsed, findings };
}

const sentence = (problem: string) => `${problem.charAt(0).toUpperCase()}${problem.slice(1)}.`;

function fixFor(problem: string, target: ClientId): string {
  if (/only runs local commands/.test(problem)) return 'Add the URL in Claude Desktop under Settings → Connectors → Add custom connector instead, or run it through mcp-remote: "command": "npx", "args": ["-y", "mcp-remote", "<url>"].';
  if (/key the app does not read: type/.test(problem)) return 'Only VS Code and Cursor read "type". Delete it.';
  if (/key the app does not read: (url|serverUrl)/.test(problem)) return target === 'windsurf' ? 'Windsurf calls it "serverUrl".' : 'This app calls it "url".';
  if (/key the app does not read/.test(problem)) return 'The app ignores this key, so whatever it was meant to do does not happen. Check the spelling (args, env, headers) or delete it.';
  if (/needs exactly one of/.test(problem)) return 'Each server is either local (command and args) or remote (a URL), not both and not neither.';
  if (/type must be stdio, http or sse/.test(problem)) return 'VS Code uses "stdio", "http" (Streamable HTTP) or "sse". "streamable-http" and "streamableHttp" are not accepted.';
  if (/env values must be strings/.test(problem)) return 'Quote every value, numbers and true/false included: "PORT": "8080".';
  if (/args must be a list/.test(problem)) return 'Write args as a list of strings: "args": ["-y", "package-name"].';
  return 'Fix this and check again.';
}
