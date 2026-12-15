// The HTTP side: the page, the conversation endpoints and the run stream.
// Mounted under PASSENGER_BASE_URI. Every request that changes something
// must come from a page on the portal's own origin, with a JSON body.
import { readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { BaseEvent } from '@ag-ui/core';
import { Emitter } from '../agent/emitter.js';
import { aguiMessages } from '../agent/history.js';
import { Refusal, accessFor, readRunInput, regenerateRefusal, type Runner, type RunnerModels, type StartServer } from '../agent/run.js';
import { GroupsUnavailable } from '../models/groups.js';
import { checkToken, connectedFor, isBroken, type Connections, type Credential } from '../connect.js';
import { SignIns, SignInError, exchange, giveBack, revoke, type Attempt } from '../oauth.js';
import { PROFILE_NAME, type OAuth, type Settings, type ToolServer } from '../settings.js';
import { NotFound, isConversationId, type Store } from '../store/conversations.js';
import { LockTimeout } from '../store/locks.js';
import type { ToolChild } from '../tools/child.js';
import { displayName } from '../tools/names.js';
import { exportFileName, exportMarkdown } from '../agent/export.js';
import { HIDDEN_IN_TITLE, summaryOf, turnAnswerIds, type Conversation } from '../../shared/conversation.js';

export const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  // PNG export draws a chart's SVG through an object URL the page made.
  "img-src 'self' blob:",
  "font-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const HEARTBEAT_MS = 15_000;
const MAX_BODY_BYTES = 256 * 1024;
const PROBE_TTL_MS = 60_000;
/** xdmod-mcp takes a token of printable ASCII without spaces, at most this long. */
const MAX_TOKEN_BYTES = 4096;
/**
 * The longest authorization code taken back. Some providers' codes are signed
 * tokens: Atlassian's run to about 2,200 characters. Kept well under the 8 KB
 * request line Apache and the per-user nginx allow, so a longer one reaches
 * the app and is logged rather than refused in front of it.
 */
const MAX_CODE_LENGTH = 4096;

export type AppState =
  | {
      enabled: true;
      settings: Settings;
      store: Store;
      runner: Runner;
      connections: Connections;
      probe: StartServer;
      /** With a catalog of models: what the page's project choice is read from. */
      models?: RunnerModels;
      /**
       * The settings and runner for an Open OnDemand profile. A name the
       * settings do not define, or none, gives the top-level ones.
       */
      profiled?: (profile: string | undefined) => { settings: Settings; runner: Runner; profile?: string };
    }
  | { enabled: false; reason: string };

/** The header the page sends with the user's Open OnDemand profile, as the Dashboard chose it. */
export const PROFILE_HEADER = 'x-ood-profile';

/** The profile the page says the user is in; undefined when absent or not a profile name. */
function profileOf(req: IncomingMessage): string | undefined {
  const value = req.headers[PROFILE_HEADER];
  return typeof value === 'string' && PROFILE_NAME.test(value) ? value : undefined;
}

function profiled(state: Extract<AppState, { enabled: true }>, req: IncomingMessage): { settings: Settings; runner: Runner; profile?: string } {
  return state.profiled ? state.profiled(profileOf(req)) : { settings: state.settings, runner: state.runner };
}

export interface AppOptions {
  /** PASSENGER_BASE_URI, such as /pun/sys/ood-agent. */
  base: string;
  /** The directory holding the built page files. */
  publicDir: string;
  state: AppState;
  heartbeatMs?: number;
  /** The Unix user a connected token must belong to; the process's own by default. */
  username?: string;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
  if (body === undefined) {
    res.writeHead(status, headers);
    res.end();
    return;
  }
  const json = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(json);
}

/** An http or https origin's host, with the scheme's default port left out. */
function authorityOf(origin: string | undefined): string | undefined {
  if (!origin) return undefined;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    return url.host.toLowerCase();
  } catch {
    return undefined;
  }
}

function withoutDefaultPort(host: string): string {
  return host.trim().toLowerCase().replace(/:(80|443)$/, '');
}

/**
 * Refuses a request that a page on another site could have sent. Requests
 * that change something must carry an Origin naming this host, as Host or
 * the forwarded host gives it. Only the last forwarded host counts: each
 * proxy appends the host it saw, so anything before the last may have come
 * from the client. This is ood-api's rule, except that a missing Origin is
 * refused, since every browser that runs the page sends one.
 */
function checkSite(req: IncomingMessage, changes: boolean): void {
  const site = req.headers['sec-fetch-site'];
  const allowed = changes ? ['same-origin'] : ['same-origin', 'none'];
  if (site !== undefined && !allowed.includes(site)) throw new HttpError(403, 'requests from other sites are refused');
  if (!changes) return;
  const origin = authorityOf(req.headers.origin);
  if (!origin) throw new HttpError(403, 'requests without an Origin are refused');
  const forwarded = String(req.headers['x-forwarded-host'] ?? '').split(',').at(-1);
  const hosts = [req.headers.host, forwarded].filter((h): h is string => !!h && h.trim() !== '').map(withoutDefaultPort);
  if (!hosts.includes(origin)) throw new HttpError(403, 'requests from other sites are refused');
}

