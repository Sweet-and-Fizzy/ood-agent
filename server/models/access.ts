// Who may use which catalog entries, and the address a {project} entry resolves to.
import type { AccessRule, ModelCatalog, ModelEntry } from './catalog.js';

/** `entries` are for chat; `checkable` are the entries the injection check may run on: the rules' `use` and `checks`. */
export type Access = { ok: true; entries: string[]; restricted: boolean; checkable: string[] } | { ok: false; message: string };

export const NO_MODEL = 'No model is set up for your account.';

const SAFE_PROJECT = /^[a-z0-9-]{1,63}$/;

const PATTERNS = new Map<string, RegExp>();

/** A group pattern matches a whole group name; `*` stands for any run of characters. Compiled once per pattern and case rule. */
function compiled(pattern: string, ignoreCase: boolean): RegExp {
  const key = `${ignoreCase ? 'i' : 's'}|${pattern}`;
  let found = PATTERNS.get(key);
  if (found === undefined) {
    const source = pattern.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    found = new RegExp(`^(?:${source})$`, ignoreCase ? 'is' : 's');
    PATTERNS.set(key, found);
  }
  return found;
}

/** A rule without groups matches everyone. */
function applies(rule: AccessRule, groups: string[], ignoreCase: boolean): boolean {
  return rule.groups.length === 0 || rule.groups.some((pattern) => groups.some((group) => compiled(pattern, ignoreCase).test(group)));
}

/**
 * The models the user may use. Ordinary rules read the live group list only. Restricted rules are decided over the
 * live list together with the groups the process started with, and ignore case, because a partial or differently
 * cased list must never move someone out of a restricted rule.
 */
export function resolveAccess(catalog: ModelCatalog, live: string[], fixed: string[] = []): Access {
  const { restricted, rules, none } = catalog.access;
  const refusal: Access = { ok: false, message: none ?? NO_MODEL };
  const every = [...live, ...fixed];
  const hit = restricted.filter((rule) => applies(rule, every, true));
  if (hit.length > 0) {
    const common = hit[0]!.use.filter((id) => hit.every((rule) => rule.use.includes(id)));
    const checkable = [...new Set(hit.flatMap((rule) => [...rule.use, ...rule.checks]))].filter((id) => hit.every((rule) => rule.use.includes(id) || rule.checks.includes(id)));
    return common.length === 0 ? refusal : { ok: true, entries: [...new Set(common)], restricted: true, checkable };
  }
  const first = rules.find((rule) => applies(rule, live, false));
  return first === undefined ? refusal : { ok: true, entries: [...first.use], restricted: false, checkable: [...new Set([...first.use, ...first.checks])] };
}

/** The user's project names for a {project} entry: full matches of its pattern that are safe as one host label. */
export function projectsFor(entry: ModelEntry, groups: string[]): string[] {
  if (entry.project_groups === undefined) return [];
  const pattern = new RegExp(`^(?:${entry.project_groups})$`);
  const found = new Set<string>();
  for (const group of groups) {
    if (!pattern.test(group)) continue;
    const project = group.toLowerCase();
    if (SAFE_PROJECT.test(project)) found.add(project);
  }
  return [...found].sort();
}

/** The address to call for an entry, with the project filled in for a {project} entry. Throws on a missing or unsafe project. */
export function addressFor(entry: ModelEntry, project: string | undefined): string {
  if (entry.host_suffix === undefined) return entry.base_url;
  if (project === undefined || !SAFE_PROJECT.test(project)) throw new Error(`${entry.id} needs a valid project name`);
  const filled = entry.base_url.replace('{project}', project);
  const parsed = new URL(filled);
  if (parsed.hostname !== `${project}${entry.host_suffix}`) throw new Error(`${entry.id} would not stay on its own host`);
  return filled;
}
