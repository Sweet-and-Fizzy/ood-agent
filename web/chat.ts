// <ood-agent-chat>: the full-page assistant. It owns the one shadow root,
// the stylesheet and all state; the inner elements render into this shadow
// root, so ids, focus and the stylesheet live in a single scope.
import { LitElement, html, nothing, unsafeCSS, type PropertyValues } from 'lit';
import { keyed } from 'lit/directives/keyed.js';
import styles from './chat.css';
import { APP_URL, ApiError, api, newId, type Filing, type Rating, type AgEvent, type Answer, type CallView, type Config, type Connectable, type Interrupt, type Summary, type Thread } from './api.js';
import type { AgentComposer } from './composer.js';
import './composer.js';
import type { AgentConversations } from './conversations.js';
import './conversations.js';
import { icon } from './icons.js';
import { t } from './strings.js';
import { contrast, css, luminance, onFill, readable, toRgb, type Rgb } from './theme.js';
import { isMac, loadChart, type AgentThread } from './thread.js';
import { plainText, setToolResults } from './markdown.js';
import { argText, chartFrom, chartLabels, connectsOnFullPage, itemsFrom, movedLine, turnCharts, type Item, type PaneItem, type TurnChart } from './view.js';

const GUARDED = ['--muted', '--accent-text', '--danger-fg', '--warn-fg', '--ok-fg', '--accent-contrast', '--danger-contrast'];
// OOD serves every app under /pun/; the Dashboard is the system app beside this one.
/** A selector for the same control in another chart: its view or action button, its link, or its table. */
function controlOf(el: HTMLElement): string | null {
  if (el.dataset.view) return `[data-view="${el.dataset.view}"]`;
  if (el.dataset.act) return `[data-act="${el.dataset.act}"]`;
  if (el.classList.contains('chart-link')) return '.chart-link';
  if (el.classList.contains('chart-table')) return '.chart-table';
  return null;
}

function dashboardUrl(): string {
  const at = location.pathname.indexOf('/pun/');
  return `${at > 0 ? location.pathname.slice(0, at) : ''}/pun/sys/dashboard/`;
}

// In widget mode, whether the panel is open and which conversation it shows
// are kept for the tab, so they survive moving between Dashboard pages.
interface WidgetState {
  open: boolean;
  id: string | null;
}
const WIDGET_KEY = `ood-agent:widget:${APP_URL}`;

// On the full page, whether the conversation list sits beside the thread is
// kept for the browser. It starts hidden, so the thread gets the width and a
// shared screen does not show every past question.
const LIST_KEY = `ood-agent:list:${APP_URL}`;

function readListShown(): boolean {
  try {
    return localStorage.getItem(LIST_KEY) === 'shown';
  } catch {
    return false;
  }
}

function writeListShown(shown: boolean): void {
  try {
    if (shown) localStorage.setItem(LIST_KEY, 'shown');
    else localStorage.removeItem(LIST_KEY);
  } catch {
    // Storage may be off; the list then starts hidden on each visit.
  }
}

function hashId(): string | null {
  try {
    return decodeURIComponent(location.hash.slice(1)) || null;
  } catch {
    return null;
  }
}

function readWidgetState(): WidgetState {
  try {
    const saved = JSON.parse(sessionStorage.getItem(WIDGET_KEY) ?? 'null') as Partial<WidgetState> | null;
    return { open: saved?.open === true, id: typeof saved?.id === 'string' ? saved.id : null };
  } catch {
    return { open: false, id: null };
  }
}

function writeWidgetState(state: WidgetState): void {
  try {
    sessionStorage.setItem(WIDGET_KEY, JSON.stringify(state));
  } catch {
    // Storage may be off; the widget then starts closed on each page.
  }
}

// The server's words, as in the ACCESS agent, for a conversation already answering.
const RUN_ACTIVE = 'A run is already active on this thread';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Run {
  threadId: string;
  runId: string;
  controller: AbortController;
  finished: boolean;
  stopping: boolean;
}

/** How often an open page asks after its connections: well under Open OnDemand's 300-second idle stop, even as a background tab's timers are slowed. */
const KEEP_ALIVE_MS = 60_000;
/** How long after the user's last input the page keeps doing so. */
const ACTIVE_FOR_MS = 30 * 60_000;
const ACTIVITY = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;

export class AgentChat extends LitElement {
  static override styles = unsafeCSS(styles);

  static override properties = {
    mode: { reflect: true },
    widgetOpen: { state: true },
    config: { state: true },
    conversations: { state: true },
    currentId: { state: true },
    items: { state: true },
    approvals: { state: true },
    decisions: { state: true },
    calls: { state: true },
    answering: { state: true },
    ratings: { state: true },
    canRetry: { state: true },
    project: { state: true },
    loading: { state: true },
    busy: { state: true },
    streamingId: { state: true },
    status: { state: true },
    error: { state: true },
    notice: { state: true },
    said: { state: true },
    deleting: { state: true },
    copiedId: { state: true },
    ratedId: { state: true },
    listOpen: { state: true },
    listShown: { state: true },
    stopped: { state: true },
    pane: { state: true },
    paneWide: { state: true },
    connectMessage: { state: true },
    connectWarned: { state: true },
    connectBusy: { state: true },
    connectName: { state: true },
    connectSignIn: { state: true },
    threadScrolls: { state: true },
    scheme: { state: true },
    unconfirmed: { state: true },
  };

  /** page: the app's own full page. widget: a button and panel on another page. */
  declare mode: 'page' | 'widget';
  declare widgetOpen: boolean;
  declare config: Config | null;
  declare conversations: Summary[];
  /** null is a conversation not yet created. */
  declare currentId: string | null;
  declare items: Item[];
  declare approvals: Interrupt[];
  declare decisions: Map<string, boolean>;
  declare calls: CallView[];
  declare ratings: Record<string, Rating>;
  declare canRetry: boolean;
  /** The project the open conversation is pinned to, with a catalog of models. */
  declare project: string;
  declare loading: boolean;
  declare busy: boolean;
  declare streamingId: string | null;
  declare status: string;
  declare error: string;
  declare notice: string;
  declare said: string;
  declare deleting: Summary | null;
  declare copiedId: string | null;
  /** The answer just rated, thanked for a moment. */
  declare ratedId: string | null;
  declare listOpen: boolean;
  /** On a wide full page, the list sits beside the thread. Narrow pages and the widget use listOpen alone. */
  declare listShown: boolean;
  /** The last run was stopped before its answer finished. */
  declare stopped: boolean;
  /** The one item shown in the side pane, beside the thread. */
  declare pane: PaneItem | null;
  declare paneWide: boolean;
  /** The connect dialog's error or warning; never the token. */
  declare connectMessage: string;
  /** The last token sent works but is not the user's, so Connect anyway is offered. */
  declare connectWarned: boolean;
  declare connectBusy: boolean;
  /** The tool server the Connect dialog is for. */
  declare connectName: string;
  /** The thread's messages are taller than its view, so Previous and Next question are offered. */
  declare threadScrolls: boolean;
  /** A sign-in started from the dialog: the provider's address, its state, and how it comes back. */
  declare connectSignIn: { url: string; state: string; callback: 'portal' | 'paste' } | undefined;
  /** The colour scheme in use, which charts draw their series for. */
  declare scheme: 'light' | 'dark';
  /** Servers a record says broke that the page still shows connected, until a recheck says which. */
  declare unconfirmed: Set<string>;

  /** How often the conversation is read again while a change runs. */
  pollMs = 10_000;
  /** How often it is read while an answer is being written somewhere else, such as on the page just left. */
  answerPollMs = 2_000;
  private run: Run | null = null;
  /** The conversation is answering in a run this page did not start. */
  declare answering: boolean;
  /** That run, so this page can stop it too. */
  private answeringRun: string | null = null;
  private poll: ReturnType<typeof setTimeout> | null = null;
  private schemeQuery = matchMedia('(prefers-color-scheme: dark)');
  private readonly retheme = (): void => this.applyTheme();

  constructor() {
    super();
    this.config = null;
    this.conversations = [];
    this.currentId = null;
    this.items = [];
    this.approvals = [];
    this.decisions = new Map();
    this.calls = [];
    this.ratings = {};
    this.canRetry = false;
    this.project = '';
    this.loading = false;
    this.busy = false;
    this.streamingId = null;
    this.status = '';
    this.error = '';
    this.notice = '';
    this.said = '';
    this.deleting = null;
    this.copiedId = null;
    this.ratedId = null;
    this.listOpen = false;
    this.listShown = false;
    this.stopped = false;
    this.answering = false;
    this.pane = null;
    this.paneWide = false;
    this.mode = 'page';
    this.widgetOpen = false;
    this.connectMessage = '';
    this.connectWarned = false;
    this.connectBusy = false;
    this.connectName = '';
    this.threadScrolls = false;
    this.connectSignIn = undefined;
    this.scheme = 'light';
    this.unconfirmed = new Set();
  }

  private get widget(): boolean {
    return this.mode === 'widget';
  }

  override connectedCallback(): void {
    super.connectedCallback();
    if (!this.widget) this.listShown = readListShown();
    this.schemeQuery.addEventListener('change', this.retheme);
    window.addEventListener('focus', this.recheckSignIns);
    for (const kind of ACTIVITY) window.addEventListener(kind, this.active, { passive: true, capture: true });
    document.addEventListener('visibilitychange', this.shown);
    this.keepAlive = setInterval(this.stayAlive, KEEP_ALIVE_MS);
    void this.load();
  }

  // Open OnDemand stops an app that has had no request for a few minutes,
  // 300 seconds by default, and a sign-in is held only in the app's memory.
  // So while a server is connected and the user has been active lately, the
  // page asks after each connection now and then, which keeps the app up and
  // shows on the bar a sign-in that ended anyway. Only lately: a page left
  // open must not keep the user's portal session alive for good.
  private lastActive = Date.now();
  private keepAlive: ReturnType<typeof setInterval> | undefined;
  /** Counts changes to each server's connection on the bar, so an answer from before one is not applied after it. */
  private readonly connectionChanges = new Map<string, number>();
  private readonly active = (): void => {
    const away = Date.now() - this.lastActive;
    this.lastActive = Date.now();
    // Back after a gap, such as sleep: the bar is made right before a question is sent.
    if (away > KEEP_ALIVE_MS) this.stayAlive();
  };
  private readonly shown = (): void => {
    if (document.visibilityState === 'visible') this.active();
  };
  private readonly stayAlive = (): void => {
    if (Date.now() - this.lastActive > ACTIVE_FOR_MS) return;
    this.recheckAndSay();
  };

