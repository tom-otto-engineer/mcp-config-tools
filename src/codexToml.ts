import type { McpConfig } from './types.ts';

/** A TOML key: bare when it can be, quoted otherwise. */
function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

/** A TOML string. JSON's escapes are valid TOML basic-string escapes. */
const tomlString = (value: string) => JSON.stringify(value);

/** The config as a Codex config.toml table, the shape `codex mcp add` writes. */
export function codexToml(slug: string, config: McpConfig): string {
  const table = `mcp_servers.${tomlKey(slug)}`;
  if ('url' in config) {
    const lines = [`[${table}]`, `url = ${tomlString(config.url)}`];
    const headers = Object.entries(config.headers ?? {});
    if (headers.length) lines.push(`http_headers = { ${headers.map(([name, value]) => `${tomlString(name)} = ${tomlString(value)}`).join(', ')} }`);
    return lines.join('\n');
  }
  const lines = [`[${table}]`, `command = ${tomlString(config.command)}`, `args = [${config.args.map(tomlString).join(', ')}]`];
  const env = Object.entries(config.env ?? {});
  if (env.length) lines.push('', `[${table}.env]`, ...env.map(([name, value]) => `${tomlKey(name)} = ${tomlString(value)}`));
  return lines.join('\n');
}
