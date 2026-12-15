// Which tools need the user's approval. A tool is read-only only when its
// hint says so, no word of its name is a write verb, it does not reach the
// network beyond what the site allows, and the site has not listed it as a
// write. Any one of these can make it a write.
import type { Tool } from '@modelcontextprotocol/client';

export const WRITE_VERBS = [
  'submit', 'resubmit', 'cancel', 'hold', 'release', 'requeue', 'write', 'create', 'delete', 'remove',
  'rm', 'move', 'mv', 'copy', 'cp', 'rename', 'upload', 'set', 'update', 'start', 'stop', 'restart',
  'kill', 'terminate', 'suspend', 'resume', 'run', 'exec', 'execute', 'launch', 'install', 'uninstall',
  'add', 'insert', 'append', 'edit', 'modify', 'change', 'replace', 'patch', 'put', 'post', 'send',
  'email', 'publish', 'share', 'grant', 'revoke', 'approve', 'enable', 'disable', 'reset', 'clear',
  'purge', 'drop', 'save', 'import', 'push', 'transfer', 'assign', 'mkdir', 'chmod', 'chown',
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

/** An offered name's server and the server's own name for the tool; ood-api's server is ''. */
function parts(name: string): { server: string; remote: string } {
  const at = name.indexOf('__');
  return at > 0 ? { server: name.slice(0, at), remote: name.slice(at + 2) } : { server: '', remote: name };
}

/**
 * Whether tools.writes lists this tool: by its offered name, or, for an extra
 * server's `<server>__<tool>`, by the server's own name for it too, so an
 * entry without the prefix gates the tool rather than matching nothing.
 */
export function listedAsWrite(name: string, siteWrites: readonly string[]): boolean {
  if (siteWrites.includes(name)) return true;
  const { server, remote } = parts(name);
  return server !== '' && siteWrites.includes(remote);
}

/**
 * `servers` gives each extra server's `egress` setting. A server with
 * `egress: true` has every tool treated as a change. Otherwise a tool on an
 * extra server is a change unless its annotations say `openWorldHint: false`
 * or its server has `egress: false`, by which the site says the server
 * reaches only addresses it set. An ood-api tool is a change when it says
 * `openWorldHint: true`.
 *
 * `siteReads` (tools.reads) names tools, by their full offered name, that the
 * site vouches are reads although a word of their name is a write verb, such
 * as Globus's globus_transfer_list_directory, whose "transfer" is a namespace.
 * It lifts only that rule, and only for a tool that says it is read-only.
 */
export function isWrite(
  tool: Pick<Tool, 'name' | 'annotations'>,
  siteWrites: readonly string[],
  servers: Readonly<Record<string, { egress?: boolean; url?: string }>> = {},
  siteReads: readonly string[] = [],
): boolean {
  if (tool.annotations?.readOnlyHint !== true) return true;
  if (!siteReads.includes(tool.name) && nameWords(tool.name).some((word) => (WRITE_VERBS as readonly string[]).includes(word))) return true;
  const { server } = parts(tool.name);
  const settings = server !== '' && Object.hasOwn(servers, server) ? servers[server] : undefined;
  const egress = settings?.egress;
  if (egress === true) return true;
  // A server at a url off this host is itself somewhere else: every call
  // sends its arguments there, whatever its tools say about where they reach,
  // so only the site's egress: false lets one run without a card.
  if (settings?.url !== undefined && !onThisHost(settings.url) && egress !== false) return true;
  // MCP's default for a missing openWorldHint is an open world, so a tool on
  // an extra server must say otherwise, or its site must, to run without a card.
  if (egress !== false && (server === '' ? tool.annotations.openWorldHint === true : tool.annotations.openWorldHint !== false)) return true;
  return listedAsWrite(tool.name, siteWrites);
}

/** Whether a card should warn: MCP's default for a missing hint is destructive. */
export function isDestructive(tool: Pick<Tool, 'annotations'>): boolean {
  return tool.annotations?.destructiveHint !== false;
}

export const READ_FILE_LIMIT = 1024 * 1024;

/**
 * Adjusts a read's arguments before it is sent. `read_file` is held to 1 MiB,
 * below the transport's message limit.
 */
export function boundRead(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name !== 'read_file') return args;
  const asked = typeof args.max_size === 'number' && args.max_size > 0 ? args.max_size : READ_FILE_LIMIT;
  return { ...args, max_size: Math.min(asked, READ_FILE_LIMIT) };
}

/** Whether a server's address is on the portal host itself, where its arguments never leave the host. */
function onThisHost(url: string): boolean {
  const host = new URL(url).hostname;
  return host === 'localhost' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);
}
