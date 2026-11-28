// Names the page shows for ood-api's tools, which have no titles of their own.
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

export function displayName(tool: string): string {
  return NAMES[tool] ?? tool;
}
