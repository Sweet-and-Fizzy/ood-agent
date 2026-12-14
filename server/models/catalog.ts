// The site's model catalog: the models: and model_access: settings. Parsing
// only; which entry a user gets is decided elsewhere.
import { contextSettings, fail, flag, isRecord, keyFile, positive, text, url, type ContextSettings } from '../settings.js';

export type ModelClass = 'general' | 'restricted';

export interface ModelEntry {
  id: string;
  base_url: string;
  name: string;
  /** The name shown to users, at most 60 characters; the entry's id when unset. */
  display?: string;
  class: ModelClass;
  context: ContextSettings;
  api_key_file?: string;
  local_http?: boolean;
  /** The entry that runs the injection check for this one; its own id unless set. */
  check: string;
  /** Only on a {project} entry: a pattern that must match a whole group name for it to be a project. */
  project_groups?: string;
  /** Only on a {project} entry: the template's host after "{project}", such as ".ai-beta.osc.edu". */
  host_suffix?: string;
}

export interface AccessRule {
  /** Group patterns, `*` matching any run of characters; empty for a rule that matches everyone. */
  groups: string[];
  use: string[];
  /** Entries the injection check may run on for users of this rule, without being offered for chat. */
  checks: string[];
}

export interface ModelAccess {
  restricted: AccessRule[];
  rules: AccessRule[];
  none?: string;
}

export interface ModelCatalog {
  entries: Record<string, ModelEntry>;
  access: ModelAccess;
}

const ENTRY_ID = /^[a-z][a-z0-9-]{0,31}$/;
const GROUP_PATTERN = /^[A-Za-z0-9._@ *-]+$/;
const ENTRY_KEYS = ['base_url', 'name', 'class', 'window_tokens', 'api_key_file', 'local_http', 'check', 'project_groups', 'display'];
const RULE_KEYS = ['groups', 'use', 'checks'];
const ACCESS_KEYS = ['restricted', 'rules', 'none'];
const PROJECT = '{project}';
// A stricter class is later: a conversation may move to the same class or a later one.
const STRICTNESS: Record<ModelClass, number> = { general: 0, restricted: 1 };