// The ACCESS agent's words for these, which its clients look for.
const THREAD_NOT_FOUND = 'Thread not found';
export const RUN_ACTIVE = 'A run is already active on this thread';

const TITLE_MAX = 120;

/** A conversation's ratings by answer id, so a reload shows what was chosen. */
function ratingsOf(c: Conversation): Record<string, string> {
  return Object.fromEntries(c.messages.flatMap((m) => (m.role === 'assistant' && m.rating ? [[m.id, m.rating]] : [])));
}

/** A change to how a conversation is filed: its name, its pin, whether it is archived. */
function readFiling(body: unknown): { title?: string; pinned?: boolean; archived?: boolean } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'the body must be an object');
  const filing: { title?: string; pinned?: boolean; archived?: boolean } = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === 'title') {
      if (typeof value !== 'string') throw new HttpError(400, 'title must be text');
      const title = value.replace(/\s+/g, ' ').trim();
      // Control, direction-changing and invisible characters would let a name hide what it says.
      if (title === '' || title.length > TITLE_MAX || new RegExp(HIDDEN_IN_TITLE.source).test(title)) {
        throw new HttpError(400, `title must be 1 to ${TITLE_MAX} visible characters`);
      }
      filing.title = title;
    } else if (key === 'pinned' || key === 'archived') {
      if (typeof value !== 'boolean') throw new HttpError(400, `${key} must be true or false`);
      filing[key] = value;
    } else throw new HttpError(400, `unknown field ${key}`);
  }
  return filing;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const type = String(req.headers['content-type'] ?? '');
  if (!/^application\/json\s*(;|$)/i.test(type)) throw new HttpError(415, 'the body must be JSON');
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    size += (part as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'the request is too large');
    parts.push(part as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw new HttpError(400, 'the body is not valid JSON');
  }
}

type Connectable = ToolServer & { connect: NonNullable<ToolServer['connect']> };

/** The servers the site gave a `connect` section, by name. */
function connectServers(settings: Settings): [string, Connectable][] {
  return Object.entries(settings.servers).filter((entry): entry is [string, Connectable] => entry[1].connect !== undefined);
}

/**
 * The one connectable server the first release's page knew, which it
 * addressed as connect/xdmod whatever the server was called: only when the
 * site has exactly one, and the profile in use keeps it.
 */
function legacyServer(site: Settings, settings: Settings): [string, Connectable] | undefined {
  const all = connectServers(site);
  if (all.length !== 1 || all[0]![1].connect.sign_in !== 'token') return undefined;
  return connectServers(settings).find(([name]) => name === all[0]![0]);
}

/** The server a connect path names, from the settings the profile in use leaves. */
function connectServer(site: Settings, settings: Settings, name: string): [string, Connectable] | undefined {
  const named = connectServers(settings).find(([server]) => server === name);
  if (named) return named;
  if (name !== 'xdmod' || Object.hasOwn(site.servers, 'xdmod')) return undefined;
  return legacyServer(site, settings);
}

/** A connect body's token, trimmed, or the reason it is refused. The reason never quotes the token. */
function readToken(body: unknown, display: string): { token: string; acceptWarning: boolean } | { error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'the body must be an object' };
  const { token, accept_warning: acceptWarning } = body as { token?: unknown; accept_warning?: unknown };
  if (typeof token !== 'string') return { error: 'token must be text' };
  if (acceptWarning !== undefined && typeof acceptWarning !== 'boolean') return { error: 'accept_warning must be true or false' };
  const trimmed = token.trim();
  if (trimmed === '') return { error: `Paste your ${display} token.` };
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_TOKEN_BYTES) return { error: `That is longer than a token can be here, which is at most ${MAX_TOKEN_BYTES} characters.` };
  if (/[^\x21-\x7e]/.test(trimmed)) return { error: `That is not a ${display} token: a token has no spaces or special characters.` };
  return { token: trimmed, acceptWarning: acceptWarning === true };
}