  /** Connections found broken while a run was under way, which its end says. */
  private brokeDuringRun: Connectable[] = [];

  /** Rechecks the connections and says any that broke: now, or at the end of the run under way. */
  private recheckAndSay(): void {
    void this.recheckConnected().then((broke) => {
      if (this.run !== null) this.brokeDuringRun.push(...broke);
      else this.sayBroken(broke);
    });
  }

  /** Each broken entry of a question's record, as question and server. */
  private brokenEntries(items: Item[]): Set<string> {
    return new Set(items.flatMap((item) => (item.kind === 'user' ? (item.connectNeeded ?? []).filter((need) => need.reason === 'broken').map((need) => `${item.id}\n${need.server}`) : [])));
  }

  // A record that says a server broke, for one the page still shows
  // connected, is believed until a recheck says otherwise: its button shows
  // meanwhile. Outside a run the recheck is asked now; a run's end asks anyway.
  private noteBroken(before: Item[]): void {
    const was = this.brokenEntries(before);
    const fresh = [...this.brokenEntries(this.items)].filter((key) => !was.has(key)).map((key) => key.split('\n')[1] ?? '')
      .filter((server) => this.config?.connects?.find((entry) => entry.name === server)?.connected);
    if (!fresh.length) return;
    this.unconfirmed = new Set([...this.unconfirmed, ...fresh]);
    if (this.run === null) this.recheckAndSay();
  }

  private confirm(name: string): void {
    if (!this.unconfirmed.has(name)) return;
    const left = new Set(this.unconfirmed);
    left.delete(name);
    this.unconfirmed = left;
  }

  // A connection the bar shows may have ended on the server: a sign-in whose
  // renewal failed during an answer, or one disconnected in another tab.
  // Asked on the keep-alive and when an answer ends, since an answer is
  // where a renewal fails. Resolves to the servers found newly broken.
  private recheckConnected(): Promise<Connectable[]> {
    const asks = (this.config?.connects ?? []).filter((entry) => entry.connected || entry.broken).map((entry) => {
      const asked = this.connectionChanges.get(entry.name) ?? 0;
      return api.connect.status(entry.name).then((status): Connectable[] => {
        // Confirming alone can turn the button under an answer into the connected line.
        const replacesFocus = this.unconfirmed.has(entry.name) && this.inlineButtonFocused(entry.name);
        this.confirm(entry.name);
        if (replacesFocus) void this.focusDone(entry.name);
        if (asked !== (this.connectionChanges.get(entry.name) ?? 0)) return [];
        const now = this.config?.connects?.find((c) => c.name === entry.name);
        if (!now) return [];
        const broke = status.broken === true && !now.broken;
        // Ended on the server, ended for good, or signed in again in another tab.
        if (status.connected ? now.broken : now.connected || Boolean(status.broken) !== Boolean(now.broken)) {
          this.setConnected(entry.name, status.connected, status.verified ?? false, status.account, status.broken);
        }
        return broke ? [now] : [];
      }, () => []);
    });
    return Promise.all(asks).then((found) => found.flat());
  }

  /** Says once that each of these connections broke, as the gear's name alone would not be noticed. */
  private sayBroken(broke: Connectable[]): void {
    if (broke.length) this.say(broke.map((entry) => t('connect_broke', { name: entry.display })).join(' '));
  }

  /**
   * What the end of an answer says of the Connect buttons under it: the
   * latest question's servers that are not connected, as buttons, or in the
   * widget as links to the full page.
   */
  private buttonsBelow(): Connectable[] {
    const question = this.items.findLast((item) => item.kind === 'user');
    if (question?.kind !== 'user') return [];
    return (question.connectNeeded ?? []).flatMap((need) => this.config?.connects?.find((entry) => entry.name === need.server && (!entry.connected || this.unconfirmed.has(entry.name))) ?? []);
  }

  /**
   * The one announcement at the end of a run: what ended, the Connect buttons
   * below the answer, and any connection that broke on the way and has no
   * button. The recheck is waited for, briefly, so they are said together.
   */
  private async sayAtEnd(ending: string, rechecked: Promise<Connectable[]>): Promise<void> {
    const late = Symbol('late');
    const found = await Promise.race([rechecked, new Promise<typeof late>((resolve) => setTimeout(() => resolve(late), 2000))]);
    // Worked out after the recheck, which may have found a recorded break.
    const below = this.buttonsBelow();
    const buttons = below.map((entry) => t(this.widget && connectsOnFullPage(entry) ? 'connect_full_below' : 'connect_below', { name: entry.display }));
    const broke = [...this.brokeDuringRun.splice(0), ...(found === late ? [] : found)]
      .filter((entry, i, all) => !below.some((b) => b.name === entry.name) && all.findIndex((other) => other.name === entry.name) === i);
    const text = [ending, ...buttons, ...broke.map((entry) => t('connect_broke', { name: entry.display }))].filter(Boolean).join(' ');
    if (text) this.say(text);
    if (found === late) this.sayBroken((await rechecked).filter((entry) => !below.some((b) => b.name === entry.name)));
  }

