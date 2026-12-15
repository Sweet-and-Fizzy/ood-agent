// Names the page shows for tools. ood-api's tools have no titles of their own.
const NAMES: Record<string, string> = {
  list_clusters: 'List clusters',
  get_cluster: 'Look up a cluster',
  get_cluster_info: 'Look up cluster details',
  list_queues: 'List queues',
  list_accounts: 'List accounts',
  list_jobs: 'List jobs',
  list_historic_jobs: 'List past jobs',
  get_job: 'Look up a job',
  submit_job: 'Submit a job',
  cancel_job: 'Cancel a job',
  hold_job: 'Hold a job',
  release_job: 'Release a job',
  list_files: 'List files',
  check_submit_job: 'Check a job with Slurm',
  read_file: 'Read a file',
  write_file: 'Write a file',
  delete_file: 'Delete a file',
  create_directory: 'Create a folder',
  list_env: 'List environment variables',
  get_env: 'Read an environment variable',
  list_projects: 'List projects',
  get_project: 'Look up a project',
  open_launcher: 'Link to a launcher',
  suggest_connect: 'Suggest connecting an account',
};

/** Each extra server's display name, such as XDMoD, by server name. */
let displays: Record<string, string> = {};

/** Sets the extra servers' display names, once, from the site's settings. */
export function setServerDisplays(map: Record<string, string>): void {
  displays = { ...map };
}

/** Titles extra servers give their tools, by offered name, as last listed. */
const titles = new Map<string, string>();

/** The longest title used; a longer one is not a title. */
const MAX_TITLE = 60;

/**
 * A server's title for a tool as plain short text, or undefined. Only
 * letters, numbers, punctuation and spaces are kept, after NFKC, so marks,
 * invisible and control characters cannot hide or reorder what it says.
 */
export function plainTitle(title: unknown): string | undefined {
  if (typeof title !== 'string') return undefined;
  // Hangul fillers are letters to Unicode but show as nothing.
  const plain = title.normalize('NFKC').replace(/[^\p{L}\p{N}\p{P}\p{Zs}]|[\u115F\u1160\u3164\uFFA0]/gu, ' ').replace(/\s+/g, ' ').trim();
  return plain !== '' && plain.length <= MAX_TITLE ? plain : undefined;
}

/** Keeps the title an extra server gives a tool, so the page can name the tool as its server does. */
export function setToolTitle(tool: string, title: unknown): void {
  const plain = plainTitle(title);
  if (plain === undefined) titles.delete(tool);
  else titles.set(tool, plain);
}

/** The title an extra server last gave a tool, if any. */
export function toolTitle(tool: string): string | undefined {
  return titles.get(tool);
}

/**
 * A tool's name as the agent itself makes it, never from a server's title:
 * ood-api's own name for it, or for an extra server's `<server>__<tool>`, the
 * tool's name with spaces and the server's display name, such as
 * "find my job (XDMoD)". This is the name in anything the model is told.
 */
export function plainName(tool: string): string {
  const at = tool.indexOf('__');
  if (at > 0) {
    const display = displays[tool.slice(0, at)];
    if (display !== undefined) return `${tool.slice(at + 2).replace(/_/g, ' ')} (${display})`;
  }
  return NAMES[tool] ?? tool;
}

/**
 * The page's name for a tool: for an extra server's tool, the title it was
 * given, here or by its server, with the server's display name, such as
 * "Find my job (XDMoD)"; otherwise its plain name. Only for the page.
 */
export function displayName(tool: string, title: string | undefined = titles.get(tool)): string {
  const at = tool.indexOf('__');
  const plain = plainTitle(title);
  if (at > 0 && plain !== undefined) {
    const display = displays[tool.slice(0, at)];
    if (display !== undefined) return `${plain} (${display})`;
  }
  return plainName(tool);
}
