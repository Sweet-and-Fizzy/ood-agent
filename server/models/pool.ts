// Chooses the live catalog entry a conversation uses: the first available entry
// the user may use, kept for the whole conversation through its pin, and moved
// only to the same class or a stricter one. Down state and clients are shared
// by every profile in the process.
import { homedir } from 'node:os';
import { ModelClient, ModelError } from '../model/client.js';
import { readKeyFile } from '../settings.js';
import { addressFor, NO_MODEL, projectsFor, type Access } from './access.js';
import type { Pin } from '../../shared/conversation.js';
import type { ModelCatalog, ModelClass, ModelEntry } from './catalog.js';

export type { Pin };

export interface Choice {
  entry: ModelEntry;
  project?: string;
  host: string;
  client: Pick<ModelClient, 'reply'>;
  check: { client: Pick<ModelClient, 'reply'>; name: string };
  moved?: { from: string; why: 'unavailable' | 'access' };
}

export type Refusal = {
  reason: 'unavailable' | 'access_changed' | 'choose_project' | 'no_model' | 'misconfigured';
  message: string;
  projects?: string[];
};

/** What a selection needs besides the access: whether reads are checked at all (the profile's setting). */
interface Ctx {
  groups: string[];
  timeoutMs: number;
  /** When false, the check entry needs no key and no project, and nothing is sent to it. */
  checking: boolean;
  /** The entries the user's rules allow for checks; unset allows any. */
  checkable?: string[];
}

export type Selection = { ok: true; choice: Choice; pin: Pin } | ({ ok: false } & Refusal);

export interface PoolOptions {
  home?: string;
  now?: () => number;
  downSeconds?: number;
  makeClient?: (o: { baseURL: string; model: string; apiKey?: string; timeoutMs: number; maxTokens?: number }) => Pick<ModelClient, 'reply'>;
}

const RANK: Record<ModelClass, number> = { general: 0, restricted: 1 };
const UNAVAILABLE = 'The model this conversation uses is unavailable right now. Try again later, or start a new conversation.';
const ACCESS_CHANGED = "Your access to models has changed, so this conversation can't continue. Start a new conversation.";
const MISCONFIGURED = "The model isn't set up correctly for your account. Contact your site's support.";
const CHOOSE_PROJECT = 'Choose which project to use for this conversation.';

type Skip = 'down' | 'key';
type Key = { ok: true; key: string | undefined } | { ok: false };

function isClass(value: unknown): value is ModelClass {
  return value === 'general' || value === 'restricted';
}

export class ModelPool {
  private readonly home: string;
  private readonly now: () => number;
  private readonly downMs: number;
  private readonly makeClient: NonNullable<PoolOptions['makeClient']>;
  /** Entry and project, to the time the entry may be tried again. A whole-entry mark has no project. */
  private readonly down = new Map<string, number>();
  /** Entries whose key could not be read, to the time the key is tried again. */
  private readonly keyFailed = new Map<string, number>();
  /** Entries whose current key failure has been logged. */
  private readonly logged = new Set<string>();
  /** One client per entry, project, timeout and role; replaced when its key is rotated. */
  private readonly clients = new Map<string, { apiKey: string | undefined; client: Pick<ModelClient, 'reply'> }>();

  constructor(
    private readonly catalog: ModelCatalog,
    options: PoolOptions = {},
  ) {
    this.home = options.home ?? homedir();
    this.now = options.now ?? Date.now;
    this.downMs = (options.downSeconds ?? 60) * 1000;
    this.makeClient = options.makeClient ?? ((o) => new ModelClient(o));
  }

  /** Whether a failed reply means the entry is out of service, so the next entry should be tried. */
  static failsOver(error: ModelError): boolean {
    if (error.kind !== 'failed' || error.tooLong) return false;
    if (error.network === true) return true;
    const status = error.status;
    return status !== undefined && (status === 408 || status === 429 || (status >= 500 && status <= 599));
  }

  markDown(entry: string, project?: string): void {
    this.down.set(`${entry}|${project ?? ''}`, this.now() + this.downMs);
  }

  select(input: { access: Access; groups: string[]; pin?: unknown; project?: string; timeoutMs: number; checking: boolean }): Selection {
    const { access } = input;
    if (!access.ok) return { ok: false, reason: 'no_model', message: access.message };
    const pin = this.readPin(input.pin);
    const ctx: Ctx = { groups: input.groups, timeoutMs: input.timeoutMs, checking: input.checking, ...(access.checkable ? { checkable: access.checkable } : {}) };
    return pin === undefined ? this.fresh({ ...ctx, ...(input.project !== undefined ? { project: input.project } : {}) }, access) : this.pinned(ctx, access, pin);
  }

