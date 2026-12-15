// The server's API. Runs stream AG-UI events as server-sent events, parsed here.
import type { CardFacts, DiffLine, EarlierWrite, FileFacts, JobFacts, SubmitCheck } from '../shared/conversation.js';
export type { CardFacts, DiffLine, EarlierWrite, FileFacts, JobFacts, SubmitCheck };

/**
 * The app's own address, such as /pun/sys/ood-agent/. Paths are resolved
 * against the script's address, not the page's, so the same script works on
 * the app's own page and as the widget on a Dashboard page.
 */
export const APP_URL = new URL('../', import.meta.url).href;

const at = (path: string): string => new URL(path, APP_URL).href;

/**
 * The user's Open OnDemand profile, as the Dashboard chose it, so the server
 * uses that profile's settings. Every Dashboard page names it in
 * <meta name="profile">: the panel reads its own page's, and the app's own
 * page asks the Dashboard once. A profile only tailors the assistant and
 * narrows what it offers, so it does not matter that the page reports it.
 */
let profile: Promise<string> | undefined;

function readProfile(doc: Document): string | undefined {
  return doc.querySelector('meta[name="profile"]')?.getAttribute('content')?.trim() ?? undefined;
}

/**
 * The profile once per page, kept for the page's life, as a change of
 * profile applies when the page next loads. On a Dashboard page, the panel's
 * home, a missing tag means no profile. The app's own page asks the Dashboard,
 * and a failure there means no profile too.
 */