function page(name: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${name.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)}</title>
<link rel="stylesheet" href="assets/app.css">
<script type="module" src="assets/app.js"></script>
</head>
<body>
<ood-agent-chat></ood-agent-chat>
</body>
</html>
`;
}

const ASSET_TYPES: Record<string, string> = {
  'app.js': 'text/javascript; charset=utf-8',
  'widget.js': 'text/javascript; charset=utf-8',
  // Split from app.js by the build: the chart module, loaded when a chart is
  // first shown, and the code the two share.
  'chart.js': 'text/javascript; charset=utf-8',
  'chunk.js': 'text/javascript; charset=utf-8',
  'app.css': 'text/css; charset=utf-8',
};

const LOG_HOST = /^[A-Za-z0-9.-]{1,253}$/;
const LOG_PROJECT = /^[a-z0-9-]{1,63}$/;

/** Entry, host and project for the rating log. They come from a file the user can write, so only values that pass their own checks are written. */
function loggedModel(answered: { entry: string; host: string; project?: string }, entries: Record<string, unknown>): string {
  const entry = typeof answered.entry === 'string' && Object.hasOwn(entries, answered.entry) ? answered.entry : 'unknown';
  const host = typeof answered.host === 'string' && LOG_HOST.test(answered.host) ? answered.host : 'unknown';
  const project = typeof answered.project === 'string' && LOG_PROJECT.test(answered.project) ? ` project=${answered.project}` : '';
  return `${entry} host=${host}${project}`;
}

/** The names to show for the models that answered a conversation, which the user may no longer be able to use; the id for one the catalog no longer has. */
function modelNamesIn(c: Conversation, entries: Record<string, { display?: string }>): Record<string, string> {
  const names: Record<string, string> = {};
  for (const message of c.messages) {
    if (message.role !== 'assistant' || !message.model) continue;
    for (const id of [message.model.entry, message.model.moved_from]) {
      if (typeof id === 'string' && !Object.hasOwn(names, id)) names[id] = Object.hasOwn(entries, id) ? (entries[id]!.display ?? id) : id;
    }
  }
  return names;
}

export function createApp(options: AppOptions): RequestListener & {
  activeRuns: Map<string, { runId: string; stop: AbortController }>;
  stopTurns(reason: string, waitMs: number): Promise<string[]>;
} {
  const base = options.base.replace(/\/+$/, '');
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  const activeRuns = new Map<string, { runId: string; stop: AbortController }>();
  let admitting = 0;
  let probe: { at: number; result: Promise<boolean> } | undefined;

  const toolsAvailable = (): Promise<boolean> => {
    const state = options.state;
    if (!state.enabled) return Promise.resolve(false);
    if (probe && Date.now() - probe.at < PROBE_TTL_MS) return probe.result;
    const result = (async () => {
      let child: ToolChild | undefined;
      try {
        child = await state.probe('');
        return (await child.listTools(state.settings.limits.read_seconds * 1000)).length > 0;
      } catch {
        return false;
      } finally {
        child?.close();
      }
    })();
    probe = { at: Date.now(), result };
    return result;
  };

  /** For a site with several models: what the page shows of them, and the projects a new conversation may choose from. Undefined parts when the groups cannot be read. */
  const modelInfo = async (models: RunnerModels | undefined, checking: boolean): Promise<{ projects?: string[]; model?: string; models?: Record<string, string> }> => {
    if (!models) return {};
    try {
      const found = { ...(await accessFor(models)), checking };
      // Only the entries this user may use, so the page never names one they may not.
      const names = found.access.ok ? Object.fromEntries(found.access.entries.flatMap((id) => (Object.hasOwn(models.catalog.entries, id) ? [[id, models.catalog.entries[id]!.display ?? id]] : []))) : {};
      const first = models.pool.firstEntry(found);
      const projects = models.pool.projectChoices(found);
      return { models: names, ...(first !== undefined ? { model: names[first]! } : {}), ...(projects ? { projects } : {}) };
    } catch (error) {
      if (!(error instanceof GroupsUnavailable)) process.stderr.write(`ood-agent: projects: ${error instanceof Error ? error.message : String(error)}\n`);
      return {};
    }
  };

  const config = async (req: IncomingMessage): Promise<unknown> => {
    const state = options.state;
    if (!state.enabled) {
      return { enabled: false, name: 'Assistant', notice: 'The assistant is not available at this site.', welcome: '', starters: [], theme: {}, toolsAvailable: false };
    }
    const { settings } = profiled(state, req);
    const ui = settings.ui;
    const connecting = connectServers(settings);
    const legacy = legacyServer(state.settings, settings);
    const { projects, model, models: modelNames } = await modelInfo(state.models, settings.approvals.injection_check !== 'off');
    return {
      enabled: true,
      name: ui.name,
      welcome: ui.welcome,
      starters: ui.starters,
      theme: ui.theme,
      disclaimer: ui.disclaimer,
      ...(ui.support_url ? { supportUrl: ui.support_url } : {}),
      ...(ui.privacy_url ? { privacyUrl: ui.privacy_url } : {}),
      toolsAvailable: await toolsAvailable(),
      ...(projects ? { projects } : {}),
      ...(modelNames ? { models: modelNames } : {}),
      ...(model !== undefined ? { model } : {}),
      connects: connecting.map(([name, server]) => ({
        name,
        display: server.display,
        ...(server.connect.url ? { url: server.connect.url } : {}),
        sign_in: server.connect.sign_in,
        ...(server.connect.oauth ? { callback: server.connect.oauth.callback } : {}),
        ...(server.connect.note ? { note: server.connect.note } : {}),
        connected: isConnected(state.connections, name, server),
        ...(isBroken(server, state.connections, name) ? { broken: true } : {}),
        verified: state.connections.verified(name),
        ...(state.connections.account(name) ? { account: state.connections.account(name) } : {}),
      })),
      // The first release's page reads this one, and sends to connect/xdmod; kept for a release.
      ...(legacy ? { connect: { display: legacy[1].display, url: legacy[1].connect.url, connected: state.connections.connected(legacy[0]) } } : {}),
      capabilities: { humanInTheLoop: { interrupts: true, approveWithEdits: false } },
    };
  };

  const thread = async (state: Extract<AppState, { enabled: true }>, id: string, req: IncomingMessage): Promise<unknown> => {
    // The profile's runner, so a card keeps the warnings its check gave it.
    const { runner } = profiled(state, req);
    let c = state.store.read(id);
    try {
      if (await runner.settleExpired(id, c)) c = state.store.read(id);
    } catch {
      // Settling is housekeeping; a lock or store problem does not stop the thread from being read.
    }
    return {
      id: c.id,
      title: c.title,
      messages: aguiMessages(c),
      approvals: runner.waiting(c),
      calls: c.calls.map((r) => ({
        id: r.id,
        tool: r.name,
        title: displayName(r.name, r.title),
        arguments: r.arguments,
        state: r.state,
        running: runner.stillRunning(c, r),
        ...(r.outcome ? { outcome: r.outcome } : {}),
      })),
      answering: activeRuns.has(id),
      // So a page that did not start the run can still stop it.
      ...(activeRuns.has(id) ? { runId: activeRuns.get(id)?.runId } : {}),
      // Whether the last answer can be tried again, so the page shows the button only then.
      retry: !activeRuns.has(id) && regenerateRefusal(c) === undefined,
      ratings: ratingsOf(c),
      // The project a catalog conversation is pinned to, so the page can say which.
      ...(c.model?.project !== undefined ? { project: c.model.project } : {}),
      ...(state.models ? { models: modelNamesIn(c, state.models.catalog.entries) } : {}),
    };
  };

  const run = async (state: Extract<AppState, { enabled: true }>, id: string, req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const input = readRunInput(await readJson(req));
    // The profile the run starts in stays with it, even if the page closes.
    const { settings, runner, profile } = profiled(state, req);
    if (profile !== undefined) process.stderr.write(`ood-agent: turn conversation=${id} profile=${profile}\n`);
    // Turns go on after their page closes, so one user could leave many
    // running. The check comes before admission, which saves the message
    // and any approval answers, and a place is held while admission runs,
    // so two requests at once cannot both slip under the limit.
    const most = settings.limits.turns_running;
    if (activeRuns.size + admitting >= most) {
      throw new HttpError(429, `${most === 1 ? 'An answer is' : `${most} answers are`} already being written in other conversations. Wait for one to finish, or open it and stop it, then send this again.`);
    }
    admitting++;
    let admitted: Awaited<ReturnType<typeof runner.admit>>;
    try {
      admitted = await runner.admit(id, input);
    } finally {
      admitting--;
    }
    const stop = new AbortController();
    activeRuns.set(id, { runId: input.runId, stop });
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    });
    res.flushHeaders();
    // The turn belongs to the conversation, not to this connection. When the
    // page goes away, such as when the user follows a link from the Dashboard
    // widget, the turn goes on and is saved as usual; the next page finds the
    // conversation answering and reads it again. Only Stop, through the
    // cancel endpoint, or the turn's own limits end it early.
    const write = (chunk: string): void => {
      if (res.destroyed || res.writableEnded) return;
      res.write(chunk, () => {
        // A failed write means the page has gone; the turn carries on.
      });
    };
    const heartbeat = setInterval(() => write(': keepalive\n\n'), heartbeatMs);
    res.on('close', () => clearInterval(heartbeat));
    const emitter = new Emitter((event: BaseEvent) => write(`data: ${JSON.stringify(event)}\n\n`), id, input.runId);
    try {
      await runner.execute(admitted, emitter, stop.signal);
    } finally {
      clearInterval(heartbeat);
      if (activeRuns.get(id)?.stop === stop) activeRuns.delete(id);
      if (!res.writableEnded) res.end();
    }
  };

  // A user's token for a server: checked, then held only in Connections. No answer
  // and no log line carries it, only whether one is connected.
  const connect = async (state: Extract<AppState, { enabled: true }>, name: string, method: string, req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const { settings } = profiled(state, req);
    const found = connectServer(state.settings, settings, name);
    if (!found) throw new HttpError(404, 'Not Found');
    const [kind, server] = found;
    const oauth = server.connect.oauth;
    if (method === 'GET') {
      return send(res, 200, {
        available: true,
        connected: isConnected(state.connections, kind, server),
        ...(isBroken(server, state.connections, kind) ? { broken: true } : {}),
        verified: state.connections.verified(kind),
        ...(server.connect.url ? { url: server.connect.url } : {}),
        display: server.display,
        sign_in: server.connect.sign_in,
        ...(state.connections.account(kind) ? { account: state.connections.account(kind) } : {}),
        // Pending until the sign-in ends either way, also while its code is traded.
        ...(oauth ? { pending: signIns.pending(kind) || (finishing.get(kind) ?? 0) > 0 } : {}),
      });
    }
    if (method === 'DELETE') {
      const held = state.connections.credential(kind);
      signIns.drop(kind);
      state.connections.clear(kind);
      if (oauth && held) revoke(oauth, held);
      return send(res, 204);
    }
    if (method !== 'PUT') throw new HttpError(405, 'method not allowed');
    if (oauth) {
      // The code the provider showed, pasted, with the state of the sign-in it answers.
      if (oauth.callback !== 'paste') throw new HttpError(405, 'this server signs in by coming back to the portal');
      const body = await readJson(req);
      const pasted = typeof (body as { code?: unknown })?.code === 'string' ? (body as { code: string }).code.trim() : '';
      // The provider's whole address, or code=…, pasted by mistake: the code is in it.
      const code = /(?:^|[?&#])code=([^&#\s]+)/.exec(pasted)?.[1] ?? pasted;
      const signInState = typeof (body as { state?: unknown })?.state === 'string' ? (body as { state: string }).state : '';
      // 422, unlike the refusals below, leaves the sign-in under way, so the user can paste again.
      if (code === '' || code.length > MAX_CODE_LENGTH || /[^\x21-\x7e]/.test(code)) return send(res, 422, { error: `Paste the code ${server.display} showed, as it shows it.` });
      const attempt = signIns.take(signInState, kind);
      if (!attempt) return send(res, 400, { error: `That sign-in has expired or was replaced. Start again with Sign in with ${server.display}.` });
      return finishSignIn(state, kind, server, oauth, attempt, code, undefined, (status, out) => send(res, status, out));
    }
    const input = readToken(await readJson(req), server.display);
    if ('error' in input) return send(res, 400, { error: input.error });
    // A disconnect, or another token, while this one is checked wins over it.
    const generation = state.connections.generation(kind);
    // Without a check the token is kept as it is, and said to be unchecked.
    if (!server.connect.check) {
      if (!state.connections.setIf(kind, input.token, generation, false)) return send(res, 409, superseded(server, kind));
      return send(res, 200, { connected: true, verified: false });
    }
    const result = await checkToken(server, input.token, options.username ?? userInfo().username, settings.limits.read_seconds * 1000);
    if (result.status !== 'ok') process.stderr.write(`ood-agent: ${kind} token check ${result.status}: ${result.message}\n`);
    if (result.status === 'error') return send(res, 400, { error: result.message });
    if (result.status === 'warning' && !input.acceptWarning) return send(res, 409, { warning: result.message });
    // A token the check said is someone else's, connected anyway, is not verified.
    const verified = result.status === 'ok';
    if (!state.connections.setIf(kind, input.token, generation, verified)) return send(res, 409, superseded(server, kind));
    return send(res, 200, { connected: true, verified });
  };

  const isConnected = (connections: Connections, kind: string, server: ToolServer): boolean => connectedFor(server, connections, kind);

  /** What a sign-in overtaken by another window's connect or disconnect answers. */
  const signInSuperseded = (server: ToolServer, kind: string) => ({
    ...superseded(server, kind),
    error: `${server.display} was connected or disconnected in another window during this sign-in, so it was not used.`,
  });

  /** Sign-ins under way, in this per-user server's memory only. */
  const signIns = new SignIns();
  /** How many sign-ins per server are trading their code now. */
  const finishing = new Map<string, number>();

  /**
   * Trades a sign-in's code for tokens and keeps them, unless the connection
   * changed meanwhile, such as by a disconnect, in which case they go back.
   */
  const finishSignIn = async (
    state: Extract<AppState, { enabled: true }>, kind: string, server: ToolServer, oauth: OAuth, attempt: Attempt, code: string, iss: string | undefined,
    answer: (status: number, body: Record<string, unknown>) => void,
  ): Promise<void> => {
    let credential: Credential;
    finishing.set(kind, (finishing.get(kind) ?? 0) + 1);
    try {
      credential = await exchange(oauth, attempt, code, iss);
    } catch (error) {
      const message = error instanceof SignInError ? error.message : 'the sign-in could not be finished';
      process.stderr.write(`ood-agent: ${kind} sign-in failed: ${message}\n`);
      return answer(400, { error: `${server.display}: ${message}. Start again with Sign in with ${server.display}.` });
    } finally {
      const left = (finishing.get(kind) ?? 1) - 1;
      if (left > 0) finishing.set(kind, left);
      else finishing.delete(kind);
    }
    // Against the connection as it was when this sign-in began, so one that
    // another window connected or disconnected meanwhile is not overwritten.
    // The loser's tokens are nobody's, so they go back, as giveBack allows for
    // a provider whose sign-ins share a session. So does an ended sign-in this
    // one replaces.
    const previous = state.connections.credential(kind);
    if (!state.connections.setCredentialIf(kind, credential, attempt.generation)) {
      void giveBack(oauth, credential);
      return answer(409, signInSuperseded(server, kind));
    }
    if (previous) void giveBack(oauth, previous);
    return answer(200, { connected: true, verified: false, ...(credential.account ? { account: credential.account } : {}) });
  };

  const start = (state: Extract<AppState, { enabled: true }>, name: string, req: IncomingMessage, res: ServerResponse): void => {
    const { settings, profile } = profiled(state, req);
    const found = connectServer(state.settings, settings, name);
    const oauth = found?.[1].connect.oauth;
    if (!found || !oauth) throw new HttpError(404, 'Not Found');
    const [kind, server] = found;
    if (isConnected(state.connections, kind, server)) return send(res, 409, { error: `${server.display} is already connected. Disconnect it first to sign in again.` });
    return send(res, 200, { url: signIns.start(kind, profile, oauth, Date.now(), state.connections.generation(kind)), callback: oauth.callback }, { 'cache-control': 'no-store' });
  };

  /** How a sign-in that came back to the portal ended, as the page after it says. */
  type Outcome = 'connected' | 'expired' | 'refused' | 'failed' | 'superseded' | 'unavailable' | 'nothing';
  const OUTCOMES: Outcome[] = ['connected', 'expired', 'refused', 'failed', 'superseded', 'unavailable', 'nothing'];

  /** A small page of plain text, which nothing else may frame, cache or refer from. */
  const textPage = (res: ServerResponse, status: number, text: string): void => {
    const escaped = text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    });
    res.end(`<!doctype html><meta charset="utf-8"><title>Assistant</title><p>${escaped}</p><p><a href="${base}/">Back to the assistant</a></p>`);
  };

  /** Only a top-level visit, as a browser makes coming back from a provider. */
  const isVisit = (req: IncomingMessage): boolean => {
    const mode = req.headers['sec-fetch-mode'];
    const dest = req.headers['sec-fetch-dest'];
    return (req.method ?? 'GET') === 'GET' && (mode === undefined || mode === 'navigate') && (dest === undefined || dest === 'document');
  };

  /**
   * Where the provider sends the browser back. It is a top-level visit from
   * another site, so it is one of the two routes checkSite does not guard: it
   * does nothing but finish a sign-in under way whose state it brings, and the
   * code is useless without that sign-in's verifier. The profile is the
   * sign-in's, since the visit carries none. Every answer is a redirect to the
   * page that says how it went, so the address that holds the code never
   * becomes a page or a back-button entry.
   */
  const callback = async (name: string, req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!isVisit(req)) return textPage(res, 403, 'This page is only for coming back from signing in.');
    const done = (outcome: Outcome): void => {
      res.writeHead(303, { location: `${base}/api/connect/${name}/signed-in?result=${outcome}`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      res.end();
    };
    const state = options.state;
    if (!state.enabled) return done('unavailable');
    const query = new URL(req.url ?? '', 'http://x').searchParams;
    const attempt = signIns.take(query.get('state') ?? '', name);
    if (!attempt) return done('expired');
    const { settings } = state.profiled ? state.profiled(attempt.profile) : { settings: state.settings };
    const found = connectServer(state.settings, settings, name);
    const oauth = found?.[1].connect.oauth;
    if (!found || !oauth || oauth.callback !== 'portal') return done('nothing');
    if (query.get('error')) {
      process.stderr.write(`ood-agent: ${name} sign-in refused at the provider: ${(query.get('error') ?? '').replace(/[^\w.-]/g, '').slice(0, 64)}\n`);
      return done('refused');
    }
    const code = query.get('code') ?? '';
    if (code === '' || code.length > MAX_CODE_LENGTH) {
      process.stderr.write(`ood-agent: ${name} sign-in failed: the provider sent ${code === '' ? 'no code' : `a code of ${code.length} characters, more than ${MAX_CODE_LENGTH}`}\n`);
      return done('failed');
    }
    await finishSignIn(state, found[0], found[1], oauth, attempt, code, query.get('iss') ?? undefined, (status) =>
      done(status === 200 ? 'connected' : status === 409 ? 'superseded' : 'failed'),
    );
  };

  /** The page after a sign-in came back: fixed words for how it went, and the account when connected. */
  const signedIn = (name: string, req: IncomingMessage, res: ServerResponse): void => {
    if (!isVisit(req)) return textPage(res, 403, 'This page is only for coming back from signing in.');
    const state = options.state;
    const server = state.enabled ? state.settings.servers[name] : undefined;
    const display = server?.display ?? 'The service';
    const result = new URL(req.url ?? '', 'http://x').searchParams.get('result') as Outcome | null;
    let outcome: Outcome = result && OUTCOMES.includes(result) ? result : 'failed';
    // The address alone is anyone's to write, so success is said only when it is so.
    if (outcome === 'connected' && !(state.enabled && server && isConnected(state.connections, name, server))) outcome = 'failed';
    const account = state.enabled && outcome === 'connected' ? state.connections.account(name) : undefined;
    const again = 'Go back to the assistant and start again.';
    const text: Record<Outcome, string> = {
      connected: `${display} is connected${account ? ` as ${account}` : ''}. You can close this tab and go back to the assistant.`,
      expired: `This sign-in has expired, was replaced, or was already used. ${again}`,
      refused: `${display} did not sign you in. ${again}`,
      failed: `The sign-in to ${display} could not be finished. ${again}`,
      superseded: `${display} was connected or disconnected in another window during this sign-in, so it was not used.`,
      unavailable: 'The assistant is not available at this site.',
      nothing: 'There is nothing to sign in to here.',
    };
    return textPage(res, outcome === 'connected' ? 200 : 400, text[outcome]);
  };

  const superseded = (server: ToolServer, kind: string) => ({
    error: `${server.display} was connected or disconnected elsewhere while this token was being checked, so this token was not used.`,
    connected: options.state.enabled ? isConnected(options.state.connections, kind, server) : false,
    verified: options.state.enabled ? options.state.connections.verified(kind) : false,
  });

  const api = async (path: string, req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? 'GET';
    const callbackOf = /^connect\/([a-z][a-z0-9]{0,15})\/(callback|signed-in)$/.exec(path);
    if (callbackOf) return callbackOf[2] === 'callback' ? callback(callbackOf[1]!, req, res) : signedIn(callbackOf[1]!, req, res);
    checkSite(req, method !== 'GET' && method !== 'HEAD');
    if (path === 'config' && method === 'GET') return send(res, 200, await config(req));

    const state = options.state;
    if (!state.enabled) throw new HttpError(503, 'the assistant is not available at this site');
    const parts = path.split('/');
    if (parts[0] === 'connect' && parts.length === 2 && parts[1] !== '') return connect(state, parts[1]!, method, req, res);
    if (parts[0] === 'connect' && parts.length === 3 && parts[2] === 'start' && method === 'POST') return start(state, parts[1]!, req, res);
    if (parts[0] !== 'threads') throw new HttpError(404, 'Not Found');

    if (parts.length === 1) {
      if (method === 'GET') return send(res, 200, state.store.list());
      if (method === 'POST') {
        const c = state.store.create();
        return send(res, 201, summaryOf(c));
      }
      throw new HttpError(405, 'method not allowed');
    }

    const id = parts[1] ?? '';
    if (!isConversationId(id)) throw new HttpError(404, THREAD_NOT_FOUND);
    if (parts.length === 2) {
      if (method === 'GET') return send(res, 200, await thread(state, id, req));
      if (method === 'PATCH') {
        const filing = readFiling(await readJson(req));
        const summary = await state.store.change(
          id,
          (c) => {
            if (filing.title !== undefined) {
              c.title = filing.title;
              c.renamed = true;
            }
            if (filing.pinned !== undefined) c.pinned = filing.pinned;
            if (filing.archived !== undefined) c.archived = filing.archived;
            return summaryOf(c);
          },
          false,
        );
        return send(res, 200, summary);
      }
      if (method === 'DELETE') {
        const release = await state.store.runLock(id);
        if (!release) throw new HttpError(409, 'An answer is still being written. Try again when it finishes.');
        try {
          const reason = await state.store.delete(id, (c) => state.runner.deleteRefusal(c));
          if (reason) throw new HttpError(409, reason);
        } finally {
          release();
        }
        return send(res, 204);
      }
      throw new HttpError(405, 'method not allowed');
    }
    // Ratings follow the ACCESS agent's contract: PUT .../messages/:id/rating
    // with { rating: "helpful" | "not_helpful", feedback? }, answered with
    // { message_id, rating }, a later rating replacing an earlier one.
    if (parts[2] === 'messages' && parts.length === 5 && parts[4] === 'rating' && method === 'PUT') {
      const body = (await readJson(req)) as { rating?: unknown; feedback?: unknown } | null;
      const rating = body?.rating;
      if (!body || typeof body !== 'object' || (rating !== 'helpful' && rating !== 'not_helpful')) throw new HttpError(400, 'rating must be "helpful" or "not_helpful"');
      if (rating === 'not_helpful' && body.feedback !== undefined && body.feedback !== null && (typeof body.feedback !== 'string' || [...body.feedback].length > 500)) throw new HttpError(400, 'feedback must be text of at most 500 characters');
      // Characters are counted as code points, as Python's len() counts them,
      // so an emoji is one character.
      // As in the shared design, feedback text is for not-helpful answers
      // only (on a helpful one it is ignored) and is never logged or
      // returned. Until the app has a way to send it to the site's team, it
      // is not kept either.
      const messageId = parts[3] ?? '';
      await state.store.change(
        id,
        (c) => {
          const message = c.messages.find((m) => m.id === messageId);
          if (message?.role !== 'assistant' || !turnAnswerIds(c).has(messageId)) throw new NotFound();
          message.rating = rating;
        },
        false,
      );
      // For the site: the per-user server log is where an admin can count
      // ratings. No text from the conversation is ever written here.
      const rated = profiled(state, req);
      const wrote = state.store.read(id).messages.find((m) => m.id === messageId);
      const answered = wrote?.role === 'assistant' ? wrote.model : undefined;
      const which =
        rated.settings.source.kind === 'single'
          ? rated.settings.source.model.name
          : answered
            ? loggedModel(answered, rated.settings.source.catalog.entries)
            : 'unknown';
      process.stderr.write(`ood-agent: rating ${rating} conversation=${id} message=${messageId} model=${which}${rated.profile ? ` profile=${rated.profile}` : ''}\n`);
      return send(res, 200, { message_id: messageId, rating });
    }
    if (parts[2] === 'ratings' && parts.length === 3 && method === 'GET') {
      return send(res, 200, { ratings: ratingsOf(state.store.read(id)) });
    }
    if (parts[2] === 'export' && parts.length === 3 && method === 'GET') {
      const conversation = state.store.read(id);
      const name = exportFileName(conversation.title, conversation.id);
      res.writeHead(200, {
        'content-type': 'text/markdown; charset=utf-8',
        'content-disposition': `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        'cache-control': 'no-store',
      });
      return void res.end(exportMarkdown(conversation, state.settings.ui.name));
    }
    if (parts[2] === 'runs' && parts.length === 3 && method === 'POST') return run(state, id, req, res);
    if (parts[2] === 'runs' && parts.length === 5 && parts[4] === 'cancel' && method === 'POST') {
      const active = activeRuns.get(id);
      if (!active || active.runId !== parts[3]) throw new HttpError(404, 'Run not found');
      active.stop.abort();
      return send(res, 200, { status: 'cancelled' });
    }
    throw new HttpError(404, 'Not Found');
  };

  const listener = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader('content-security-policy', CSP);
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'same-origin');
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;
    void (async () => {
      try {
        if (pathname === base) return send(res, 301, undefined, { location: `${base}/` });
        if (!pathname.startsWith(`${base}/`)) throw new HttpError(404, 'Not Found');
        const path = pathname.slice(base.length + 1);
        if (path === '' && (req.method === 'GET' || req.method === 'HEAD')) {
          const name = options.state.enabled ? options.state.settings.ui.name : 'Assistant';
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          return void res.end(req.method === 'HEAD' ? undefined : page(name));
        }
        if (path.startsWith('assets/') && req.method === 'GET') {
          const file = path.slice('assets/'.length);
          const type = ASSET_TYPES[file];
          if (!type) throw new HttpError(404, 'Not Found');
          let body: Buffer;
          try {
            body = readFileSync(join(options.publicDir, file));
          } catch {
            throw new HttpError(404, 'Not Found');
          }
          res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
          return void res.end(body);
        }
        if (path.startsWith('api/')) return await api(path.slice('api/'.length), req, res);
        throw new HttpError(404, 'Not Found');
      } catch (error) {
        if (res.headersSent) {
          if (!res.writableEnded) res.end();
          return;
        }
        // Error bodies follow the ACCESS agent's: { detail }, with the same
        // words for the cases its clients look for.
        if (error instanceof HttpError || error instanceof Refusal) return send(res, error.status, { detail: error.message });
        if (error instanceof NotFound) return send(res, 404, { detail: THREAD_NOT_FOUND });
        if (error instanceof LockTimeout) return send(res, 503, { detail: 'The conversation is busy. Try again.' });
        process.stderr.write(`ood-agent: request failed: ${(error as Error).stack ?? String(error)}\n`);
        return send(res, 500, { detail: 'Internal error' });
      }
    })();
  };
  /** Stops every running turn with this reason and waits, at most waitMs, for them to end. Returns their conversations. */
  const stopTurns = async (reason: string, waitMs: number): Promise<string[]> => {
    const running = [...activeRuns.entries()];
    for (const [, active] of running) active.stop.abort(reason);
    for (let waited = 0; waited < waitMs && running.some(([id]) => activeRuns.has(id)); waited += 50) await new Promise((r) => setTimeout(r, 50));
    return running.map(([id]) => id);
  };

  return Object.assign(listener, { activeRuns, stopTurns });
}