function address(raw: string, where: string, anyPort: boolean): { base_url: string; host_suffix?: string } {
  const parts = raw.split(PROJECT).length - 1;
  if (parts === 0) {
    if (/[{}]/.test(raw)) fail(`${where}.base_url may use only ${PROJECT}`);
    return { base_url: url(raw, `${where}.base_url`, anyPort, `${where}.local_http`) };
  }
  if (parts > 1) fail(`${where}.base_url may have ${PROJECT} only once`);
  if (!/^https:\/\//i.test(raw)) fail(`${where}.base_url with ${PROJECT} must be an https address`);
  if (!raw.startsWith(`https://${PROJECT}.`)) fail(`${where}.base_url must have ${PROJECT} as the whole first label of the host`);
  if (/[{}]/.test(raw.replace(PROJECT, ''))) fail(`${where}.base_url may use only ${PROJECT}`);
  const filled = url(raw.replace(PROJECT, 'x'), `${where}.base_url`, anyPort, `${where}.local_http`);
  const parsed = new URL(filled);
  if (parsed.username + parsed.password !== '') fail(`${where}.base_url must not hold a user name or password`);
  return { base_url: raw.replace(/\/+$/, ''), host_suffix: parsed.hostname.slice(1) };
}

function groupPatterns(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string' && v !== '')) fail(`${where} must be a list of group names`);
  for (const pattern of value as string[]) {
    if (!GROUP_PATTERN.test(pattern)) fail(`${where}: the group name ${JSON.stringify(pattern)} may hold only letters, digits, . _ @ - space and *`);
  }
  return value as string[];
}

function entry(id: string, raw: unknown, global: { keep_results: number; bytes_per_token: number }, development: boolean): ModelEntry {
  const where = `models.${id}`;
  if (!ENTRY_ID.test(id)) fail(`${where}: an entry name starts with a lowercase letter and holds lowercase letters, digits and -, at most 32 characters`);
  if (!isRecord(raw)) fail(`${where} must be a mapping`);
  for (const key of Object.keys(raw)) {
    if (!ENTRY_KEYS.includes(key)) fail(`unknown setting ${where}.${key}`);
  }
  if (raw.class !== 'general' && raw.class !== 'restricted') fail(`${where}.class must be general or restricted`);
  const entryClass: ModelClass = raw.class;
  if (raw.window_tokens === undefined) fail(`${where}.window_tokens is required`);
  const window = positive(raw.window_tokens, `${where}.window_tokens`, 0);
  const context = contextSettings({ window_tokens: window, keep_results: global.keep_results, bytes_per_token: global.bytes_per_token });
  const room = window - context.reply_tokens;
  if (room <= 0 || context.clear_after_tokens >= room || context.step_tokens >= room) fail(`${where}.window_tokens is too small`);
  const localHttp = flag(raw.local_http, `${where}.local_http`, false);
  const found = address(text(raw.base_url, `${where}.base_url`), where, localHttp || development);
  if (localHttp && !/^http:/i.test(found.base_url)) fail(`${where}.local_http is only for an http address on this host`);
  const hasProject = found.host_suffix !== undefined;
  if (hasProject && raw.project_groups === undefined) fail(`${where}.project_groups is required with ${PROJECT} in base_url`);
  if (!hasProject && raw.project_groups !== undefined) fail(`${where}.project_groups is only for a base_url with ${PROJECT}`);
  const projectGroups = hasProject ? text(raw.project_groups, `${where}.project_groups`) : undefined;
  if (projectGroups !== undefined) {
    try {
      new RegExp(`^(?:${projectGroups})$`);
    } catch {
      fail(`${where}.project_groups must be a regular expression`);
    }
  }
  const display = raw.display === undefined ? undefined : text(raw.display, `${where}.display`);
  if (display !== undefined && display.length > 60) fail(`${where}.display may be at most 60 characters`);
  return {
    id,
    base_url: found.base_url,
    name: text(raw.name, `${where}.name`),
    ...(display === undefined ? {} : { display }),
    class: entryClass,
    context,
    ...(raw.api_key_file === undefined ? {} : { api_key_file: keyFile(raw.api_key_file, `${where}.api_key_file`) }),
    ...(localHttp ? { local_http: true } : {}),
    check: raw.check === undefined ? id : text(raw.check, `${where}.check`),
    ...(projectGroups === undefined ? {} : { project_groups: projectGroups }),
    ...(found.host_suffix === undefined ? {} : { host_suffix: found.host_suffix }),
  };
}

function rule(raw: unknown, where: string, entries: Record<string, ModelEntry>, restricted: boolean): AccessRule {
  if (!isRecord(raw)) fail(`${where} must be a mapping`);
  for (const key of Object.keys(raw)) {
    if (!RULE_KEYS.includes(key)) fail(`unknown setting ${where}.${key}`);
  }
  if (raw.groups === undefined && restricted) fail(`${where}.groups is required in a restricted rule`);
  const groups = raw.groups === undefined ? [] : groupPatterns(raw.groups, `${where}.groups`);
  if (raw.groups !== undefined && groups.length === 0) fail(`${where}.groups must list at least one group`);
  if (!Array.isArray(raw.use) || raw.use.length === 0 || !raw.use.every((v) => typeof v === 'string')) fail(`${where}.use must list at least one model`);
  const use = raw.use as string[];
  for (const id of use) {
    if (!Object.hasOwn(entries, id)) fail(`${where}.use names ${id}, which is not in models`);
    if (restricted && entries[id]!.class !== 'restricted') fail(`${where}.use names ${id}, which is not class: restricted`);
  }
  if (raw.checks !== undefined && (!Array.isArray(raw.checks) || !raw.checks.every((v) => typeof v === 'string'))) fail(`${where}.checks must be a list of models`);
  const checks = (raw.checks ?? []) as string[];
  for (const id of checks) {
    if (!Object.hasOwn(entries, id)) fail(`${where}.checks names ${id}, which is not in models`);
    if (restricted && entries[id]!.class !== 'restricted') fail(`${where}.checks names ${id}, which is not class: restricted`);
  }
  return { groups, use, checks };
}

/** The models and model_access settings. Any mistake turns the app off. */
export function parseCatalog(models: unknown, access: unknown, global: { keep_results: number; bytes_per_token: number }, development: boolean): ModelCatalog {
  if (!isRecord(models) || Object.keys(models).length === 0) fail('models must be a mapping of at least one model');
  if (access === undefined) fail('models needs model_access, saying who may use which');
  if (!isRecord(access)) fail('model_access must be a mapping');
  const entries: Record<string, ModelEntry> = {};
  for (const [id, raw] of Object.entries(models)) entries[id] = entry(id, raw, global, development);
  for (const found of Object.values(entries)) {
    const where = `models.${found.id}.check`;
    if (!Object.hasOwn(entries, found.check)) fail(`${where} names ${found.check}, which is not in models`);
    const checker = entries[found.check]!;
    if (STRICTNESS[checker.class] < STRICTNESS[found.class]) fail(`${where} names ${found.check}, which has a less strict class than ${found.id}`);
    if ((checker.host_suffix !== undefined) !== (found.host_suffix !== undefined)) fail(`${where} may name a ${PROJECT} model only from a ${PROJECT} model, and a plain one only from a plain one`);
  }
  for (const key of Object.keys(access)) {
    if (!ACCESS_KEYS.includes(key)) fail(`unknown setting model_access.${key}`);
  }
  const list = (value: unknown, name: string, restricted: boolean): AccessRule[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) fail(`model_access.${name} must be a list`);
    return value.map((raw, at) => rule(raw, `model_access.${name}[${at}]`, entries, restricted));
  };
  const restricted = list(access.restricted, 'restricted', true);
  const rules = list(access.rules, 'rules', false);
  // The check reads what the user's answer reads, so it may not run on a model the user's rules would not allow.
  for (const found of Object.values(entries)) {
    if (found.check === found.id) continue;
    for (const [name, list] of [['restricted', restricted], ['rules', rules]] as const) {
      list.forEach((each, at) => {
        if (each.use.includes(found.id) && !each.use.includes(found.check) && !each.checks.includes(found.check)) {
          fail(`models.${found.id}.check names ${found.check}, but model_access.${name}[${at}] lists ${found.id} without ${found.check} in use or checks; the check would run on a model that rule does not allow`);
        }
      });
    }
  }
  return {
    entries,
    access: {
      restricted,
      rules,
      ...(access.none === undefined ? {} : { none: text(access.none, 'model_access.none') }),
    },
  };
}
