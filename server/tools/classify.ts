// Which tools need the user's approval. A tool is read-only only when its
// hint says so, no word of its name is a write verb, and the site has not
// listed it as a write. Any one of the three can make it a write.
import type { Tool } from '@modelcontextprotocol/sdk/types.js';

export const WRITE_VERBS = [
  'submit', 'cancel', 'hold', 'release', 'write', 'create', 'delete', 'move',
  'copy', 'rename', 'upload', 'set', 'update', 'start', 'stop',
] as const;

/** Splits a tool name at underscores, hyphens, dots, spaces and case changes. */
export function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[\s_.-]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
}

export function isWrite(tool: Pick<Tool, 'name' | 'annotations'>, siteWrites: readonly string[]): boolean {
  if (tool.annotations?.readOnlyHint !== true) return true;
  if (nameWords(tool.name).some((word) => (WRITE_VERBS as readonly string[]).includes(word))) return true;
  return siteWrites.includes(tool.name);
}

/** Whether a card should warn: MCP's default for a missing hint is destructive. */
export function isDestructive(tool: Pick<Tool, 'annotations'>): boolean {
  return tool.annotations?.destructiveHint !== false;
}

const READ_FILE_LIMIT = 1024 * 1024;

/**
 * Adjusts a read's arguments before it is sent. `read_file` is held to 1 MiB,
 * below the transport's message limit.
 */
export function boundRead(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name !== 'read_file') return args;
  const asked = typeof args.max_size === 'number' && args.max_size > 0 ? args.max_size : READ_FILE_LIMIT;
  return { ...args, max_size: Math.min(asked, READ_FILE_LIMIT) };
}
