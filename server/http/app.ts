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
import { Refusal, readRunInput, regenerateRefusal, type Runner, type StartServer } from '../agent/run.js';
import { checkToken, type Connections } from '../connect.js';
import { PROFILE_NAME, type Settings, type ToolServer } from '../settings.js';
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

export type AppState =
  | {
      enabled: true;
      settings: Settings;
      store: Store;
      runner: Runner;
      connections: Connections;
      probe: StartServer;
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
  if (all.length !== 1) return undefined;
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

  const config = async (req: IncomingMessage): Promise<unknown> => {
    const state = options.state;
    if (!state.enabled) {
      return { enabled: false, name: 'Assistant', notice: 'The assistant is not available at this site.', welcome: '', starters: [], theme: {}, toolsAvailable: false };
    }
    const { settings } = profiled(state, req);
    const ui = settings.ui;
    const connecting = connectServers(settings);
    const legacy = legacyServer(state.settings, settings);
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
      connects: connecting.map(([name, server]) => ({
        name,
        display: server.display,
        url: server.connect.url,
        ...(server.connect.note ? { note: server.connect.note } : {}),
        connected: state.connections.connected(name),
        verified: state.connections.verified(name),
      })),
      // The first release's page reads this one, and sends to connect/xdmod; kept for a release.
      ...(legacy ? { connect: { display: legacy[1].display, url: legacy[1].connect.url, connected: state.connections.connected(legacy[0]) } } : {}),
      capabilities: { humanInTheLoop: { interrupts: true, approveWithEdits: false } },
    };
  };

  const thread = (state: Extract<AppState, { enabled: true }>, id: string, req: IncomingMessage): unknown => {
    // The profile's runner, so a card keeps the warnings its check gave it.
    const { runner } = profiled(state, req);
    const c = state.store.read(id);
    return {
      id: c.id,
      title: c.title,
      messages: aguiMessages(c),
      approvals: runner.waiting(c),
      calls: c.calls.map((r) => ({
        id: r.id,
        tool: r.name,
        title: displayName(r.name),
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
    if (method === 'GET') {
      return send(res, 200, { available: true, connected: state.connections.connected(kind), verified: state.connections.verified(kind), url: server.connect.url, display: server.display });
    }
    if (method === 'DELETE') {
      state.connections.clear(kind);
      return send(res, 204);
    }
    if (method !== 'PUT') throw new HttpError(405, 'method not allowed');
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

  const superseded = (server: ToolServer, kind: string) => ({
    error: `${server.display} was connected or disconnected elsewhere while this token was being checked, so this token was not used.`,
    connected: options.state.enabled ? options.state.connections.connected(kind) : false,
    verified: options.state.enabled ? options.state.connections.verified(kind) : false,
  });

  const api = async (path: string, req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? 'GET';
    checkSite(req, method !== 'GET' && method !== 'HEAD');
    if (path === 'config' && method === 'GET') return send(res, 200, await config(req));

    const state = options.state;
    if (!state.enabled) throw new HttpError(503, 'the assistant is not available at this site');
    const parts = path.split('/');
    if (parts[0] === 'connect' && parts.length === 2 && parts[1] !== '') return connect(state, parts[1]!, method, req, res);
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
      if (method === 'GET') return send(res, 200, thread(state, id, req));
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
      process.stderr.write(`ood-agent: rating ${rating} conversation=${id} message=${messageId} model=${state.settings.model.name}${rated.profile ? ` profile=${rated.profile}` : ''}\n`);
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
