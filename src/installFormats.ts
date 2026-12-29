/**
 * Each app's own config format for one server config: where it goes and what
 * to paste or run. No server data here, so the
 * browser tools under /tools can use it too.
 */
import { codexToml } from './codexToml.ts';
import type { McpConfig } from './types.ts';

export const CLIENTS = ['claude-code', 'cursor', 'claude-desktop', 'vs-code', 'codex', 'windsurf', 'chatgpt'] as const;
export type Client = (typeof CLIENTS)[number];

export const CLIENT_LABELS: Record<Client, string> = {
  'claude-desktop': 'Claude Desktop',
  'claude-code': 'Claude Code',
  cursor: 'Cursor',
  'vs-code': 'VS Code',
  codex: 'Codex',
  windsurf: 'Windsurf',
  chatgpt: 'ChatGPT',
};

export interface InstallInstructions {
  client: Client;
  label: string;
  /** Where the snippet goes. */
  where: string;
  /** What to paste or run; null when the client cannot use this server. */
  snippet: string | null;
  note?: string;
  /** A one-click install link built from the snippet (lib/deeplinks.ts), where the app supports one. */
  deeplink?: { href: string; label: string; note: string };
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

/** Quotes one shell argument only when it needs it. */
function shellArg(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The setup for one app, from the config alone, in that app's own format. */
export function generatedInstall(slug: string, config: McpConfig, client: Client): InstallInstructions {
  const remote = 'url' in config;
  const base = { client, label: CLIENT_LABELS[client] };
  switch (client) {
    case 'claude-desktop':
      // claude_desktop_config.json only runs local commands. A URL goes in as a connector,
      // unless it needs a fixed header: then mcp-remote bridges it, so the key stays in the local config.
      if (remote && !config.headers) {
        return { ...base, where: 'Customize → Connectors → add a custom connector', snippet: config.url, note: 'Paste the URL and sign in if asked. Custom connectors depend on your plan.' };
      }
      if (remote) {
        const headerArgs = Object.entries(config.headers ?? {}).flatMap(([name, value]) => ['--header', `${name}: ${value}`]);
        return {
          ...base,
          where: 'claude_desktop_config.json (Settings → Developer → Edit Config)',
          snippet: json({ mcpServers: { [slug]: { command: 'npx', args: ['-y', 'mcp-remote', config.url, ...headerArgs] } } }),
          note: 'The config file only runs local commands, so mcp-remote (needs Node.js) connects to the URL for Claude.',
        };
      }
      return { ...base, where: 'claude_desktop_config.json (Settings → Developer → Edit Config)', snippet: json({ mcpServers: { [slug]: config } }) };
    case 'cursor':
      return { ...base, where: '~/.cursor/mcp.json, or .cursor/mcp.json in a project', snippet: json({ mcpServers: { [slug]: config } }) };
    case 'windsurf':
      return {
        ...base,
        where: '~/.codeium/windsurf/mcp_config.json',
        snippet: json({ mcpServers: { [slug]: remote ? { serverUrl: config.url, ...(config.headers ? { headers: config.headers } : {}) } : config } }),
      };
    case 'vs-code':
      return {
        ...base,
        where: '.vscode/mcp.json in your project',
        snippet: json({ servers: { [slug]: remote ? { type: 'http', url: config.url, ...(config.headers ? { headers: config.headers } : {}) } : { type: 'stdio', ...config } } }),
      };
    case 'codex': {
      // `codex mcp add` takes --env pairs for a command, or --url for a remote server; headers only go in the file.
      const cli = remote
        ? config.headers
          ? null
          : `codex mcp add ${slug} --url ${shellArg(config.url)}`
        : `codex mcp add ${slug}${Object.entries(config.env ?? {})
            .map(([name, value]) => ` --env ${shellArg(`${name}=${value}`)}`)
            .join('')} -- ${[config.command, ...config.args].map(shellArg).join(' ')}`;
      return {
        ...base,
        where: '~/.codex/config.toml, shared by the Codex CLI, IDE extension and ChatGPT desktop app',
        snippet: codexToml(slug, config),
        note: cli
          ? `Or run: \`${cli}\`${remote ? `, then \`codex mcp login ${slug}\` if it asks you to sign in.` : ''}`
          : 'Codex can also read the token from an environment variable: replace `http_headers` with `bearer_token_env_var = "YOUR_VAR_NAME"`.',
      };
    }
    case 'claude-code':
      if (remote) {
        const headers = Object.entries(config.headers ?? {})
          .map(([name, value]) => ` --header "${name}: ${value}"`)
          .join('');
        return { ...base, where: 'Your terminal, in the project folder', snippet: `claude mcp add --transport http ${slug} ${shellArg(config.url)}${headers}` };
      }
      // `claude mcp add name -e KEY=value -- cmd args`, the form the projects' own docs use.
      {
        const env = Object.entries(config.env ?? {})
          .map(([name, value]) => ` -e ${shellArg(`${name}=${value}`)}`)
          .join('');
        return {
          ...base,
          where: 'Your terminal, in the project folder',
          snippet: `claude mcp add ${slug}${env} -- ${[config.command, ...config.args].map(shellArg).join(' ')}`,
        };
      }
    case 'chatgpt':
      if (!remote) {
        return { ...base, where: 'Not supported', snippet: null, note: 'ChatGPT on the web only connects to servers by URL. This one runs on your computer: the ChatGPT desktop app can start it from its MCP servers settings, with the same config as the Codex tab.' };
      }
      // ChatGPT's custom MCP servers sign in with OAuth or nothing; it cannot send a fixed key header.
      if (config.headers) {
        return { ...base, where: 'Not supported as is', snippet: null, note: 'This server wants a fixed key in a request header, and ChatGPT can only sign in with OAuth or connect without sign-in. Use Claude, Cursor or VS Code.' };
      }
      return {
        ...base,
        where: 'chatgpt.com/plugins → + → Add custom MCP server',
        snippet: config.url,
        note: 'Paste the URL as the server address, choose OAuth if it asks you to sign in, create it as a plugin, then install it before using it in a chat. Workspace admins can block custom servers.',
      };
  }
}
