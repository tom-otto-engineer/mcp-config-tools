/**
 * Merges several servers into one config. Each server's snippet for the
 * app comes from installFormats.ts; this only merges them.
 * Pure, so it runs in the browser and in Node.
 */

export interface Combined {
  /** The one block to paste. */
  block: string;
  /** Snippets that are not part of the block (a connector URL among JSON configs): add each on its own. */
  separate: string[];
}

const asObject = (snippet: string): Record<string, unknown> | null => {
  try {
    const value = JSON.parse(snippet) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/** Merges per-server snippets for one app into one block to paste. */
export function combine(snippets: string[]): Combined {
  const objects = snippets.map(asObject);
  if (!objects.some(Boolean)) {
    // Commands (claude mcp add …) and TOML tables go one after another.
    return { block: snippets.map((s) => s.trim()).join('\n\n'), separate: [] };
  }
  // JSON configs ("mcpServers" or VS Code's "servers"): merge each top-level block.
  const merged: Record<string, Record<string, unknown>> = {};
  for (const object of objects) {
    for (const [key, value] of Object.entries(object ?? {})) {
      if (value && typeof value === 'object' && !Array.isArray(value)) merged[key] = { ...merged[key], ...(value as Record<string, unknown>) };
    }
  }
  return { block: JSON.stringify(merged, null, 2), separate: snippets.filter((_, i) => !objects[i]).map((s) => s.trim()) };
}

/** The block alone, for callers that only want text. */
export function combineSnippets(snippets: string[]): string {
  const { block, separate } = combine(snippets);
  return [block, ...separate].filter(Boolean).join('\n\n');
}