  /** The projects to offer, only when select would use a {project} entry first and there are two or more. */
  projectChoices(input: { access: Access; groups: string[]; checking: boolean }): string[] | undefined {
    if (!input.access.ok) return undefined;
    for (const id of input.access.entries) {
      const entry = this.catalog.entries[id];
      if (entry === undefined) continue;
      if (entry.host_suffix === undefined) {
        if (this.status(entry, undefined, input.checking) === 'ok') return undefined;
        continue;
      }
      const projects = projectsFor(entry, input.groups);
      if (projects.length === 0 || this.status(entry, undefined, input.checking) !== 'ok') continue;
      return projects.length >= 2 ? projects : undefined;
    }
    return undefined;
  }

  /** The entry a new conversation would use first: the first in the user's list that can be used now. */
  firstEntry(input: { access: Access; groups: string[]; checking: boolean }): string | undefined {
    if (!input.access.ok) return undefined;
    for (const id of input.access.entries) {
      const entry = this.catalog.entries[id];
      if (entry === undefined) continue;
      if (entry.host_suffix !== undefined) {
        // Usable when it has a project whose endpoint is not down.
        const projects = projectsFor(entry, input.groups).filter((project) => this.status(entry, project, input.checking) === 'ok');
        if (projects.length > 0) return id;
        continue;
      }
      if (this.status(entry, undefined, input.checking) === 'ok') return id;
    }
    return undefined;
  }

  private fresh(input: Ctx & { project?: string }, access: { entries: string[] }): Selection {
    const skipped = new Set<Skip>();
    for (const id of access.entries) {
      const entry = this.catalog.entries[id];
      if (entry === undefined) continue;
      let project: string | undefined;
      if (entry.host_suffix !== undefined) {
        const projects = projectsFor(entry, input.groups);
        if (projects.length === 0) continue;
        if (projects.length === 1) project = projects[0];
        else if (input.project !== undefined && projects.includes(input.project)) project = input.project;
        else {
          const state = this.status(entry, undefined, input.checking);
          if (state !== 'ok') {
            skipped.add(state);
            continue;
          }
          return { ok: false, reason: 'choose_project', message: CHOOSE_PROJECT, projects };
        }
      }
      const got = this.attempt(entry, project, input);
      if (typeof got === 'string') {
        skipped.add(got);
        continue;
      }
      return { ok: true, choice: got, pin: { entry: id, class: entry.class, ...(project !== undefined ? { project } : {}) } };
    }
    return this.none(skipped, { ok: false, reason: 'no_model', message: NO_MODEL });
  }

  private pinned(input: Ctx, access: { entries: string[] }, pin: { entry: string; class: ModelClass; project?: string }): Selection {
    // A pin is written only from the pin select() returned, so a pin naming an entry the catalog no longer has
    // can take its floor only from its stored class.
    const found = this.catalog.entries[pin.entry];
    // The stricter of the stored class and the catalog's applies; the stored pin is only a claim.
    const floor = found !== undefined && RANK[found.class] > RANK[pin.class] ? found.class : pin.class;
    const kept = found !== undefined && access.entries.includes(found.id) && RANK[found.class] >= RANK[floor] ? found : undefined;

    // A pin with a project never moves: its entry is a {project} entry the user may still use with that project, or access changed.
    if (found?.host_suffix !== undefined || pin.project !== undefined) {
      if (found?.host_suffix === undefined || kept === undefined || pin.project === undefined || !projectsFor(kept, input.groups).includes(pin.project)) {
        return { ok: false, reason: 'access_changed', message: ACCESS_CHANGED };
      }
      const got = this.attempt(kept, pin.project, input);
      if (typeof got === 'string') return { ok: false, reason: 'unavailable', message: UNAVAILABLE };
      return { ok: true, choice: got, pin: { entry: kept.id, class: kept.class, project: pin.project } };
    }

    const skipped = new Set<Skip>();
    // An entry that is down is replaced only by one of the same class. A stricter class is for a user whose access
    // changed: the pinned entry is no longer theirs, or they became restricted.
    const why: 'unavailable' | 'access' = kept === undefined ? 'access' : 'unavailable';
    if (kept !== undefined) {
      const got = this.attempt(kept, undefined, input);
      if (typeof got !== 'string') return { ok: true, choice: got, pin: { entry: kept.id, class: kept.class } };
      skipped.add(got);
    }
    let allowed = false;
    for (const id of access.entries) {
      const entry = this.catalog.entries[id];
      if (entry === undefined || entry.host_suffix !== undefined || id === kept?.id || RANK[entry.class] < RANK[floor]) continue;
      if (kept !== undefined && RANK[entry.class] !== RANK[floor]) continue;
      allowed = true;
      const got = this.attempt(entry, undefined, input);
      if (typeof got === 'string') {
        skipped.add(got);
        continue;
      }
      return { ok: true, choice: { ...got, moved: { from: pin.entry, why } }, pin: { entry: id, class: entry.class } };
    }
    return this.none(skipped, kept !== undefined || allowed ? { ok: false, reason: 'unavailable', message: UNAVAILABLE } : { ok: false, reason: 'access_changed', message: ACCESS_CHANGED });
  }