async function learnProfile(): Promise<string> {
  const here = readProfile(document);
  if (here !== undefined) return here;
  if (document.querySelector('ood-agent-chat[mode="widget"]')) return '';
  try {
    const response = await fetch(new URL('../dashboard/', APP_URL).href, {
      credentials: 'same-origin',
      headers: { Accept: 'text/html' },
      redirect: 'manual',
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return '';
    return readProfile(new DOMParser().parseFromString(await response.text(), 'text/html')) ?? '';
  } catch {
    return '';
  }
}

/** Headers naming the profile, once it is known; none when the user is in no profile. */
async function profileHeaders(): Promise<Record<string, string>> {
  profile ??= learnProfile();
  const name = await profile;
  return name ? { 'X-OOD-Profile': name } : {};
}

export interface Theme {
  accent?: string;
  background?: string;
  text?: string;
}

export interface Config {
  enabled: boolean;
  name: string;
  welcome: string;
  starters: string[];
  theme: Theme;
  notice?: string;
  toolsAvailable: boolean;
  /** Shown under the message box; empty for none. */
  disclaimer?: string;
  supportUrl?: string;
  privacyUrl?: string;
  /** The accounts the user can connect, such as XDMoD, one per tool server. */
  connects?: Connectable[];
  /** The projects a new conversation may choose from; only when there is a choice. */
  projects?: string[];
  /** With several models: each entry's id and the name to show. Absent for a single model, which shows no label. */
  models?: Record<string, string>;
  /** The name of the model a new conversation would get first. */
  model?: string;
}

export interface Connectable {
  name: string;
  display: string;
  /** Where to get a token to paste; a sign-in has none. */
  url?: string;
  /** A pasted token, or a sign-in at the provider. */
  sign_in?: 'token' | 'oauth';
  /** How a sign-in comes back: to the portal, or as a code the user pastes. */
  callback?: 'portal' | 'paste';
  /** Who the provider says signed in; for the page only. */
  account?: string;
  /** The site's note for the Connect dialog. */
  note?: string;
  connected: boolean;
  /** A check confirmed the token; false for one kept unchecked. */
  verified?: boolean;
  /** A connection the user made that is no longer usable: connect again. */
  broken?: boolean;
}

export interface Summary {
  id: string;
  title: string;
  updatedAt: string;
  pinned: boolean;
  archived: boolean;
}

/** A change to how a conversation is filed. */
export interface Filing {
  title?: string;
  pinned?: boolean;
  archived?: boolean;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** A chart a tool sent, as the server vetted it, with the XDMoD instance from the site's settings. */
export interface ChartRecord {
  toolCallId: string;
  chart: unknown;
  instance?: unknown;
}

/** A read named in an answer's warning: it holds instructions addressed to the assistant, or could not be checked. */
export interface WarnedRead {
  tool: string;
  title: string;
  arguments: Record<string, unknown>;
  instructions?: true;
  quote?: string;
  /** The read could not be checked. */
  unchecked?: true;
  /** The text a change returned. */
  changeResult?: true;
}

/** The reads of a turn found to hold instructions or not checked, shown under its answer. */
export interface ReadWarning {
  reads: WarnedRead[];
  more: number;
  /** Reads past the turn's limit on checks, counted, not named. */
  skipped?: number;
}

/** A server the user needs to connect for a question: its sign-in broke, or the assistant suggested it. */
export interface ConnectNeed {
  server: string;
  reason: 'broken' | 'suggested';
}

export type Message =
  | { id: string; role: 'user'; content: string; metadata?: { connectNeeded?: ConnectNeed[] } }
  | { id: string; role: 'assistant'; content?: string; toolCalls?: ToolCall[]; metadata?: { incomplete?: 'stopped' | 'failed' | 'interrupted' | 'length'; charts?: ChartRecord[]; readWarning?: ReadWarning; refusal?: string; model?: { entry: string; moved_from?: string; moved_why?: 'unavailable' | 'access' } } }
  | { id: string; role: 'tool'; toolCallId: string; content: string };

export interface Interrupt {
  id: string;
  reason: string;
  toolCallId?: string;
  message?: string;
  expiresAt?: string;
  metadata?: {
    tool?: string;
    title?: string;
    arguments?: Record<string, unknown>;
    destructive?: boolean;
    mayHaveRun?: boolean;
    /** An identical change was declined earlier in this conversation. */
    declinedBefore?: boolean;
    /** What the assistant read before it proposed this change: the turn's reads, and earlier ones that need attention. */
    after?: {
      tool: string;
      title: string;
      arguments: Record<string, unknown>;
      instructions?: boolean;
      quote?: string;
      checkFailed?: boolean;
      /** Read in an earlier turn of the conversation. */
      earlier?: boolean;
      /** The text a change returned. */
      changeResult?: boolean;
    }[];
    /** How many further reads came before it and are not listed. */
    afterMore?: number;
    /** Whether any read before the change, listed or not, holds instructions to the assistant. */
    instructions?: boolean;
    /** Whether any read before the change, listed or not, was not checked for instructions. */
    unchecked?: boolean;
    /** For a job submission, what Slurm said of it when the card was proposed. */
    check?: SubmitCheck;
    /** What was found out without the model when the card was made, with when. */
    facts?: CardFacts;
    /** Earlier changes to the same file in this conversation, newest first. */
    earlierWrites?: EarlierWrite[];
  };
}

export interface CallView {
  id: string;
  tool: string;
  title: string;
  arguments: Record<string, unknown>;
  state: string;
  running: boolean;
  outcome?: string;
}

export interface Thread {
  id: string;
  title: string;
  messages: Message[];
  approvals: Interrupt[];
  calls: CallView[];
  answering: boolean;
  /** The run answering, when there is one. */
  runId?: string;
  /** Whether the last answer can be tried again. */
  retry?: boolean;
  /** The user's ratings, by message id. */
  ratings?: Record<string, Rating>;
  /** The project the conversation is pinned to, with a catalog of models. */
  project?: string;
  /** With a catalog: the display names of the models that answered, by entry id, even ones the user can no longer use. */
  models?: Record<string, string>;
}

/** As in the ACCESS agent's rating contract. */
export type Rating = 'helpful' | 'not_helpful';

export interface Answer {
  interruptId: string;
  status: 'resolved' | 'cancelled';
  payload?: { approve: boolean };
}

/** An AG-UI event as the stream carries it. Only the fields the page reads are named. */
export interface AgEvent {
  type: string;
  messageId?: string;
  delta?: string;
  toolCallId?: string;
  toolCallName?: string;
  parentMessageId?: string;
  /** A tool's result text, or an activity's content: an xdmod-chart's is `{ chart, instance }`. */
  content?: string | { chart?: unknown; instance?: unknown };
  activityType?: string;
  stepName?: string;
  metadata?: { label?: string };
  messages?: Message[];
  message?: string;
  /**
   * A custom event's name and value: `answer_model` carries `{ messageId, model }` for an answer that moved;
   * `connect_needed` carries `{ questionId, needed }`, the question's whole record, empty when it has none left.
   */
  name?: string;
  value?: { messageId?: string; model?: { entry: string; moved_from?: string; moved_why?: 'unavailable' | 'access' }; questionId?: string; needed?: ConnectNeed[] };
  outcome?: { type: 'success' | 'cancelled' | 'interrupt'; interrupts?: Interrupt[] };
  /** `cutShort` when the turn's answer stopped at the model's length limit. */
  result?: { answers?: { interruptId: string; state: string; outcome?: string }[]; cutShort?: boolean };
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function failure(response: Response): Promise<ApiError> {
  let message = `The request failed (${response.status}).`;
  try {
    // The API's usual body says `detail`; the connect route's refusals say `error`.
    const body = (await response.json()) as { detail?: unknown; error?: unknown };
    if (typeof body.detail === 'string') message = body.detail;
    else if (typeof body.error === 'string') message = body.error;
  } catch {
    // Not JSON: the generic message stands.
  }
  return new ApiError(response.status, message);
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(at(path), {
    method,
    headers: { ...(await profileHeaders()), ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? (method === 'GET' ? {} : { body: '{}' }) : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw await failure(response);
  return (response.status === 204 ? undefined : await response.json()) as T;
}

/** Calls onEvent for each `data:` block of a server-sent event stream; comments are skipped. */
export async function readEvents(body: ReadableStream<Uint8Array>, onEvent: (event: AgEvent) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const dispatch = (block: string): void => {
    const data = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''));
    if (data.length > 0) onEvent(JSON.parse(data.join('\n')) as AgEvent);
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, '\n');
    let end = buffer.indexOf('\n\n');
    while (end !== -1) {
      dispatch(buffer.slice(0, end));
      buffer = buffer.slice(end + 2);
      end = buffer.indexOf('\n\n');
    }
  }
  if (buffer.trim() !== '') dispatch(buffer);
}

export function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export const api = {
  config: () => request<Config>('GET', 'api/config'),
  threads: () => request<Summary[]>('GET', 'api/threads'),
  create: () => request<Summary>('POST', 'api/threads'),
  thread: (id: string) => request<Thread>('GET', `api/threads/${id}`),
  remove: (id: string) => request<void>('DELETE', `api/threads/${id}`),
  file: (id: string, filing: Filing) => request<Summary>('PATCH', `api/threads/${id}`, filing),
  exportUrl: (id: string) => at(`api/threads/${id}/export`),
  rate: (id: string, messageId: string, rating: Rating) => request<{ message_id: string; rating: Rating }>('PUT', `api/threads/${id}/messages/${messageId}/rating`, { rating }),
  cancel: (id: string, runId: string) => request<unknown>('POST', `api/threads/${id}/runs/${runId}/cancel`),

  /** The user's account for a tool server. The server never sends the token back, only whether one is held. */
  connect: {
    status: (name: string) =>
      request<{ available: boolean; connected: boolean; verified?: boolean; url?: string; display: string; account?: string; pending?: boolean; broken?: boolean }>('GET', `api/connect/${encodeURIComponent(name)}`),
    /** Starts a sign-in: the provider's address to open, and how it comes back. */
    start: (name: string) => request<{ url: string; callback: 'portal' | 'paste' }>('POST', `api/connect/${encodeURIComponent(name)}/start`),
    /**
     * Sends the code a provider showed, with the state of the sign-in it
     * answers. A sign-in another window's connect or disconnect overtook
     * answers superseded; a refused code rejects with an ApiError.
     */
    async code(name: string, code: string, state: string): Promise<{ connected: true; account?: string } | { superseded: true; connected: boolean; verified: boolean }> {
      const response = await fetch(at(`api/connect/${encodeURIComponent(name)}`), {
        method: 'PUT',
        headers: { ...(await profileHeaders()), 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, state }),
      });
      if (response.status === 409) {
        const body = (await response.clone().json().catch(() => ({}))) as { connected?: unknown; verified?: unknown };
        if (typeof body.connected === 'boolean') return { superseded: true, connected: body.connected, verified: body.verified === true };
      }
      if (!response.ok) throw await failure(response);
      const body = (await response.json().catch(() => ({}))) as { account?: unknown };
      return { connected: true, ...(typeof body.account === 'string' ? { account: body.account } : {}) };
    },
    /**
     * Sends a token to check and hold. A token that works but is not the
     * signed-in user's answers with its warning, to send again with
     * acceptWarning; a token that another window's connect or disconnect
     * overtook while it was checked answers superseded, with what the server
     * now holds; a refused token rejects with an ApiError.
     */
    async set(name: string, token: string, acceptWarning = false): Promise<{ connected: true; verified: boolean } | { warning: string } | { superseded: true; connected: boolean; verified: boolean }> {
      const response = await fetch(at(`api/connect/${encodeURIComponent(name)}`), {
        method: 'PUT',
        headers: { ...(await profileHeaders()), 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, ...(acceptWarning ? { accept_warning: true } : {}) }),
      });
      if (response.status === 409) {
        const body = (await response.clone().json().catch(() => ({}))) as { warning?: unknown; connected?: unknown; verified?: unknown };
        if (typeof body.warning === 'string') return { warning: body.warning };
        if (typeof body.connected === 'boolean') return { superseded: true, connected: body.connected, verified: body.verified === true };
      }
      if (!response.ok) throw await failure(response);
      const body = (await response.json().catch(() => ({}))) as { verified?: unknown };
      return { connected: true, verified: body.verified !== false };
    },
    clear: (name: string) => request<void>('DELETE', `api/connect/${encodeURIComponent(name)}`),
  },

  /**
   * Starts a run and streams its events. Resolves when the stream ends; a
   * refused run rejects with an ApiError before any event.
   */
  async run(
    threadId: string,
    runId: string,
    input: { message?: { id: string; content: string }; resume?: Answer[]; regenerate?: boolean; project?: string },
    signal: AbortSignal,
    onEvent: (event: AgEvent) => void,
  ): Promise<void> {
    const body = {
      threadId,
      runId,
      messages: input.message ? [{ id: input.message.id, role: 'user', content: input.message.content }] : [],
      tools: [],
      context: timeZoneContext(),
      ...(input.resume ? { resume: input.resume } : {}),
      ...(input.regenerate || input.project ? { forwardedProps: { ...(input.regenerate ? { regenerate: true } : {}), ...(input.project ? { project: input.project } : {}) } } : {}),
    };
    const response = await fetch(at(`api/threads/${threadId}/runs`), {
      method: 'POST',
      headers: { ...(await profileHeaders()), 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok || !response.body) throw await failure(response);
    await readEvents(response.body, onEvent);
  },
};

/** The browser's time zone, so the assistant can give times in it. */
function timeZoneContext(): { description: string; value: string }[] {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return zone ? [{ description: TIME_ZONE_CONTEXT, value: zone }] : [];
  } catch {
    return [];
  }
}

export const TIME_ZONE_CONTEXT = 'user time zone';