  // Back from the provider's tab: a sign-in finished there while no dialog
  // waited shows on the bar without a reload.
  private readonly recheckSignIns = (): void => {
    for (const entry of this.config?.connects ?? []) {
      if (entry.sign_in !== 'oauth' || entry.connected) continue;
      api.connect.status(entry.name).then((status) => {
        if (status.connected) this.setConnected(entry.name, true, false, status.account);
      }, () => {});
    }
  };

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    clearInterval(this.keepAlive);
    for (const kind of ACTIVITY) window.removeEventListener(kind, this.active, { capture: true });
    document.removeEventListener('visibilitychange', this.shown);
    clearTimeout(this.thankTimer);
    this.schemeQuery.removeEventListener('change', this.retheme);
    window.removeEventListener('focus', this.recheckSignIns);
    this.stopPolling();
    this.stopWaiting();
    this.run?.controller.abort();
  }

  protected override firstUpdated(): void {
    this.applyTheme();
  }

  protected override updated(changed: PropertyValues<this>): void {
    if (changed.has('config')) this.applyTheme();
    if (this.paneFocus) void this.followFocus(this.paneFocus);
  }

  /** The control of the pane's chart that had focus before this render, if any. */
  private paneFocus: { call: string; control: string | null } | null = null;

  // A newer chart of the turn replaced the one focus was in: focus goes to
  // the same control in the new chart, or else the pane's heading.
  private async followFocus(was: { call: string; control: string | null }): Promise<void> {
    this.paneFocus = null;
    const chart = this.find<HTMLElement & { updateComplete?: Promise<unknown> }>('.pane oa-chart');
    if (!chart || chart.dataset.call === was.call) return;
    await chart.updateComplete;
    const same = was.control ? chart.querySelector<HTMLElement>(was.control) : null;
    (same ?? this.find<HTMLElement>('#oa-pane-title'))?.focus();
  }

  // -- theme --------------------------------------------------------------

  // The stylesheet resolves every token by itself. What is decided here is
  // what CSS cannot know: whether the site's background is light or dark,
  // and whether the colours in use have enough contrast where they are used.
  // Everything is set through the CSS object model, which the page's CSP allows.
  private applyTheme(): void {
    const root = this.find<HTMLElement>('.oa');
    const probe = root?.querySelector<HTMLElement>('.probe');
    if (!root || !probe) return;
    const read = (token: string): Rgb => {
      probe.style.color = `var(${token})`;
      return toRgb(getComputedStyle(probe).color);
    };
    for (const token of [...GUARDED, '--theme-accent', '--theme-bg', '--theme-fg']) root.style.removeProperty(token);

    const theme = this.config?.theme ?? {};
    const valid = (value: string | undefined): value is string => typeof value === 'string' && CSS.supports('color', value);
    // A widget matches the page it sits on, which says so through Bootstrap's
    // data-bs-theme; the full page follows the browser.
    const hostDark = document.documentElement.dataset.bsTheme === 'dark';
    let scheme: 'light' | 'dark' = (this.widget ? hostDark : this.schemeQuery.matches) ? 'dark' : 'light';
    if (valid(theme.background)) {
      const background = toRgb(theme.background);
      const text = valid(theme.text) ? toRgb(theme.text) : null;
      if (text && contrast(text, background) < 4.5) {
        console.warn('ood-agent: the site theme\'s text and background colours have too little contrast; using the built-in palette.');
      } else {
        scheme = luminance(background) < 0.2 ? 'dark' : 'light';
        root.style.setProperty('--theme-bg', theme.background);
        if (theme.text) root.style.setProperty('--theme-fg', theme.text);
      }
    } else if (valid(theme.text)) {
      root.style.setProperty('--theme-fg', theme.text);
    }
    if (valid(theme.accent)) root.style.setProperty('--theme-accent', theme.accent);
    root.dataset.scheme = scheme;
    this.scheme = scheme;

    const fg = read('--fg');
    const [bg, sunken, hover, warnBg, dangerBg] = ['--bg', '--sunken', '--hover', '--warn-bg', '--danger-bg'].map(read) as [Rgb, Rgb, Rgb, Rgb, Rgb];
    const guard = (token: string, backgrounds: Rgb[]): void => {
      const fixed = readable(read(token), backgrounds, fg);
      if (fixed !== null) root.style.setProperty(token, css(fixed));
    };
    guard('--muted', [bg, sunken, hover, warnBg]);
    guard('--accent-text', [bg, sunken, hover]);
    guard('--danger-fg', [bg, dangerBg]);
    guard('--warn-fg', [warnBg]);
    guard('--ok-fg', [bg]);
    root.style.setProperty('--accent-contrast', onFill(read('--accent')));
    root.style.setProperty('--danger-contrast', onFill(read('--danger-solid')));
  }

  // -- small helpers ------------------------------------------------------

  private find<T extends Element = HTMLElement>(selector: string): T | null {
    return this.renderRoot.querySelector<T>(selector);
  }

  private get thread(): AgentThread | null {
    return this.find<AgentThread>('ood-agent-thread');
  }

  private get composer(): AgentComposer | null {
    return this.find<AgentComposer>('ood-agent-composer');
  }

  private get list(): AgentConversations | null {
    return this.find<AgentConversations>('ood-agent-conversations');
  }

  /** Says text to screen reader users without moving focus. */
  private say(text: string): void {
    this.said = text;
  }

  /** Items are changed in place while a run streams; a new array renders them again. */
  private touch(): void {
    this.items = [...this.items];
  }

  private get narrow(): boolean {
    const toggle = this.find('.list-toggle');
    return toggle !== null && getComputedStyle(toggle).display !== 'none';
  }

  private async focusComposer(): Promise<void> {
    await this.updateComplete;
    this.composer?.focusInput();
  }

  // -- loading ------------------------------------------------------------

  private async load(): Promise<void> {
    try {
      this.config = await api.config();
      if (this.config.enabled) this.conversations = await api.threads();
    } catch (error) {
      this.error = (error as Error).message;
      return;
    }
    // The widget comes back as it was on the last page; the full page opens
    // the conversation its address names, as the widget's link gives it.
    const saved = this.widget ? readWidgetState() : { open: false, id: hashId() };
    // The panel is shown first: a hidden thread has no height to scroll to the end of.
    if (this.widget) {
      this.widgetOpen = saved.open;
      await this.updateComplete;
    }
    if (saved.id && this.conversations.some((c) => c.id === saved.id)) await this.openConversation(saved.id);
  }

  // -- widget -------------------------------------------------------------

  private async toggleWidget(open = !this.widgetOpen): Promise<void> {
    this.widgetOpen = open;
    await this.updateComplete;
    if (open) {
      this.thread?.scrollToEnd();
      await this.focusComposer();
    } else this.find<HTMLElement>('.launcher')?.focus();
  }

  private async refreshList(): Promise<void> {
    try {
      this.conversations = await api.threads();
    } catch (error) {
      this.error = (error as Error).message;
    }
  }

  private apply(view: Thread): void {
    this.calls = view.calls;
    const before = this.items;
    this.items = itemsFrom(view.messages, view.calls);
    this.noteBroken(before);
    this.approvals = view.approvals;
    this.ratings = view.ratings ?? {};
    this.canRetry = view.retry === true;
    this.project = view.project ?? '';
    this.threadModels = view.models ?? {};
    // The picker comes from the config read at page load, which had no projects if the groups could not be read then.
    if (this.waitingForProject() && !this.config?.projects?.length) void this.refreshProjects();
    const ids = new Set(view.approvals.map((a) => a.id));
    this.decisions = new Map([...this.decisions].filter(([id]) => ids.has(id)));
    this.answering = view.answering;
    this.answeringRun = view.runId ?? null;
    this.schedulePoll();
  }

  /** Reads the projects again, for a refusal that asks for one when the page loaded without any. */
  private async refreshProjects(): Promise<void> {
    try {
      const fresh = await api.config();
      if (this.config && fresh.projects?.length) this.config = { ...this.config, projects: fresh.projects };
    } catch {
      // The refusal stays as it is; the next one tries again.
    }
  }

  private modelRefresh = 0;
  /** Names of the models that answered the open conversation, which may include ones the user can no longer use. */
  private threadModels: Record<string, string> = {};

  /** Entry ids to names: this user's models, and those that answered this conversation. */
  private namesOfModels(): Record<string, string> {
    return { ...this.threadModels, ...this.config?.models };
  }

  /** Reads which model, and which projects, a new conversation would get now; an entry may have gone down since the page loaded. */
  private async refreshModel(): Promise<void> {
    if (!this.config?.models) return;
    // Only the latest request's answer is used, however they arrive.
    const mine = ++this.modelRefresh;
    try {
      const fresh = await api.config();
      if (!this.config || mine !== this.modelRefresh) return;
      const { projects, model, models } = fresh;
      this.config = { ...this.config, ...(projects ? { projects } : { projects: undefined }), ...(model !== undefined ? { model } : { model: undefined }), ...(models ? { models } : {}) };
    } catch {
      // The label stays as it was.
    }
  }

  private stopPolling(): void {
    if (this.poll !== null) clearTimeout(this.poll);
    this.poll = null;
  }

  // While a change is still running, or another tab is answering, the
  // conversation is read again until that settles.
  private schedulePoll(): void {
    this.stopPolling();
    if (this.run !== null || this.currentId === null) return;
    if (!this.calls.some((c) => c.running) && !this.answering) return;
    const id = this.currentId;
    this.poll = setTimeout(() => {
      this.poll = null;
      if (this.currentId === id && this.run === null) void this.reload();
    }, this.answering ? this.answerPollMs : this.pollMs);
  }

  private async reload(): Promise<void> {
    const id = this.currentId;
    if (id === null) return;
    try {
      const view = await api.thread(id);
      if (this.currentId === id) this.apply(view);
    } catch (error) {
      if (this.currentId === id) this.error = (error as Error).message;
    }
  }

  private reset(id: string | null): void {
    this.abandon();
    this.stopPolling();
    this.currentId = id;
    this.pane = null;
    this.items = [];
    this.ratings = {};
    this.thank(null);
    this.canRetry = false;
    this.project = '';
    this.threadModels = {};
    this.approvals = [];
    this.decisions = new Map();
    this.calls = [];
    this.error = '';
    this.notice = '';
    this.stopped = false;
    this.answering = false;
  }

  private newConversation(): void {
    this.reset(null);
    void this.refreshModel();
    this.listOpen = false;
    void this.focusComposer();
  }

  private async openConversation(id: string): Promise<void> {
    const fromList = this.listOpen && this.narrow;
    this.reset(id);
    this.loading = true;
    await this.reload();
    this.loading = false;
    if (this.items.length === 0) void this.refreshModel();
    // On a narrow page the list gives way to the thread. On a wide one focus
    // stays in the list, so moving through it is not interrupted.
    this.listOpen = false;
    await this.updateComplete;
    this.thread?.scrollToEnd();
    if (fromList) this.thread?.focus();
  }

  // -- deleting -----------------------------------------------------------

  /** Renames, pins or archives a conversation, then says what changed and keeps focus on its row. */
  private async file(id: string, filing: Filing, focus = true): Promise<void> {
    try {
      const summary = await api.file(id, filing);
      await this.refreshList();
      await this.updateComplete;
      await this.list?.updateComplete;
      if (focus) this.list?.focusAfterFiling(id);
      this.say(
        filing.title !== undefined ? t('filed_renamed', { title: summary.title })
          : filing.pinned !== undefined ? t(filing.pinned ? 'filed_pinned' : 'filed_unpinned')
            : t(filing.archived ? 'filed_archived' : 'filed_unarchived'),
      );
    } catch (error) {
      this.error = (error as Error).message;
    }
  }

  private async askDelete(id: string): Promise<void> {
    this.deleting = this.conversations.find((c) => c.id === id) ?? null;
    await this.updateComplete;
    const dialog = this.find<HTMLDialogElement>('dialog.confirm');
    if (!dialog) return;
    dialog.returnValue = 'cancel';
    dialog.showModal();
  }

  private async deleteAnswered(): Promise<void> {
    const dialog = this.find<HTMLDialogElement>('dialog.confirm');
    const conversation = this.deleting;
    if (dialog?.returnValue !== 'delete' || !conversation) {
      this.list?.focusRow(conversation?.id ?? null);
      return;
    }
    try {
      await api.remove(conversation.id);
      if (this.currentId === conversation.id) this.reset(null);
      await this.refreshList();
      this.say(t('deleted'));
    } catch (error) {
      this.error = error instanceof ApiError && error.status === 409 ? t('delete_refused') : (error as Error).message;
    }
    this.find<HTMLElement>('.new')?.focus();
  }

  // -- connecting an account ------------------------------------------------

  /** The server the Connect dialog is for. */
  private get connecting(): Connectable | undefined {
    return this.config?.connects?.find((entry) => entry.name === this.connectName);
  }

  private setConnected(name: string, connected: boolean, verified: boolean, account?: string, broken?: boolean): void {
    // Connected outside the dialog while focus is on this server's Connect button under an answer:
    // the button is about to be replaced by the line that says so, and focus would drop to the page.
    const replacesFocus = connected && this.config?.connects?.find((entry) => entry.name === name)?.connected === false && this.inlineButtonFocused(name);
    this.confirm(name);
    this.connectionChanges.set(name, (this.connectionChanges.get(name) ?? 0) + 1);
    const connects = this.config?.connects;
    if (this.config && connects) {
      this.config = { ...this.config, connects: connects.map((entry) => (entry.name === name ? { ...entry, connected, verified, account: connected ? account : undefined, broken: broken && !connected ? true : undefined } : entry)) };
    }
    if (replacesFocus) void this.focusDone(name);
  }

  /** Whether focus is on the Connect button or link under an answer for this server. */
  private inlineButtonFocused(name: string): boolean {
    const active = (this.renderRoot as Document | ShadowRoot).activeElement;
    return active != null && active.matches(`.inline-connect [data-server="${CSS.escape(name)}"]`);
  }

  /**
   * Moves focus to the line that replaced a server's Connect button. The
   * line is the announcement: it names the server and, once known, the account.
   */
  private async focusDone(name: string): Promise<void> {
    await this.updateComplete;
    await this.thread?.updateComplete;
    this.find<HTMLElement>(`.inline-connect .connect-done[data-server="${CSS.escape(name)}"]`)?.focus();
  }

  /** What to say once the Connect dialog has closed, unless focus lands on the line that says it. */
  private connectSay = '';
  /** What is held says no more than the connected line does, so focus on the line stands in for it. */
  private connectSayIsLine = false;

  /**
   * Says that a connection finished: once, by the line focus lands on or by this.
   * From a button under an answer it waits for the close, which shows where focus went.
   */
  private sayConnected(text: string, isLine = true): void {
    if (this.connectInline && this.find<HTMLDialogElement>('dialog.connect')?.open) {
      this.connectSay = text;
      this.connectSayIsLine = isLine;
    } else this.say(text);
  }

  /** What had focus when the Connect dialog opened, for focus to go back to. */
  private connectOpener: HTMLElement | null = null;
  /** The dialog was opened from a Connect button under an answer. */
  private connectInline = false;

  private async openConnect(name: string, opener: HTMLElement | null = null): Promise<void> {
    this.connectOpener = opener;
    this.connectInline = opener?.closest('.inline-connect') != null;
    this.connectName = name;
    await this.updateComplete;
    const dialog = this.find<HTMLDialogElement>('dialog.connect');
    if (!dialog) return;
    dialog.showModal();
    // Another tab may have connected or disconnected since the page loaded.
    try {
      const attempt = this.connectAttempt;
      const status = await api.connect.status(name);
      // A sign-in still under way in the provider's tab, from before a close or
      // a reload: the dialog waits for it, rather than offering a new one that
      // would replace it.
      if (attempt === this.connectAttempt && !status.connected && status.pending && this.connecting?.sign_in === 'oauth' && this.connecting.callback === 'portal' && !this.connectSignIn) {
        this.connectSignIn = { url: '', state: '', callback: 'portal' };
        this.waitForSignIn(attempt, name);
        await this.updateComplete;
        this.find<HTMLElement>('dialog.connect [autofocus]')?.focus();
        return;
      }
      if (dialog.open && this.connectName === name && (status.connected !== this.connecting?.connected || (status.verified ?? false) !== (this.connecting?.verified ?? false) || status.account !== this.connecting?.account || Boolean(status.broken) !== Boolean(this.connecting?.broken))) {
        this.setConnected(name, status.connected, status.verified ?? false, status.account, status.broken);
        await this.updateComplete;
        this.find<HTMLElement>('dialog.connect [autofocus]')?.focus();
      }
    } catch {
      // The dialog works from what the page last knew.
    }
  }

  /** Bumped on every close, so an answer that arrives after it changes nothing in the dialog. */
  private connectAttempt = 0;

  // A warning is about the token that was checked; once the field changes,
  // Connect anyway would skip the check's warning for a token it never saw.
  private connectEdited(): void {
    if (!this.connectWarned && !this.connectMessage) return;
    this.connectWarned = false;
    this.connectMessage = '';
  }

  private closeConnect(): void {
    this.find<HTMLDialogElement>('dialog.connect')?.close();
  }

  // On every close, however it happened, nothing typed is kept and focus
  // goes back to what opened it.
  private async connectClosed(): Promise<void> {
    this.connectAttempt++;
    // The provider's tab may still finish the sign-in; the bar learns of it when the dialog opens again.
    this.connectSignIn = undefined;
    this.stopWaiting();
    // A check or disconnect still under way answers to an attempt that is
    // over, so the next dialog, perhaps for another server, is not held up.
    this.connectBusy = false;
    for (const selector of ['.connect-token', '.connect-code']) {
      const field = this.find<HTMLInputElement>(selector);
      if (field) field.value = '';
    }
    this.connectMessage = '';
    this.connectWarned = false;
    await this.updateComplete;
    await this.thread?.updateComplete;
    // A Connect button under an answer is gone once its server connects:
    // focus goes to the line that took its place.
    const done = this.connectInline ? this.find<HTMLElement>(`.inline-connect .connect-done[data-server="${CSS.escape(this.connectName)}"]`) : null;
    const opener = this.connectOpener?.isConnected ? this.connectOpener : (done ?? this.find<HTMLElement>('.gear'));
    this.connectOpener = null;
    opener?.focus();
    // Focus on the done line says the connection itself, so saying it again would be heard twice.
    const said = this.connectSay;
    this.connectSay = '';
    if (said && !(this.connectSayIsLine && done && opener === done)) this.say(said);
  }

  // The token lives only in the field and in this call; it is never kept on
  // the element or written to the console. After a warning it stays in the
  // field alone, so Connect anyway can send it again; any other answer, and
  // every close, empties the field.
  private async submitToken(event: Event): Promise<void> {
    event.preventDefault();
    const field = this.find<HTMLInputElement>('.connect-token');
    if (!field || this.connectBusy) return;
    const acceptWarning = this.connectWarned;
    const attempt = this.connectAttempt;
    const name = this.connectName;
    const display = this.connecting?.display ?? '';
    this.connectBusy = true;
    try {
      const result = await api.connect.set(name, field.value, acceptWarning);
      // Closed while the check ran: the close already emptied the field and
      // the dialog, and only what the server now holds is kept.
      if (attempt !== this.connectAttempt) {
        if ('superseded' in result) this.setConnected(name, result.connected, result.verified);
        else if (!('warning' in result)) this.setConnected(name, true, result.verified);
        return;
      }
      if ('superseded' in result) {
        // Another window changed the connection during the check: show what
        // the server now holds, and say this token was not used.
        field.value = '';
        this.connectWarned = false;
        this.setConnected(name, result.connected, result.verified);
        this.connectMessage = t('connect_superseded', { name: display });
      } else if ('warning' in result) {
        this.connectWarned = true;
        this.connectMessage = result.warning;
      } else {
        // Emptied here: by the time the dialog's close event runs, the
        // connected view has replaced this field.
        field.value = '';
        this.setConnected(name, true, result.verified);
        this.sayConnected(t(result.verified ? 'connect_done' : 'connect_saved', { name: display }), result.verified);
        this.closeConnect();
      }
    } catch (error) {
      if (attempt !== this.connectAttempt) return;
      field.value = '';
      this.connectWarned = false;
      this.connectMessage = (error as Error).message;
    } finally {
      if (attempt === this.connectAttempt) this.connectBusy = false;
    }
    if (this.find<HTMLDialogElement>('dialog.connect')?.open) {
      await this.updateComplete;
      field.focus();
    }
  }

  // -- signing in at a provider ----------------------------------------------

  /** The timer that asks the server whether the sign-in in the provider's tab has finished. */
  private waiting: ReturnType<typeof setInterval> | undefined;
  /** Bumped by every stop, so a check still answering for an earlier wait changes nothing. */
  private waitSerial = 0;

  private stopWaiting(): void {
    this.waitSerial++;
    clearInterval(this.waiting);
    this.waiting = undefined;
  }

  // The provider's page is opened by a link the user follows, not by the
  // page after the start call, which a browser would block as a pop-up.
  private async startSignIn(): Promise<void> {
    if (this.connectBusy) return;
    const attempt = this.connectAttempt;
    const name = this.connectName;
    this.connectBusy = true;
    this.connectMessage = '';
    this.stopWaiting();
    try {
      const started = await api.connect.start(name);
      if (attempt !== this.connectAttempt) return;
      this.connectSignIn = { url: started.url, state: new URL(started.url).searchParams.get('state') ?? '', callback: started.callback };
      if (started.callback === 'portal') this.waitForSignIn(attempt, name);
    } catch (error) {
      if (attempt === this.connectAttempt) this.connectMessage = (error as Error).message;
    } finally {
      if (attempt === this.connectAttempt) this.connectBusy = false;
    }
    await this.updateComplete;
    if (attempt === this.connectAttempt) this.find<HTMLElement>('dialog.connect [autofocus]')?.focus();
  }

  /** Every 2 seconds while the dialog waits, for as long as a sign-in lasts. */
  private waitForSignIn(attempt: number, name: string): void {
    const until = Date.now() + 10 * 60 * 1000;
    const serial = this.waitSerial;
    let asking = false;
    // This wait's own: neither closed, nor stopped for a new sign-in or an end.
    const current = () => attempt === this.connectAttempt && serial === this.waitSerial;
    this.waiting = setInterval(async () => {
      if (asking) return;
      if (!current() || Date.now() > until) {
        if (current()) {
          this.stopWaiting();
          this.connectSignIn = undefined;
          this.connectMessage = t('signin_expired');
        }
        return;
      }
      asking = true;
      try {
        const status = await api.connect.status(name);
        if (!current()) return;
        if (status.connected) {
          this.stopWaiting();
          this.signedIn(name, status.account);
        } else if (!status.pending) {
          // Used up without connecting: the provider's tab says why.
          this.stopWaiting();
          this.connectSignIn = undefined;
          this.connectMessage = t('signin_failed', { name: this.connecting?.display ?? '' });
          await this.updateComplete;
          this.find<HTMLElement>('dialog.connect [autofocus]')?.focus();
        }
      } catch {
        // Asked again on the next tick.
      } finally {
        asking = false;
      }
    }, 2000);
  }

  private signedIn(name: string, account: string | undefined): void {
    const display = this.connecting?.display ?? '';
    this.setConnected(name, true, false, account);
    this.connectSignIn = undefined;
    this.sayConnected(account ? t('signin_done_as', { name: display, account }) : t('connect_done', { name: display }));
    this.closeConnect();
  }

  // The code is sent once; any answer empties the field.
  private async submitCode(event: Event): Promise<void> {
    event.preventDefault();
    const field = this.find<HTMLInputElement>('.connect-code');
    const signIn = this.connectSignIn;
    if (!field || !signIn || this.connectBusy) return;
    const attempt = this.connectAttempt;
    const name = this.connectName;
    this.connectBusy = true;
    try {
      const result = await api.connect.code(name, field.value, signIn.state);
      field.value = '';
      if ('superseded' in result) {
        this.setConnected(name, result.connected, result.verified);
        if (attempt !== this.connectAttempt) return;
        this.connectSignIn = undefined;
        this.connectMessage = t('signin_superseded', { name: this.connecting?.display ?? '' });
      } else if (attempt === this.connectAttempt) {
        this.signedIn(name, result.account);
      } else {
        this.setConnected(name, true, false, result.account);
      }
    } catch (error) {
      field.value = '';
      if (attempt !== this.connectAttempt) return;
      // A code that was not one leaves the sign-in under way, to paste again;
      // any other refusal used it up, so the next try starts again.
      if (!(error instanceof ApiError && error.status === 422)) this.connectSignIn = undefined;
      this.connectMessage = (error as Error).message;
    } finally {
      if (attempt === this.connectAttempt) this.connectBusy = false;
    }
    await this.updateComplete;
    if (attempt === this.connectAttempt) this.find<HTMLElement>('dialog.connect [autofocus]')?.focus();
  }

  private async disconnect(): Promise<void> {
    this.connectBusy = true;
    const name = this.connectName;
    const display = this.connecting?.display ?? '';
    const attempt = this.connectAttempt;
    try {
      await api.connect.clear(name);
      this.setConnected(name, false, false);
      // Closed meanwhile, perhaps to open another server's dialog: leave that one be.
      if (attempt !== this.connectAttempt) return;
      this.closeConnect();
      this.say(t('disconnect_done', { name: display }));
    } catch (error) {
      if (attempt === this.connectAttempt) this.connectMessage = (error as Error).message;
    } finally {
      if (attempt === this.connectAttempt) this.connectBusy = false;
    }
  }

  private connectDialog() {
    if (!this.config?.connects?.length) return nothing;
    const connect = this.connecting;
    if (!connect) return html`<dialog class="connect" @close=${this.connectClosed}></dialog>`;
    const name = connect.display;
    const message = this.connectMessage
      ? html`<div id="oa-connect-message" class="connect-message" role="alert" ?data-warning=${this.connectWarned}>
          ${icon('alert')}<p>${this.connectMessage}</p></div>`
      : nothing;
    const oauth = connect.sign_in === 'oauth';
    // A token or a pasted code is never typed into a page that is not the portal's own: the widget sends these to the full page.
    if (this.widget && !connect.connected && connectsOnFullPage(connect)) {
      return html`<dialog class="connect" aria-labelledby="oa-connect-title" @close=${this.connectClosed}>
        <h3 id="oa-connect-title">${t('connect_title', { name })}</h3>
        <p><a class="btn primary connect-full" href=${this.fullPage} autofocus>${t('connect_full_page', { name })}</a></p>
        <div class="confirm-actions">
          <button type="button" class="btn" @click=${this.closeConnect}>${t('cancel')}</button>
        </div>
      </dialog>`;
    }
    if (oauth && !connect.connected) return html`<dialog class="connect" aria-labelledby="oa-connect-title" @close=${this.connectClosed}>${this.signInContent(connect, message)}</dialog>`;
    const content = connect.connected ? html`
        <h3 id="oa-connect-title">${t('disconnect_title', { name })}</h3>
        ${oauth && connect.account ? html`<p>${t('signed_in_as', { name, account: connect.account })}</p>` : nothing}
        <p>${oauth ? t('signout_body', { name }) : t('disconnect_body', { name })}</p>
        ${!oauth && connect.verified === false ? html`<p>${t('connect_unchecked')}</p>` : nothing}
        ${message}
        <div class="confirm-actions">
          <button type="button" class="btn" autofocus @click=${this.closeConnect}>${t('close')}</button>
          <button type="button" class="btn danger" ?disabled=${this.connectBusy} @click=${this.disconnect}>${t('disconnect')}</button>
        </div>` : html`
        <form class="connect-form" @submit=${this.submitToken}>
          <h3 id="oa-connect-title">${t('connect_title', { name })}</h3>
          <p>${t('connect_allows', { name })}</p>
          ${connect.note ? html`<p>${connect.note}</p>` : nothing}
          <p>${t('connect_keep')}</p>
          ${connect.url ? html`<p><a class="connect-link" href=${connect.url} target="_blank" rel="noopener noreferrer">${t('connect_link', { name })}<span class="vh"> ${t('new_tab')}</span></a></p>` : nothing}
          <label class="connect-label" for="oa-connect-token">${t('connect_token', { name })}</label>
          <input id="oa-connect-token" class="connect-token" type="password" autocomplete="off" spellcheck="false" autocapitalize="off" autofocus
                 ?readonly=${this.connectBusy} @input=${this.connectEdited}
                 aria-describedby=${this.connectMessage ? 'oa-connect-message' : nothing} aria-invalid=${this.connectMessage && !this.connectWarned ? 'true' : nothing}>
          ${message}
          <div class="confirm-actions">
            <button type="button" class="btn" @click=${this.closeConnect}>${t('cancel')}</button>
            <button type="submit" class="btn primary" ?disabled=${this.connectBusy}>${this.connectWarned ? t('connect_anyway') : t('connect')}</button>
          </div>
        </form>`;
    return html`<dialog class="connect" aria-labelledby="oa-connect-title" @close=${this.connectClosed}>${content}</dialog>`;
  }

  /**
   * A server the user signs in to at its provider: first Sign in with X,
   * then a link to the provider's page, and either a wait for it to come
   * back to the portal or a field for the code it shows.
   */
  private signInContent(connect: Connectable, message: unknown) {
    const name = connect.display;
    const signIn = this.connectSignIn;
    const intro = html`
      <h3 id="oa-connect-title">${t('connect_title', { name })}</h3>
      <p>${t('connect_allows', { name })}</p>
      ${connect.note ? html`<p>${connect.note}</p>` : nothing}
      <p>${t('signin_keep')}</p>`;
    if (!signIn) {
      return html`${intro}${message}
        <div class="confirm-actions">
          <button type="button" class="btn" @click=${this.closeConnect}>${t('cancel')}</button>
          <button type="button" class="btn primary signin-start" autofocus ?disabled=${this.connectBusy} @click=${this.startSignIn}>${t('signin', { name })}</button>
        </div>`;
    }
    const link = html`<p><a class="connect-link signin-link" href=${signIn.url} target="_blank" rel="noopener noreferrer" autofocus>${t('signin_continue', { name })}<span class="vh"> ${t('new_tab')}</span></a></p>`;
    const again = html`<button type="button" class="btn signin-again" ?autofocus=${signIn.url === ''} ?disabled=${this.connectBusy} @click=${this.startSignIn}>${t('signin_again')}</button>`;
    // Waiting on a sign-in started before a close or reload, whose address this page no longer has.
    if (signIn.url === '') {
      return html`${intro}
        <p>${t('signin_elsewhere', { name })}</p>
        ${message}
        <div class="confirm-actions">
          <button type="button" class="btn" @click=${this.closeConnect}>${t('cancel')}</button>
          ${again}
        </div>`;
    }
    if (signIn.callback === 'portal') {
      return html`${intro}
        <p>${t('signin_portal', { name })}</p>
        ${link}
        ${this.widget ? nothing : html`<p><a class="signin-here" href=${signIn.url} rel="noreferrer">${t('signin_here')}</a></p>`}
        ${message}
        <div class="confirm-actions">
          <button type="button" class="btn" @click=${this.closeConnect}>${t('cancel')}</button>
          ${again}
        </div>`;
    }
    return html`
      <form class="connect-form" @submit=${this.submitCode}>
        ${intro}
        <p>${t('signin_paste', { name })}</p>
        ${link}
        <label class="connect-label" for="oa-connect-code">${t('signin_code', { name })}</label>
        <input id="oa-connect-code" class="connect-code" type="text" required autocomplete="off" spellcheck="false" autocapitalize="off"
               ?readonly=${this.connectBusy} aria-describedby=${this.connectMessage ? 'oa-connect-message' : nothing}>
        ${message}
        <div class="confirm-actions">
          <button type="button" class="btn" @click=${this.closeConnect}>${t('cancel')}</button>
          ${again}
          <button type="submit" class="btn primary" ?disabled=${this.connectBusy}>${t('connect')}</button>
        </div>
      </form>`;
  }

  // -- runs ---------------------------------------------------------------

  private async send(text: string, project?: string): Promise<void> {
    if (this.run !== null) return;
    this.error = '';
    this.notice = '';
    try {
      if (this.currentId === null) {
        const created = await api.create();
        this.conversations = [created, ...this.conversations];
        this.currentId = created.id;
      }
    } catch (error) {
      this.error = (error as Error).message;
      this.composer?.setValue(text);
      return;
    }
    // Cards still waiting are answered "not now"; the server raises them
    // again when this run ends.
    const resume: Answer[] = this.approvals.map((a) => ({ interruptId: a.id, status: 'cancelled' }));
    const message = { id: newId(), content: text };
    this.thread?.anchorQuestion();
    this.items = [...this.items, { kind: 'user', id: message.id, text }];
    this.approvals = [];
    this.decisions = new Map();
    const accepted = await this.stream({ message, resume, ...(project ? { project } : {}) });
    if (!accepted) {
      this.thread?.withdrawQuestion();
      this.items = this.items.filter((item) => item.id !== message.id);
      if (this.composer && this.composer.value === '') this.composer.setValue(text);
    }
  }

  /**
   * Records a decision on one card. The answers go to the server together,
   * once every waiting card has one, since a run must answer them all.
   */
  private async decide(interrupt: Interrupt, approve: boolean | null): Promise<void> {
    if (this.run !== null) return;
    const decisions = new Map(this.decisions);
    if (approve === null) decisions.delete(interrupt.id);
    else decisions.set(interrupt.id, approve);
    this.decisions = decisions;
    await this.updateComplete;
    await this.thread?.updateComplete;

    if (approve === null) {
      this.find<HTMLElement>(`.approval[data-interrupt="${interrupt.id}"] [data-answer="reject"]`)?.focus();
      return;
    }
    await this.uncover();
    if (this.approvals.some((a) => !decisions.has(a.id))) {
      this.thread?.focusFirstOpen();
      return;
    }
    const resume: Answer[] = this.approvals.map((a) => ({ interruptId: a.id, status: 'resolved', payload: { approve: decisions.get(a.id) === true } }));
    void this.focusComposer();
    await this.stream({ resume });
  }

  /** Runs one event stream into the thread. Resolves to whether the server accepted it. */
  private async stream(input: { message?: { id: string; content: string }; resume?: Answer[]; regenerate?: boolean; project?: string }): Promise<boolean> {
    const threadId = this.currentId;
    if (threadId === null) return false;
    this.stopPolling();
    const run: Run = { threadId, runId: newId(), controller: new AbortController(), finished: false, stopping: false };
    this.run = run;
    // Left from a run that never said them, or a recheck after it, they are not this run's to say.
    this.brokeDuringRun = [];
    this.busy = true;
    this.status = t('thinking');
    this.stopped = false;
    this.say(t('thinking'));
    let accepted = true;
    let newCards = false;

    const onEvent = (event: AgEvent): void => {
      if (this.run !== run) return;
      this.handle(event, run, () => {
        newCards = true;
      });
    };

    try {
      await api.run(threadId, run.runId, input, run.controller.signal, onEvent);
      if (!run.finished && this.run === run) this.error = t('connection_closed');
    } catch (error) {
      if (error instanceof ApiError) {
        accepted = false;
        // A refused try-again says why in the server's words, such as an answer that asked for a change.
        if (error.status === 409) this.notice = input.regenerate && error.message !== RUN_ACTIVE ? error.message : t('still_answering');
        else if (error.status === 429) this.notice = error.message;
        else if (error.status === 404 && input.resume?.length) this.notice = t('approvals_changed');
        else this.error = error.message;
      } else if ((error as Error).name !== 'AbortError' && this.run === run) {
        this.error = (error as Error).message;
      }
    }

    if (this.run === run) {
      this.run = null;
      this.busy = false;
      this.status = '';
      this.streamingId = null;
    }
    await this.reload();
    void this.refreshList();
    await this.updateComplete;
    if (newCards) {
      await this.uncover();
      await this.thread?.updateComplete;
      this.thread?.focusFirstOpen();
    }
    return accepted;
  }

  private assistantItem(id: string): Extract<Item, { kind: 'assistant' }> {
    const found = this.items.find((item): item is Extract<Item, { kind: 'assistant' }> => item.kind === 'assistant' && item.id === id);
    if (found) return found;
    const item: Extract<Item, { kind: 'assistant' }> = { kind: 'assistant', id, text: '', tools: [] };
    this.items.push(item);
    return item;
  }

  private findTool(id: string | undefined) {
    for (const item of this.items) if (item.kind === 'assistant') for (const tool of item.tools) if (tool.id === id) return tool;
    return undefined;
  }

  private handle(event: AgEvent, run: Run, cardsRaised: () => void): void {
    switch (event.type) {
      case 'MESSAGES_SNAPSHOT': {
        const before = this.items;
        this.items = itemsFrom(event.messages ?? [], this.calls);
        this.noteBroken(before);
        break;
      }
      case 'TEXT_MESSAGE_START':
        if (event.messageId) {
          this.assistantItem(event.messageId);
          this.streamingId = event.messageId;
          this.status = '';
          this.touch();
        }
        break;
      case 'TEXT_MESSAGE_CONTENT':
        if (event.messageId) {
          this.assistantItem(event.messageId).text += event.delta ?? '';
          this.touch();
        }
        break;
      case 'TEXT_MESSAGE_END':
        this.streamingId = null;
        this.touch();
        break;
      case 'TOOL_CALL_START': {
        const parent = this.assistantItem(event.parentMessageId ?? newId());
        parent.tools.push({ id: event.toolCallId ?? '', name: event.toolCallName ?? '', args: '', status: 'running' });
        this.touch();
        break;
      }
      case 'TOOL_CALL_ARGS': {
        const tool = this.findTool(event.toolCallId);
        if (tool) tool.args += event.delta ?? '';
        this.touch();
        break;
      }
      case 'TOOL_CALL_RESULT': {
        const tool = this.findTool(event.toolCallId);
        if (tool) {
          tool.result = typeof event.content === 'string' ? event.content : '';
          tool.status = tool.result.startsWith('Error:') ? 'failed' : 'done';
        }
        this.touch();
        break;
      }
      // A chart a tool sent, keyed by its call; the thread shows the turn's last one.
      case 'ACTIVITY_SNAPSHOT': {
        const tool = event.activityType === 'xdmod-chart' ? this.findTool(event.messageId) : undefined;
        const content = typeof event.content === 'object' ? event.content : undefined;
        const chart = tool && content ? chartFrom(tool.id, content.chart, content.instance) : undefined;
        if (tool && chart) {
          tool.chart = chart;
          this.touch();
          this.chartArrived(tool.id);
        }
        break;
      }
      case 'CUSTOM': {
        // The question's whole record of servers to connect; the latest one sent wins, and an empty one drops its buttons.
        if (event.name === 'connect_needed') {
          const before = this.items;
          const needed = event.value?.needed ?? [];
          this.items = before.map((item) => {
            if (item.kind !== 'user' || item.id !== event.value?.questionId) return item;
            const { connectNeeded: _, ...rest } = item;
            return needed.length ? { ...rest, connectNeeded: needed } : rest;
          });
          this.noteBroken(before);
          break;
        }
        const model = event.name === 'answer_model' ? event.value?.model : undefined;
        if (event.value?.messageId && model?.moved_from) {
          const item = this.assistantItem(event.value.messageId);
          const moved = movedLine(this.items, this.items.indexOf(item), { entry: model.entry, from: model.moved_from, why: model.moved_why ?? 'unavailable' });
          item.entry = model.entry;
          if (moved) item.moved = moved;
          this.touch();
        }
        break;
      }
      case 'STEP_STARTED':
        this.status = event.metadata?.label ? `${event.metadata.label}…` : t('thinking');
        this.say(this.status);
        break;
      case 'STEP_FINISHED':
        this.status = t('thinking');
        break;
      case 'RUN_FINISHED': {
        run.finished = true;
        const rechecked = this.recheckConnected();
        const outcome = event.outcome;
        let ending = '';
        if (outcome?.type === 'interrupt' && outcome.interrupts?.length) {
          this.approvals = outcome.interrupts;
          this.decisions = new Map();
          cardsRaised();
          const first = outcome.interrupts[0]?.metadata;
          ending = t('approval_needed', { summary: first?.title ?? first?.tool ?? '' });
        } else if (outcome?.type === 'cancelled') {
          this.stopped = true;
          ending = t('stopped_announce');
        } else {
          const last = [...this.items].reverse().find((item) => item.kind === 'assistant');
          if (last && last.kind === 'assistant' && event.result?.cutShort) {
            last.incomplete = 'length';
            this.touch();
            ending = t('answer_cut_short', { text: plainText(last.text) });
          } else if (last && last.kind === 'assistant' && last.text.trim()) ending = t('answer_complete', { text: plainText(last.text) });
        }
        void this.sayAtEnd(ending, rechecked);
        break;
      }
      case 'RUN_ERROR':
        run.finished = true;
        // After the alert, the Connect buttons under the question, and any break, are said once.
        void this.sayAtEnd('', this.recheckConnected());
        this.error = event.message ?? t('connection_closed');
        break;
    }
  }

  // Stop asks the server to end the run; the stream then ends with a
  // cancelled outcome. If it does not end promptly this page stops reading
  // it; a run the server did not stop is then shown as still answering,
  // with Stop offered again.
  private async stop(): Promise<void> {
    const run = this.run;
    if (run === null) {
      await this.stopElsewhere();
      return;
    }
    if (run.stopping) return;
    run.stopping = true;
    try {
      await api.cancel(run.threadId, run.runId);
    } catch {
      // The connection is closed below either way.
    }
    for (let waited = 0; waited < 2000 && this.run === run; waited += 50) await sleep(50);
    if (this.run === run) run.controller.abort();
  }

  /** Stops a run this page did not start, such as one from a page since left. */
  private async stopElsewhere(): Promise<void> {
    const id = this.currentId;
    const runId = this.answeringRun;
    if (id === null || runId === null || !this.answering) return;
    try {
      await api.cancel(id, runId);
    } catch {
      // It may have ended already; reading the conversation shows which.
    }
    for (let waited = 0; waited < 2000 && this.currentId === id && this.answering; waited += 250) {
      await sleep(250);
      if (this.currentId === id) await this.reload();
    }
    await this.focusComposer();
  }

  /** Leaves a running answer when the conversation it belongs to is going away. */
  private abandon(): void {
    const run = this.run;
    if (run === null) return;
    this.run = null;
    this.busy = false;
    this.status = '';
    this.streamingId = null;
    void api.cancel(run.threadId, run.runId).catch(() => {}).then(() => run.controller.abort());
  }

  /** Rates an answer at once, and puts the rating back if the server refuses it. */
  private async rate(item: Item, rating: Rating): Promise<void> {
    const id = this.currentId;
    if (id === null) return;
    const before = this.ratings;
    this.ratings = { ...before, [item.id]: rating };
    this.thank(null);
    try {
      await api.rate(id, item.id, rating);
      // A later rating of the same answer, made while this one was saving,
      // speaks for itself.
      if (this.currentId !== id || this.ratings[item.id] !== rating) return;
      // The live region speaks only on a change, and two answers rated alike
      // would say the same words.
      this.say('');
      await this.updateComplete;
      this.say(t('rated', { label: t(rating === 'helpful' ? 'rate_helpful' : 'rate_not_helpful').toLowerCase() }));
      this.thank(item.id);
    } catch (error) {
      if (this.currentId !== id) return;
      this.ratings = before;
      this.error = (error as Error).message;
    }
  }

  private thankTimer: ReturnType<typeof setTimeout> | undefined;

  /** Shows the thanks beside one answer's rating for 3 seconds, or hides it. Each call restarts the time. */
  private thank(id: string | null): void {
    clearTimeout(this.thankTimer);
    this.ratedId = id;
    if (id !== null) this.thankTimer = setTimeout(() => { this.ratedId = null; }, 3000);
  }

  /** Answers the last question again, in place of its answer. */
  private async retry(project?: string): Promise<void> {
    if (this.run !== null || !this.canRetry) return;
    this.error = '';
    this.notice = '';
    const question = this.items.map((i) => i.kind).lastIndexOf('user');
    const before = this.items;
    const pane = this.pane;
    this.thread?.anchorQuestion(true);
    this.items = this.items.slice(0, question + 1);
    this.canRetry = false;
    // The button goes with the answer, so focus goes to the message box.
    void this.focusComposer();
    const accepted = await this.stream({ regenerate: true, ...(project ? { project } : {}) });
    if (!accepted) {
      this.thread?.withdrawQuestion();
      this.items = before;
      this.pane = pane;
      await this.reload();
    }
  }

  private async copyItem(item: Item): Promise<void> {
    await navigator.clipboard.writeText(item.text.trim());
    this.copiedId = item.id;
    this.say(t('copied'));
    setTimeout(() => {
      if (this.copiedId === item.id) this.copiedId = null;
    }, 2000);
  }

  // -- side pane ------------------------------------------------------------

  // Focus moves into the pane when it opens and goes back to the control
  // that opened it when it closes.
  private async openPane(item: PaneItem): Promise<void> {
    if (this.pane?.key === item.key) {
      // Its own entry closed it, so focus goes back there even if it opened by itself.
      if (this.pane.kind === 'chart') this.pane = { ...this.pane, auto: false };
      void this.closePane();
      return;
    }
    this.pane = item;
    this.listOpen = false;
    await this.updateComplete;
    this.find<HTMLElement>('.pane')?.focus();
    // The live region speaks only on a change, and the same kind of item
    // opened twice would say the same words.
    this.say('');
    await this.updateComplete;
    // Focus lands on the pane, named Settings, which says it already.
    if (item.kind !== 'settings') this.say(t('pane_opened', { title: item.title }));
  }

  /** The charts the pane has opened by itself, each once. */
  private readonly chartsShown = new Set<string>();
  /** What had focus when a chart opened the pane by itself, for focus to go back to. */
  private autoReturn: HTMLElement | null = null;

  /**
   * A chart just arrived in the live answer. The pane opens on it by itself,
   * once per chart, as ACCESS's chart panel does, when the pane is closed or
   * shows another chart (a newer chart replaces an older one, chosen or not).
   * It does not take the pane from a code block, table or tool call the
   * reader opened, and it does not open as the sheet over the thread, on a
   * narrow page or in the widget, where it would hide the answer being
   * written and the message box: there the chart's entry opens it. A pane
   * on the chart's turn already follows it. Focus stays where it is.
   */
  private chartArrived(call: string): void {
    if (this.chartsShown.has(call)) return;
    this.chartsShown.add(call);
    const found = this.chartOf((c) => c.toolCallId === call);
    if (!found) return;
    const key = `chart:${found.shown.turn}`;
    if (this.pane?.key === key || (this.pane && this.pane.kind !== 'chart') || this.sheetOnly) {
      this.announce(t('chart_ready', { title: found.label }));
      return;
    }
    const active = this.shadowRoot?.activeElement;
    this.autoReturn = active instanceof HTMLElement && !active.closest('.pane') ? active : null;
    this.pane = { key, kind: 'chart', title: found.label, turn: found.shown.turn, auto: true };
    loadChart();
    this.announce(t('pane_opened', { title: found.label }));
  }

  /** Says text in the live region even when it is what was said last. */
  private announce(text: string): void {
    this.say('');
    void this.updateComplete.then(() => this.say(text));
  }

  /** True where the pane can only be a sheet over the thread: in the widget, or on a page 56rem wide or less. */
  private get sheetOnly(): boolean {
    const panel = this.find<HTMLElement>('.panel');
    if (this.widget || !panel) return true;
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    return panel.getBoundingClientRect().width / rem <= 56;
  }

  /** The turn chart that matches, with its name, or undefined when none does. */
  private chartOf(match: (chart: TurnChart) => boolean): { shown: TurnChart; label: string } | undefined {
    const charts = [...turnCharts(this.items).values()];
    const shown = charts.find(match);
    return shown ? { shown, label: chartLabels(charts).get(shown.toolCallId) ?? shown.chart.measure.label } : undefined;
  }

  /** The chart a turn shows now, with its name. */
  private paneChart(turn: string): { shown: TurnChart; label: string } | undefined {
    return this.chartOf((c) => c.turn === turn);
  }

  /** True while the pane is a sheet over the thread and the composer. */
  private get covered(): boolean {
    const thread = this.thread;
    return this.pane !== null && thread !== null && getComputedStyle(thread).visibility === 'hidden';
  }

  // Something in the thread needs the reader, such as a new approval card:
  // a pane covering the thread gives way, without taking focus anywhere.
  private async uncover(): Promise<void> {
    if (!this.covered) return;
    this.pane = null;
    await this.updateComplete;
  }

  private async closePane(): Promise<void> {
    const key = this.pane?.key;
    // A chart that opened by itself goes back to what had focus then.
    const auto = this.pane?.kind === 'chart' && this.pane.auto === true;
    const settings = this.pane?.kind === 'settings';
    const back = auto && this.autoReturn?.isConnected ? this.autoReturn : null;
    this.pane = null;
    this.autoReturn = null;
    await this.updateComplete;
    if (!key) return;
    const opener = settings ? this.find<HTMLElement>('.gear') : auto ? back : this.thread?.opener(key);
    if (opener) opener.focus();
    else this.composer?.focusInput();
  }

  private async copyPane(): Promise<void> {
    if (this.pane?.kind !== 'code') return;
    await navigator.clipboard.writeText(this.pane.text);
    this.say(t('copied'));
  }

  private settingsBody() {
    const connects = this.config?.connects ?? [];
    return html`
      <h3 id="oa-connections-title" class="tool-label">${t('connections')}</h3>
      <ul class="connections" aria-labelledby="oa-connections-title">
        ${connects.map((connect) => {
          const status = connect.broken ? t('status_signed_out') : connect.connected ? (connect.account ? t('status_connected_as', { account: connect.account }) : t('status_connected')) : t('status_not_connected');
          return html`
          <li class="connection" data-server=${connect.name}>
            <span class="connection-name">${connect.display}</span>
            <span class="connection-status" ?data-broken=${connect.broken}>${connect.broken ? icon('alert') : connect.connected ? icon('check') : nothing}${status}</span>
            ${connect.connected || !connect.note ? nothing : html`<span class="connection-note">${connect.note}</span>`}
            <button type="button" class=${`btn connect-open${connect.connected ? '' : ' primary'}`} data-server=${connect.name} aria-haspopup="dialog" ?data-connected=${connect.connected}
                    @click=${(event: Event) => this.openConnect(connect.name, event.currentTarget as HTMLElement)}>${connect.connected ? t('disconnect_named', { name: connect.display }) : t('connect_open', { name: connect.display })}</button>
          </li>`;
        })}
      </ul>`;
  }

  private paneBody(pane: PaneItem) {
    if (pane.kind === 'settings') return this.settingsBody();
    if (pane.kind === 'code') return html`<pre class="pane-code" tabindex="0" role="group" aria-label=${t('code')}>${pane.text}</pre>`;
    if (pane.kind === 'table') return html`<div class="table-wrap" tabindex="0" role="group" aria-label=${t('table')}>${pane.table}</div>`;
    if (pane.kind === 'chart') {
      const found = this.paneChart(pane.turn);
      if (!found) return nothing;
      const call = found.shown.toolCallId;
      // Keyed by the call, so another chart starts in its own Chart view.
      return keyed(call, html`<oa-chart data-call=${call} .chart=${found.shown.chart} .instance=${found.shown.instance} .label=${found.label} .scheme=${this.scheme} .png=${!this.widget}></oa-chart>`);
    }
    const tool = this.items.flatMap((item) => (item.kind === 'assistant' ? item.tools : [])).find((view) => view.id === pane.id);
    if (!tool) return nothing;
    // Arguments still arriving are not yet JSON, and are shown as they are.
    let args: Array<[string, unknown]> | null = null;
    try {
      const parsed = JSON.parse(tool.args) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = Object.entries(parsed as Record<string, unknown>);
    } catch {
      // Shown raw below.
    }
    return html`
      <p class="pane-state" data-status=${tool.status}>${t(`status_${tool.status}` as Parameters<typeof t>[0])}</p>
      ${args?.length ? html`
        <h3 class="tool-label">${t('tool_args')}</h3>
        <dl class="fields">${args.map(([key, value]) => html`<dt>${key}</dt><dd><code>${argText(value)}</code></dd>`)}</dl>` : nothing}
      ${args === null && tool.args.trim() !== '' ? html`
        <h3 class="tool-label">${t('tool_args')}</h3>
        <pre class="pane-code" tabindex="0" role="group" aria-label=${t('tool_args')}>${tool.args}</pre>` : nothing}
      ${tool.result !== undefined ? html`
        <h3 class="tool-label">${t('tool_result')}</h3>
        <pre class="pane-code" tabindex="0" role="group" aria-label=${t('tool_result')}>${tool.result}</pre>` : nothing}`;
  }

  private paneView(pane: PaneItem) {
    return html`
      <section class="pane" id="oa-pane" ?data-wide=${this.paneWide} tabindex="-1" aria-labelledby="oa-pane-title">
        <div class="pane-bar">
          <h2 id="oa-pane-title" tabindex="-1">${pane.kind === 'chart' ? (this.paneChart(pane.turn)?.label ?? '') : pane.title}</h2>
          ${pane.kind === 'code' ? html`
            <button type="button" class="btn ghost icon-btn" aria-label=${t('copy_code')} title=${t('copy_code')} @click=${this.copyPane}>${icon('copy')}</button>` : nothing}
          <button type="button" class="btn ghost icon-btn pane-width" aria-label=${t('pane_wider')} title=${t('pane_wider')} aria-pressed=${String(this.paneWide)}
                  @click=${() => { this.paneWide = !this.paneWide; }}>${icon('widen')}</button>
          <button type="button" class="btn ghost icon-btn pane-close" aria-label=${t('pane_close')} title=${t('pane_close')} @click=${this.closePane}>${icon('close')}</button>
        </div>
        <div class="pane-body">${this.paneBody(pane)}</div>
      </section>`;
  }

  // -- narrow layout --------------------------------------------------------

  /**
   * Whether the list button docks the list beside the thread rather than
   * opening it over the thread: on the full page, wider than 44rem, and
   * outside the band where the open pane folds the list away.
   */
  private get docks(): boolean {
    const panel = this.find<HTMLElement>('.panel');
    if (this.widget || !panel) return false;
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const width = panel.getBoundingClientRect().width / rem;
    return width > 44 && !(this.pane !== null && width <= 72);
  }

  /** Docks the list beside the thread, or puts it away, and remembers which for the browser. */
  private async showList(shown: boolean): Promise<void> {
    this.listShown = shown;
    writeListShown(shown);
    await this.updateComplete;
    if (shown) this.list?.focusFirst();
    else this.find<HTMLElement>('.list-toggle')?.focus();
  }

  private async toggleList(open = !this.listOpen): Promise<void> {
    this.listOpen = open;
    await this.updateComplete;
    if (open) this.list?.focusFirst();
    else this.find<HTMLElement>('.list-toggle')?.focus();
  }

  /** The projects to pick from: offered for a conversation with no question yet, and while the last turn waits for one. */
  private projectChoices(): string[] {
    const projects = this.config?.projects ?? [];
    return !this.loading && this.project === '' && (this.items.length === 0 || this.waitingForProject()) ? projects : [];
  }

  /** With several models: the model of the latest answer that recorded one, else the one a new conversation would get. */
  private modelName(): string {
    if (!this.config?.models) return '';
    const names = this.namesOfModels();
    for (let i = this.items.length - 1; i >= 0; i--) {
      const item = this.items[i]!;
      if (item.kind === 'assistant' && item.entry !== undefined) return names[item.entry] ?? item.entry;
    }
    // A conversation with no answer yet is shown the model it would get; one with answers but no recorded model (a refusal, or from before the catalog) shows none.
    return this.items.some((item) => item.kind === 'assistant') ? '' : (this.config?.model ?? '');
  }

  private waitingForProject(): boolean {
    const last = this.items.at(-1);
    return last?.kind === 'assistant' && last.refusal === 'choose_project';
  }

  /** The conversation's questions, oldest first, kept as one array while the items are the same. */
  private questions(): string[] {
    if (this.questionsOf !== this.items) {
      this.questionsOf = this.items;
      const list = this.items.flatMap((item) => (item.kind === 'user' && item.text.trim() !== '' ? [item.text] : []));
      // The same array while the questions are the same, so a streaming answer does not redraw the message box.
      if (list.length !== this.questionList.length || list.some((text, i) => text !== this.questionList[i])) this.questionList = list;
    }
    return this.questionList;
  }

  private questionsOf: Item[] | null = null;
  private questionList: string[] = [];

  private onKeydown(event: KeyboardEvent): void {
    // Previous and next question, from anywhere in the assistant: Command+Option on a Mac, as in VS Code; elsewhere
    // Alt+Shift, since Control+Alt with an arrow turns the screen on many PCs and moves through tables in screen readers.
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && event.altKey && !event.ctrlKey && (isMac() ? event.metaKey && !event.shiftKey : event.shiftKey && !event.metaKey)
        && !event.defaultPrevented && !event.isComposing && !this.find('dialog[open]')) {
      event.preventDefault();
      this.thread?.goToQuestion(event.key === 'ArrowUp' ? -1 : 1);
      return;
    }
    if (event.key !== 'Escape' || event.defaultPrevented || this.find('dialog[open]')) return;
    const fromComposer = event.composedPath().some((node) => node instanceof Element && node.localName === 'ood-agent-composer');
    if (this.listOpen && this.narrow) void this.toggleList(false);
    else if (this.pane) {
      if (!fromComposer) void this.closePane();
    }
    // Escape closes the widget from anywhere but a message being written.
    else if (this.widget && this.widgetOpen && !(fromComposer && this.composer?.value.trim())) void this.toggleWidget(false);
  }

  /** The full page's address, at the open conversation. */
  private get fullPage(): string {
    return `${APP_URL}${this.currentId ? `#${encodeURIComponent(this.currentId)}` : ''}`;
  }

  private bar(name: string, current: Summary | undefined) {
    const title = html`<span class="bar-name">${name}</span>${current ? html`<span class="bar-sep" aria-hidden="true">/</span><span class="vh">, </span><span class="bar-title">${current.title}</span>` : nothing}`;
    const toggle = html`
      <button type="button" class="btn ghost list-toggle" aria-label=${t('show_list')} title=${t('show_list')}
              aria-expanded=${String(this.listOpen)} @click=${() => (this.docks ? this.showList(true) : this.toggleList(true))}>
        ${icon('list')}<span class="list-label" aria-hidden="true">${t('conversations')}</span>
      </button>`;
    const fresh = html`
      <button type="button" class="btn new" aria-label=${t('new_conversation')} title=${t('new_conversation')} @click=${this.newConversation}>
        ${icon('plus')}<span class="new-label" aria-hidden="true">${t('new_conversation')}</span>
      </button>`;
    // On another page the widget's title is a section heading under that page's own.
    if (this.widget) {
      return html`
        <div class="bar">
          ${toggle}
          <h2 id="oa-title" class="bar-heading">${title}</h2>
          ${fresh}
          <a class="btn ghost icon-btn full-page" href=${this.fullPage}
             aria-label=${t('open_full_page')} title=${t('open_full_page')}>${icon('expand')}</a>
          <button type="button" class="btn ghost icon-btn widget-close" aria-label=${t('close_assistant')} title=${t('close_assistant')}
                  @click=${() => this.toggleWidget(false)}>${icon('close')}</button>
        </div>`;
    }
    const connects = this.config?.connects ?? [];
    const attention = connects.some((connect) => connect.broken);
    const settingsOpen = this.pane?.kind === 'settings';
    const gear = connects.length === 0 ? nothing : html`
      <button type="button" class="btn ghost icon-btn gear" aria-label=${attention ? t('settings_attention') : t('settings')} title=${attention ? t('settings_attention') : t('settings')}
              aria-expanded=${String(settingsOpen)} aria-controls=${settingsOpen ? 'oa-pane' : nothing}
              @click=${() => this.openPane({ key: 'settings', kind: 'settings', title: t('settings') })}>${icon('gear')}${attention ? html`<span class="gear-dot" aria-hidden="true"></span>` : nothing}</button>`;
    return html`
      <div class="bar">
        <a class="btn ghost home" href=${dashboardUrl()} aria-label=${t('dashboard_back')} title=${t('dashboard_back')}>${icon('home')}<span class="home-label">${t('dashboard')}</span></a>
        ${toggle}
        <h1 id="oa-title" class="bar-heading">${title}</h1>
        ${gear}
        ${fresh}
      </div>`;
  }

  // Links to portal pages are kept only for paths a tool gave in the
  // conversation on screen, so the record is renewed before each render.
  // The widget's state is kept for the tab as it changes.
  protected override willUpdate(changed: PropertyValues<this>): void {
    super.willUpdate(changed);
    setToolResults(this.items.flatMap((item) => (item.kind === 'assistant' ? item.tools : [])));
    // A chart whose answer was taken back, as by Try again, leaves the pane.
    if (this.pane?.kind === 'chart' && !this.paneChart(this.pane.turn)) this.pane = null;
    // A control in the pane's chart, kept to be found again in a newer chart of the turn.
    const active = this.shadowRoot?.activeElement;
    const chart = active instanceof HTMLElement ? active.closest<HTMLElement>('.pane oa-chart') : null;
    this.paneFocus = chart && active instanceof HTMLElement ? { call: chart.dataset.call ?? '', control: controlOf(active) } : null;
    if (this.widget && this.config && (changed.has('widgetOpen') || changed.has('currentId'))) writeWidgetState({ open: this.widgetOpen, id: this.currentId });
  }

  override render() {
    const name = this.config?.name || t('title');
    const current = this.conversations.find((c) => c.id === this.currentId);
    const enabled = this.config?.enabled !== false;
    const widget = this.widget;
    // An answer started on a page since left, or in another tab.
    const elsewhere = this.answering && !this.busy;
    // A widget is shown only where the assistant is on and its settings loaded.
    if (widget && this.config?.enabled !== true) return html`<div class="oa" data-mode="widget"><span class="probe" hidden></span></div>`;
    const body = html`
            ${this.bar(name, current)}
            <ood-agent-thread
              .items=${this.items} .approvals=${this.approvals} .decisions=${this.decisions} .config=${this.config}
              .loading=${this.loading} .busy=${this.busy || elsewhere} .streamingId=${this.streamingId} .status=${elsewhere ? t('answering_elsewhere') : this.status}
              .error=${this.error} .notice=${this.notice} .changeRunning=${this.calls.some((c) => c.running)}
              .stopped=${this.stopped} .copiedId=${this.copiedId} .ratedId=${this.ratedId} .paneKey=${this.pane?.key ?? null}
              @oa-pane=${(event: CustomEvent<PaneItem>) => this.openPane(event.detail)}
              @oa-starter=${(event: CustomEvent<{ text: string }>) => { void this.send(event.detail.text); void this.focusComposer(); }}
              @oa-decide=${(event: CustomEvent<{ interrupt: Interrupt; approve: boolean | null }>) => this.decide(event.detail.interrupt, event.detail.approve)}
              @oa-copy=${(event: CustomEvent<{ item: Item }>) => this.copyItem(event.detail.item)}
              .ratings=${this.ratings} .canRetry=${this.canRetry} .modelNames=${this.namesOfModels()} .scheme=${this.scheme} .widget=${widget} .fullPage=${widget ? this.fullPage : ''} .unconfirmed=${this.unconfirmed}
              @oa-connect=${(event: CustomEvent<{ server: string; opener: HTMLElement }>) => this.openConnect(event.detail.server, event.detail.opener)}
              @oa-rate=${(event: CustomEvent<{ item: Item; rating: Rating }>) => this.rate(event.detail.item, event.detail.rating)}
              @oa-retry=${() => this.retry()}
              @oa-say=${(event: CustomEvent<{ text: string }>) => this.say(event.detail.text)}
              @oa-to-end=${() => this.composer?.focusInput({ preventScroll: true })}
              .sending=${this.run !== null}
              @oa-scrolls=${(event: CustomEvent<{ scrolls: boolean }>) => { this.threadScrolls = event.detail.scrolls; }}
              @oa-ask-again=${(event: CustomEvent<{ text: string }>) => this.composer?.recall(event.detail.text)}
              @oa-announce=${(event: CustomEvent<{ text: string }>) => this.announce(event.detail.text)}></ood-agent-thread>
            ${enabled ? html`
              <ood-agent-composer .busy=${this.busy || elsewhere} .waiting=${this.approvals.length > 0} .notice=${this.config?.notice ?? ''} .config=${this.config}
                .history=${this.questions()} .questionNav=${this.questions().length >= 2 && this.threadScrolls}
                @oa-question=${(event: CustomEvent<{ step: -1 | 1 }>) => this.thread?.goToQuestion(event.detail.step)}
                @oa-announce=${(event: CustomEvent<{ text: string }>) => this.announce(event.detail.text)}
                @oa-send=${(event: CustomEvent<{ text: string; project?: string }>) => this.send(event.detail.text, event.detail.project)} @oa-stop=${this.stop}
                .projects=${this.projectChoices()} .project=${this.project} .retryProject=${this.waitingForProject()} .modelName=${this.modelName()}
                @oa-retry=${(event: CustomEvent<{ project?: string }>) => this.retry(event.detail.project)}></ood-agent-composer>` : html`
              <p class="off" role="status">${this.config?.notice ?? ''}</p>`}`;
    // The Dashboard page has its own main landmark; the widget's panel is a labelled dialog.
    return html`
      <div class="oa" data-mode=${widget ? 'widget' : 'page'} ?data-open=${widget && this.widgetOpen} ?data-list-open=${this.listOpen} ?data-list-shown=${this.listShown} ?data-pane=${this.pane !== null} @keydown=${this.onKeydown}>
        <span class="probe" hidden></span>
        ${widget ? html`
          <button type="button" class="launcher" aria-label=${name} title=${name} aria-expanded=${String(this.widgetOpen)} aria-controls="oa-panel"
                  @click=${() => this.toggleWidget()}>${icon(this.widgetOpen ? 'close' : 'chat')}${this.approvals.length && !this.widgetOpen ? html`<span class="launcher-dot" aria-hidden="true"></span>` : nothing}</button>` : nothing}
        <div class="panel" id="oa-panel" role=${widget ? 'dialog' : nothing} aria-labelledby=${widget ? 'oa-title' : nothing} ?hidden=${widget && !this.widgetOpen}>
          <ood-agent-conversations class="side" aria-labelledby="oa-list-title" role="navigation"
            .conversations=${this.conversations} .current=${this.currentId}
            @oa-open=${(event: CustomEvent<{ id: string }>) => this.openConversation(event.detail.id)}
            @oa-delete=${(event: CustomEvent<{ id: string }>) => this.askDelete(event.detail.id)}
            @oa-file=${(event: CustomEvent<{ id: string; filing: Filing; focus?: boolean }>) => this.file(event.detail.id, event.detail.filing, event.detail.focus !== false)}
            @oa-say=${(event: CustomEvent<{ text: string }>) => this.say(event.detail.text)}
            @oa-hide-list=${() => this.toggleList(false)}
            @oa-close-list=${() => this.showList(false)}></ood-agent-conversations>
          ${widget ? html`<div class="main">${body}</div>` : html`<main class="main">${body}</main>`}
          ${this.pane ? this.paneView(this.pane) : nothing}
        </div>
        <div class="vh live" aria-live="polite">${this.said}</div>
        <dialog class="confirm" aria-labelledby="oa-confirm-title" @close=${this.deleteAnswered}>
          <form method="dialog">
            <h3 id="oa-confirm-title">${t('confirm_delete_title')}</h3>
            <p>${t('confirm_delete_body', { title: this.deleting?.title ?? '' })}</p>
            <div class="confirm-actions">
              <button type="submit" class="btn" value="cancel" autofocus>${t('cancel')}</button>
              <button type="submit" class="btn danger" value="delete">${t('delete')}</button>
            </div>
          </form>
        </dialog>
        ${this.connectDialog()}
      </div>`;
  }
}

if (!customElements.get('ood-agent-chat')) customElements.define('ood-agent-chat', AgentChat);
