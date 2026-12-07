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
};

/** Each extra server's display name, such as XDMoD, by server name. */
let displays: Record<string, string> = {};

/** Sets the extra servers' display names, once, from the site's settings. */
export function setServerDisplays(map: Record<string, string>): void {
  displays = { ...map };
}

/**
 * The page's name for a tool: ood-api's own name for it, or for an extra
 * server's `<server>__<tool>`, the tool's name with spaces and the server's
 * display name, such as "find my job (XDMoD)".
 */
export function displayName(tool: string): string {
  const at = tool.indexOf('__');
  if (at > 0) {
    const display = displays[tool.slice(0, at)];
    if (display !== undefined) return `${tool.slice(at + 2).replace(/_/g, ' ')} (${display})`;
  }
  return NAMES[tool] ?? tool;
}
