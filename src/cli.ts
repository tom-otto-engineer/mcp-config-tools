#!/usr/bin/env node
/**
 * mcp-config-tools: check an MCP config before you paste it, or rewrite it
 * for another app. Reads a file path, or stdin when the path is "-" or missing.
 *
 *   node src/cli.ts validate claude_desktop_config.json --for claude-desktop
 *   node src/cli.ts convert .cursor/mcp.json --to codex
 */
import { readFileSync } from 'node:fs';
import { CONVERT_TARGETS, convertFor, FORMAT_LABELS, guessTarget, parseAnyConfig, VALIDATE_TARGETS, validateConfig } from './configTools.ts';
import type { Client } from './installFormats.ts';
import type { ClientId } from './clientConfig.ts';

const USAGE = `Usage:
  mcp-config-tools validate [file|-] [--for ${VALIDATE_TARGETS.map((t) => t.id).join('|')}]
  mcp-config-tools convert  [file|-] --to ${CONVERT_TARGETS.join('|')}

The input can be any app's JSON config, Codex config.toml, a "claude mcp add"
line, a bare "npx ..." command or a server URL. Nothing is sent anywhere.`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function readInput(path: string | undefined): string {
  return readFileSync(!path || path === '-' ? 0 : path, 'utf8');
}

function main(argv: string[]): number {
  const [command, ...rest] = argv;
  const path = rest.find((a, i) => !a.startsWith('--') && !rest[i - 1]?.startsWith('--'));
  if (command === 'validate') {
    const text = readInput(path);
    const target = (flag(rest, '--for') ?? guessTarget(text)) as ClientId;
    if (!VALIDATE_TARGETS.some((t) => t.id === target)) return fail(`Unknown app "${target}".`);
    const { parsed, findings } = validateConfig(text, target);
    console.log(`Read as ${FORMAT_LABELS[parsed.format]}; checked for ${target}.`);
    console.log(`Servers: ${parsed.servers.map((s) => s.name).join(', ') || 'none'}`);
    for (const f of findings) console.log(`\n[${f.level}] ${f.message}\n  ${f.fix}`);
    if (!findings.length) console.log('\nNo problems found.');
    return findings.some((f) => f.level === 'error') ? 1 : 0;
  }
  if (command === 'convert') {
    const to = flag(rest, '--to') as Client | undefined;
    if (!to || !CONVERT_TARGETS.includes(to)) return fail('Pick an app with --to.');
    const parsed = parseAnyConfig(readInput(path));
    if (!parsed.servers.length) return fail(parsed.error ?? 'No servers found in the input.');
    const out = convertFor(parsed.servers, to);
    console.log(`# ${out.label}: ${out.where}`);
    if (out.output) console.log(out.output);
    for (const line of out.separate) console.log(line);
    for (const s of out.skipped) console.error(`Skipped ${s.name}: ${s.reason}`);
    for (const n of out.notes) console.error(`Note: ${n}`);
    return out.output ? 0 : 1;
  }
  console.log(USAGE);
  return command === '--help' || command === '-h' ? 0 : 2;
}

function fail(message: string): number {
  console.error(`${message}\n\n${USAGE}`);
  return 2;
}

process.exitCode = main(process.argv.slice(2));
