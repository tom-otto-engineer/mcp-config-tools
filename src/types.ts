/** One MCP server's config: a local command, or a remote URL. */
export type McpConfig =
  | { command: string; args: string[]; env?: Record<string, string> }
  | { url: string; headers?: Record<string, string> };