  /** Nothing was usable: down entries mean try later; entries skipped only for their keys mean the site must fix something. */
  private none(skipped: Set<Skip>, otherwise: Selection & { ok: false }): Selection {
    if (skipped.has('down')) return { ok: false, reason: 'unavailable', message: UNAVAILABLE };
    if (skipped.has('key')) return { ok: false, reason: 'misconfigured', message: MISCONFIGURED };
    return otherwise;
  }

  private readPin(raw: unknown): { entry: string; class: ModelClass; project?: string } | undefined {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
    const { entry, class: stored, project } = raw as Record<string, unknown>;
    if (typeof entry !== 'string') return undefined;
    return { entry, class: isClass(stored) ? stored : 'general', ...(typeof project === 'string' ? { project } : {}) };
  }

  private isDown(entry: string, project: string | undefined): boolean {
    const at = this.now();
    const until = (key: string): boolean => (this.down.get(key) ?? 0) > at;
    return until(`${entry}|`) || (project !== undefined && until(`${entry}|${project}`));
  }

  private key(entry: ModelEntry): Key {
    const at = this.now();
    if ((this.keyFailed.get(entry.id) ?? 0) > at) return { ok: false };
    try {
      const key = readKeyFile(entry.api_key_file, this.home);
      this.keyFailed.delete(entry.id);
      this.logged.delete(entry.id);
      return { ok: true, key };
    } catch (error) {
      this.keyFailed.set(entry.id, at + this.downMs);
      if (!this.logged.has(entry.id)) {
        this.logged.add(entry.id);
        process.stderr.write(`ood-agent: models: ${entry.id}: ${(error as Error).message}\n`);
      }
      return { ok: false };
    }
  }

  private checkEntry(entry: ModelEntry): ModelEntry | undefined {
    return this.catalog.entries[entry.check];
  }

  /**
   * Whether the entry can be used now, from its down state and the keys it and its check need. `checkable` is
   * applied in attempt(), where with several restricted rules it is an intersection. This only reports availability,
   * and can skip it because catalog.ts refuses at load any rule that lists an entry without its check in `use` or `checks`.
   */
  private status(entry: ModelEntry, project: string | undefined, checking: boolean): 'ok' | Skip {
    if (this.isDown(entry.id, project)) return 'down';
    if (!this.key(entry).ok) return 'key';
    if (!checking) return 'ok';
    const check = this.checkEntry(entry);
    if (check === undefined) return 'key';
    if (check.id !== entry.id && !this.key(check).ok) return 'key';
    return 'ok';
  }

  private attempt(entry: ModelEntry, project: string | undefined, input: Ctx): Choice | Skip {
    const { timeoutMs, groups } = input;
    if (this.isDown(entry.id, project)) return 'down';
    const own = this.key(entry);
    if (!own.ok) return 'key';
    const host = new URL(addressFor(entry, project)).hostname;
    const conversation = this.client(entry, project, timeoutMs, own.key, true);
    // With the check off nothing is sent to the check entry, so its key and project are not needed.
    if (!input.checking) return { entry, ...(project !== undefined ? { project } : {}), host, client: conversation, check: { client: conversation, name: entry.name } };
    const check = this.checkEntry(entry);
    const theirs = check !== undefined && check.id !== entry.id ? this.key(check) : own;
    if (check === undefined || !theirs.ok) return 'key';
    // The check may run only on an entry the user's rules allow, for chat or for checks.
    if (check.id !== entry.id && input.checkable !== undefined && !input.checkable.includes(check.id)) return 'key';
    const checkProject = check.host_suffix !== undefined ? project : undefined;
    // Only the check entry's own pattern may send its key to a project's host; a project the entry accepted proves nothing about it.
    if (check.host_suffix !== undefined && (checkProject === undefined || !projectsFor(check, groups).includes(checkProject))) return 'key';
    return {
      entry,
      ...(project !== undefined ? { project } : {}),
      host,
      client: conversation,
      check: { client: this.client(check, checkProject, timeoutMs, theirs.key, false), name: check.name },
    };
  }

  private client(entry: ModelEntry, project: string | undefined, timeoutMs: number, apiKey: string | undefined, forConversation: boolean): Pick<ModelClient, 'reply'> {
    const id = JSON.stringify([entry.id, project ?? null, timeoutMs, forConversation]);
    const cached = this.clients.get(id);
    if (cached !== undefined && cached.apiKey === apiKey) return cached.client;
    const client = this.makeClient({
      baseURL: addressFor(entry, project),
      model: entry.name,
      timeoutMs,
      ...(apiKey !== undefined ? { apiKey } : {}),
      // Only the conversation's own replies are capped; the injection check never was.
      ...(forConversation && entry.context.max_tokens !== undefined ? { maxTokens: entry.context.max_tokens } : {}),
    });
    this.clients.set(id, { apiKey, client });
    return client;
  }
}
