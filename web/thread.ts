// The messages of one conversation and its waiting approval cards. It is a
// function of its properties; what the reader does is reported upward:
//
//   oa-starter { text }    oa-decide { interrupt, approve }    oa-copy { item }
//   oa-pane { PaneItem }    oa-rate { item, rating }    oa-retry    oa-to-end
//   oa-ask-again { text }   oa-announce { text }    oa-connect { server, opener }
//
// It also places the view, as the ACCESS full-screen client does. A question
// just sent scrolls to the top of the view and stays there while its answer
// arrives below it. A new approval card is brought into view with its top
// showing, and later content never scrolls it past. A restored conversation
// opens at its end. Once the reader scrolls, the view is theirs: back at the
// end it follows new text again, anywhere else it stays.
import { LitElement, html, nothing } from 'lit';
import { repeat } from 'lit/directives/repeat.js';
import type { CardFacts, DiffLine, EarlierWrite, FileFacts, JobFacts, SubmitCheck, Config, Interrupt, Rating, ReadWarning } from './api.js';
import { icon } from './icons.js';
import './markdown.js';
import { t, type StringKey } from './strings.js';
import { argText, chartLabels, connectsOnFullPage, connectsShown, readSummary, revealHidden, shownArguments, shownValue, sizeText, turnCharts, type ConnectsShown, type Item, type PaneItem, type ToolView, type TurnChart } from './view.js';

// The chart element, with Plot and d3, is fetched the first time a chart is
// offered, so a page or Dashboard widget that never shows one doesn't load it.
// A failed fetch is tried again by the next render that needs it.
let chartModule: Promise<unknown> | undefined;
export function loadChart(): void {
  chartModule ??= import('./chart.js').catch((error: unknown) => {
    chartModule = undefined;
    console.error('ood-agent: the chart module did not load', error);
  });
}

/** Space left above a question or card placed at the top of the view. */
const TOP_OFFSET_PX = 16;
/** How close to the end still counts as being at it. */
const AT_END_PX = 8;
/** Keys that scroll the thread when focus isn't in a control. */
const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' ']);

/**
 * follow: keep the end in view. anchor: keep the newest question, or a new
 * card, where it was placed. free: the reader scrolled away, so stay.
 */
type Mode = 'follow' | 'anchor' | 'free';

/**
 * What is held in place. A question is always the newest one, found by
 * position: the stored copy replaces the one shown on sending after a run.
 * A card is found by its interrupt id.
 */
type Anchor = ({ kind: 'question'; before: number } | { kind: 'card'; id: string }) & {
  /** Found and being moved to. */
  placed: boolean;
  /** The view has reached it once, so later corrections are instant. */
  arrived: boolean;
};

/** Whether the shortcuts use Command, as on a Mac, rather than Control. */
export function isMac(): boolean {
  return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
}

function scrollBehavior(): ScrollBehavior {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
}

/** A field that keeps the scrolling keys for itself. Elsewhere, even on a button, they scroll the thread. */
function isTextEntry(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || !!target.closest('input, textarea, select'));
}

function brief(tool: string, args: string): string {
  const shown = shownArguments(tool, args);
  if (shown.raw) return args;
  return shown.entries.map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`).join(', ');
}

/** An argument value with line breaks kept and hidden characters named. */
function revealedParts(text: string) {
  return revealHidden(text).map((part) =>
    typeof part === 'string' ? part : html`<span class="ctl" title=${part.code}>${part.code}</span>`);
}

function revealed(value: unknown) {
  return html`<pre class="arg-value">${revealedParts(argText(value))}</pre>`;
}

/** A time as a card shows it: a day is added when it is not today, so a card raised again later says when its facts were found. */
function clock(iso: string): string {
  const when = new Date(iso);
  return when.toLocaleString(undefined, when.toDateString() === new Date().toDateString() ? { hour: 'numeric', minute: '2-digit' } : { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function elapsedText(seconds: number): string {
  const minutes = Math.max(1, Math.floor(seconds / 60));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0) return t('elapsed_dh', { d: days, h: hours });
  if (hours > 0) return t('elapsed_hm', { h: hours, m: minutes % 60 });
  return t('elapsed_m', { m: minutes });
}

function resourcesText(job: JobFacts): string | undefined {
  if (job.gpus) return job.gpus === 1 ? t('res_gpus_one') : t('res_gpus', { n: job.gpus });
  const cpus = job.cpus ? (job.cpus === 1 ? t('res_cpus_one') : t('res_cpus', { n: job.cpus })) : undefined;
  const nodes = job.nodes ? (job.nodes === 1 ? t('res_nodes_one') : t('res_nodes', { n: job.nodes })) : undefined;
  return cpus && nodes ? t('res_on', { cpus, nodes }) : cpus ?? nodes;
}

export class AgentThread extends LitElement {
  static override properties = {
    items: { attribute: false },
    approvals: { attribute: false },
    decisions: { attribute: false },
    config: { attribute: false },
    loading: { attribute: false },
    busy: { attribute: false },
    streamingId: { attribute: false },
    status: { attribute: false },
    error: { attribute: false },
    notice: { attribute: false },
    changeRunning: { attribute: false },
    stopped: { attribute: false },
    copiedId: { attribute: false },
    ratedId: { attribute: false },
    paneKey: { attribute: false },
    ratings: { attribute: false },
    canRetry: { attribute: false },
    modelNames: { attribute: false },
    scheme: { attribute: false },
    widget: { attribute: false },
    fullPage: { attribute: false },
    unconfirmed: { attribute: false },
    atEnd: { state: true },
    sending: { attribute: false },
  };

  /** The answers that end an exchange, which are the ones that can be rated, as in ACCESS. */
  private get rateable(): Set<string> {
    const ids = new Set<string>();
    let last: string | undefined;
    for (const item of this.items) {
      if (item.kind === 'user') {
        if (last) ids.add(last);
        last = undefined;
      } else if (item.text.trim() !== '' && !item.refusal) last = item.id;
    }
    if (last && this.streamingId !== last) ids.add(last);
    return ids;
  }

  declare items: Item[];
  declare approvals: Interrupt[];
  declare decisions: Map<string, boolean>;
  declare config: Config | null;
  declare loading: boolean;
  declare busy: boolean;
  declare streamingId: string | null;
  declare status: string;
  declare error: string;
  declare notice: string;
  declare changeRunning: boolean;
  declare stopped: boolean;
  declare copiedId: string | null;
  declare ratedId: string | null;
  /** What the side pane shows, if anything. */
  declare paneKey: string | null;
  declare ratings: Record<string, Rating>;
  /** The last answer can be tried again. */
  declare canRetry: boolean;
  /** Entry ids to the names shown to users, when the site has several models. */
  declare modelNames: Record<string, string>;
  /** The colour scheme the page is in, for charts' series colours. */
  declare scheme: 'light' | 'dark';
  /** Shown as a widget on another page, whose own CSP may not allow drawing a chart's PNG. */
  declare widget: boolean;
  /** In the widget, the full page's address for this conversation, where a server signed in to by pasting is connected. */
  declare fullPage: string;
  /** Servers a record says broke, still shown as connected until a recheck: their buttons show meanwhile. */
  declare unconfirmed: Set<string>;
  /** The view is at the end, so Scroll to bottom is not offered. */
  declare atEnd: boolean;
  /** This page's own run is under way, such as one sending the cards' answers. */
  declare sending: boolean;
  /** Whether the messages are taller than the view; told to the page as oa-scrolls. */
  private scrolls: boolean;
  private mode: Mode = 'follow';
  private anchor: Anchor | null = null;
  private anchorBehavior: ScrollBehavior = 'auto';
  /** Cards on screen at the last placement, so a new one is noticed. */
  private shownCards = new Set<string>();
  private spacerPx = 0;
  private showingEmpty = false;
  // Scroll events change the mode only when the reader caused them, which
  // these track: a wheel, touch, scrolling key, or a scrollbar drag.
  private userScrollUntil = 0;
  private draggingScrollbar = false;
  private resizes: ResizeObserver | undefined;
  private observed: Element | null = null;
  /** The next placement opens a conversation rather than following one. */
  private restoring = false;
  /** Focus being moved by this element, not the reader. */
  private focusing = false;
  /** Each turn's chart, by the id of the turn's last message, and the name each goes by. */
  private charts = new Map<string, TurnChart>();
  private labels = new Map<string, string>();
  /** Each question's servers to connect, by the item they show under. */
  private connects = new Map<string, ConnectsShown>();
  /** The pane key of the chart entry that had focus before this render. */
  private focusedEntry: string | null = null;

  constructor() {
    super();
    this.items = [];
    this.approvals = [];
    this.decisions = new Map();
    this.config = null;
    this.loading = false;
    this.busy = false;
    this.streamingId = null;
    this.status = '';
    this.error = '';
    this.notice = '';
    this.changeRunning = false;
    this.stopped = false;
    this.copiedId = null;
    this.ratedId = null;
    this.paneKey = null;
    this.ratings = {};
    this.canRetry = false;
    this.modelNames = {};
    this.scheme = 'light';
    this.widget = false;
    this.fullPage = '';
    this.unconfirmed = new Set();
    this.atEnd = true;
    this.sending = false;
    this.scrolls = false;
  }

  override createRenderRoot(): HTMLElement {
    return this;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.tabIndex = 0;
    this.setAttribute('role', 'region');
    this.setAttribute('aria-label', t('messages'));
    this.addEventListener('scroll', () => {
      const atEnd = this.measure();
      if (this.draggingScrollbar || Date.now() < this.userScrollUntil) this.mode = atEnd ? 'follow' : 'free';
    }, { passive: true });
    this.addEventListener('wheel', () => { this.userScrollUntil = Date.now() + 300; this.questionAt = null; }, { passive: true });
    // Long enough to cover the momentum scroll after the finger lifts.
    this.addEventListener('touchmove', () => { this.userScrollUntil = Date.now() + 1000; this.questionAt = null; }, { passive: true });
    this.addEventListener('keydown', (event) => {
      if (SCROLL_KEYS.has(event.key) && !isTextEntry(event.target)) {
        this.userScrollUntil = Date.now() + 600;
        this.questionAt = null;
      }
    });
    // Only the scrollbar itself, not a click on a message or a button.
    this.addEventListener('pointerdown', (event) => {
      if (event.target === this) {
        this.draggingScrollbar = true;
        this.questionAt = null;
      }
    });
    window.addEventListener('pointerup', this.onPointerUp);
    // The reader moving focus (Tab to a button below, a click) makes the
    // view theirs, so the browser can show what has focus. Focus this
    // element gives a card is not theirs.
    this.addEventListener('focusin', () => {
      if (this.focusing || this.mode !== 'anchor') return;
      this.anchor = null;
      this.mode = 'free';
    });
    this.addEventListener('scrollend', () => {
      if (this.anchor?.placed) this.anchor.arrived = true;
    });
    // The view (the widget opening, the pane narrowing it) and the messages
    // (a table or code block laid out late) both move where things are.
    this.resizes = new ResizeObserver(() => this.settle());
    this.resizes.observe(this);
    this.observed = null;
    this.addEventListener('oa-rendered', () => this.settle());
    this.addEventListener('click', (event) => {
      const button = (event.target as Element).closest<HTMLElement>('[data-action="copy-code"]');
      if (button) void this.copyCode(button);
      const open = (event.target as Element).closest<HTMLElement>('[data-action="open-pane"]');
      if (open) this.openBlock(open);
    });
  }

  // A turn's chart entry moves to the turn's newest message as the answer
  // arrives, which makes it anew; focus on it follows it there. Its key is
  // its turn's, so it is found again even when a newer chart replaced its own.
  protected override willUpdate(): void {
    const active = (this.getRootNode() as Document | ShadowRoot).activeElement;
    this.focusedEntry = active instanceof HTMLElement && active.classList.contains('chart-entry') && this.contains(active) ? active.dataset.paneKey ?? null : null;
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener('pointerup', this.onPointerUp);
    this.resizes?.disconnect();
    this.resizes = undefined;
  }

  private readonly onPointerUp = (): void => {
    if (!this.draggingScrollbar) return;
    this.draggingScrollbar = false;
    this.userScrollUntil = Date.now() + 300;
  };

  protected override updated(): void {
    if (this.focusedEntry) {
      const active = (this.getRootNode() as Document | ShadowRoot).activeElement;
      // The reader's focus kept, not moved: it leaves the scroll as it was.
      if (!(active instanceof HTMLElement) || !active.classList.contains('chart-entry')) {
        this.focusing = true;
        this.opener(this.focusedEntry)?.focus({ preventScroll: true });
        this.focusing = false;
      }
      this.focusedEntry = null;
    }
    const column = this.querySelector('.column');
    if (column && column !== this.observed) {
      this.resizes?.observe(column);
      this.observed = column;
    }
    this.settle();
    // Buttons built by the markdown renderer are outside the template, so
    // their open state is kept here.
    this.querySelectorAll<HTMLElement>('.md [data-action="open-pane"]').forEach((button) => {
      button.setAttribute('aria-expanded', String(this.paneKey !== null && button.dataset.paneKey === this.paneKey));
    });
  }

  /** Opens at the end, as for a restored conversation or the widget opening. A waiting card still shows its top. */
  scrollToEnd(): void {
    this.mode = 'follow';
    this.anchor = null;
    this.shownCards.clear();
    this.restoring = true;
    this.setSpacer(0);
    this.settle();
  }

  /** Brings the first card still waiting for a decision into view, top first, and focuses its Reject button. */
  focusFirstOpen(): void {
    const reject = this.firstReject();
    const id = reject?.closest<HTMLElement>('.approval')?.dataset.interrupt;
    if (!reject || !id) return;
    this.mode = 'anchor';
    this.anchor = { kind: 'card', id, placed: false, arrived: false };
    this.anchorBehavior = scrollBehavior();
    this.settle();
    // Focus would scroll the button into view, which on a tall card puts its top out of sight.
    this.focusing = true;
    reject.focus({ preventScroll: true });
    this.focusing = false;
  }

  /** Call as a question is sent, before it is shown. A retried question is already shown. */
  anchorQuestion(retry = false): void {
    this.mode = 'anchor';
    this.anchor = { kind: 'question', before: this.questions().length - (retry ? 1 : 0), placed: false, arrived: false };
    this.questionAt = null;
    this.anchorBehavior = scrollBehavior();
    this.userScrollUntil = 0;
  }

  /** A question that was sent and refused: the view goes to the end, where the reason is shown. */
  withdrawQuestion(): void {
    if (this.anchor?.kind !== 'question') return;
    this.mode = 'follow';
    this.anchor = null;
    this.setSpacer(0);
    this.settle();
  }

  private scrollToBottom(): void {
    this.questionAt = null;
    this.mode = 'follow';
    this.scrollTo({ top: this.scrollHeight, behavior: scrollBehavior() });
    // The button goes away at the end, so focus goes to the message box.
    this.emit('oa-to-end');
  }

  private measure(): boolean {
    const atEnd = this.scrollHeight - this.scrollTop - this.clientHeight <= AT_END_PX;
    if (atEnd !== this.atEnd) this.atEnd = atEnd;
    // Previous and Next question mean something only when the messages are taller than the view.
    const scrolls = this.scrollHeight - this.clientHeight > AT_END_PX;
    if (scrolls !== this.scrolls) {
      this.scrolls = scrolls;
      this.emit('oa-scrolls', { scrolls });
    }
    return atEnd;
  }

  /**
   * The question Previous or Next last went to, while the view stays where
   * they put it; the next step goes from it, so presses during a smooth
   * scroll, or at a question too near the end to reach the top, still each
   * move one. The reader scrolling, a new question or the way to the end
   * forget it.
   */
  private questionAt: number | null = null;

  /**
   * Brings the question before or after the current one to the top of the
   * view, as far as the view can scroll, and says which it is. The view is
   * then the reader's, as after any scroll of theirs. Returns whether there
   * was one to go to.
   */
  goToQuestion(step: -1 | 1): boolean {
    const questions = this.questions();
    const max = this.scrollHeight - this.clientHeight;
    // Where each would put the view, which cannot scroll past its end.
    const tops = questions.map((question) => Math.min(Math.max(0, this.topOf(question)), max));
    let index: number;
    if (this.questionAt !== null && this.questionAt < questions.length) index = this.questionAt + step;
    else {
      const here = this.scrollTop;
      index = step < 0 ? tops.findLastIndex((top) => top < here - 4) : tops.findIndex((top) => top > here + 4);
    }
    const question = questions[index];
    if (index < 0 || !question) {
      this.emit('oa-announce', { text: t(step < 0 ? 'question_first' : 'question_last') });
      return false;
    }
    this.questionAt = index;
    this.anchor = null;
    this.mode = 'free';
    this.userScrollUntil = 0;
    this.scrollTo({ top: tops[index]!, behavior: scrollBehavior() });
    const text = (question.querySelector('p')?.textContent ?? '').trim().replace(/\s+/g, ' ');
    const start = text.length > 80 ? `${text.slice(0, 80)}…` : text;
    this.emit('oa-announce', { text: t('question_at', { n: index + 1, total: questions.length, text: start }) });
    return true;
  }

  private questions(): HTMLElement[] {
    return Array.from(this.querySelectorAll<HTMLElement>('.msg-user'));
  }

  private setSpacer(height: number): void {
    this.spacerPx = Math.max(0, Math.ceil(height));
    const spacer = this.querySelector<HTMLElement>('.spacer');
    if (spacer) spacer.style.height = `${this.spacerPx}px`;
  }

  /** Where the view would be with this element at its top. */
  private topOf(el: Element): number {
    return this.scrollTop + el.getBoundingClientRect().top - this.getBoundingClientRect().top - TOP_OFFSET_PX;
  }

  private moveTo(top: number, anchor: Anchor): void {
    top = Math.max(0, top);
    if (Math.abs(top - this.scrollTop) > 1) {
      // Only the first move is animated. A correction once there (the stored
      // copy of a question replacing ours, the pane narrowing the view) is
      // instant, so nothing sits visibly off its place meanwhile.
      this.scrollTo({ top, behavior: anchor.arrived ? 'auto' : this.anchorBehavior });
    } else anchor.arrived = true;
    anchor.placed = true;
  }

  /** Puts the view where the current mode wants it. */
  private settle(): void {
    const cards = Array.from(this.querySelectorAll<HTMLElement>('.approval[data-interrupt]'));
    const added = cards.find((card) => !this.shownCards.has(card.dataset.interrupt ?? ''));
    this.shownCards = new Set(cards.map((card) => card.dataset.interrupt ?? ''));
    // A new card needs the reader, wherever they had scrolled.
    if (added) {
      this.mode = 'anchor';
      this.anchor = { kind: 'card', id: added.dataset.interrupt ?? '', placed: false, arrived: false };
      // A restored conversation opens in place; one arriving now glides.
      this.anchorBehavior = this.restoring ? 'auto' : scrollBehavior();
    }
    this.restoring = false;

    const all = this.questions();
    const current = this.anchor;
    const question = all.length && (current?.kind !== 'question' || current.placed || all.length > current.before) ? all.at(-1) : undefined;
    if (current?.kind === 'question' && current.placed && !question) {
      // The conversation went away (another one opened, or a new one).
      this.mode = 'follow';
      this.anchor = null;
      this.setSpacer(0);
    }

    // The spacer under the newest turn gives its question room to reach the
    // top when what follows is shorter than the view. Only an anchored
    // question can grow it; it shrinks as the answer fills in.
    if (question) {
      const target = this.topOf(question);
      const needed = Math.max(0, target - (this.scrollHeight - this.spacerPx - this.clientHeight));
      const holding = this.mode === 'anchor' && current?.kind === 'question';
      this.setSpacer(holding ? needed : Math.min(this.spacerPx, needed));
      if (holding && (current.placed || all.length > current.before)) this.moveTo(target, current);
    }

    if (this.mode === 'anchor' && current?.kind === 'card') {
      const card = cards.find((c) => c.dataset.interrupt === current.id);
      if (!card || !card.querySelector('[data-answer="reject"]')) {
        // Decided: the answer that follows starts where the reader is, so
        // the view stays rather than following the card down.
        this.mode = 'free';
        this.anchor = null;
      } else {
        // As near the end as the card's top allows: everything after it in
        // view if it fits, and never its top scrolled past.
        const end = this.scrollHeight - this.spacerPx - this.clientHeight;
        this.moveTo(Math.min(this.topOf(card), Math.max(end, this.scrollTop)), current);
      }
    }

    if (this.mode === 'follow') {
      if (all.length) {
        this.scrollTop = this.scrollHeight;
        this.showingEmpty = false;
      } else if (!this.showingEmpty) {
        // The empty thread opens at its top, where the welcome starts.
        this.scrollTop = 0;
        this.showingEmpty = true;
      }
    }
    this.measure();
  }

  private emit(name: string, detail: unknown = {}): void {
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true }));
  }

  private async copyCode(button: HTMLElement): Promise<void> {
    await navigator.clipboard.writeText(button.closest('.code-block')?.querySelector('pre')?.textContent ?? '');
    button.setAttribute('aria-label', t('copied'));
    button.title = t('copied');
    button.dataset.copied = '';
    this.emit('oa-say', { text: t('copied') });
    setTimeout(() => {
      button.setAttribute('aria-label', t('copy_code'));
      button.title = t('copy_code');
      delete button.dataset.copied;
    }, 2000);
  }

  // A code block or table from an answer. Its key is its place in the
  // message, which stays the same while the message is shown.
  private openBlock(button: HTMLElement): void {
    const block = button.closest<HTMLElement>('[data-block]');
    const message = button.closest<HTMLElement>('[data-mid]');
    if (!block || !message) return;
    const kind = block.dataset.block;
    const index = Array.from(message.querySelectorAll(`[data-block="${kind}"]`)).indexOf(block);
    const key = `${kind}:${message.dataset.mid}:${index}`;
    button.dataset.paneKey = key;
    if (kind === 'code') this.emit('oa-pane', { key, kind, title: t('code'), text: block.querySelector('pre')?.textContent ?? '' } satisfies PaneItem);
    else {
      const table = block.querySelector('table');
      if (table) this.emit('oa-pane', { key, kind: 'table', title: t('table'), table: table.cloneNode(true) as HTMLTableElement } satisfies PaneItem);
    }
  }

  /** The control that opened the item with this key, for focus to go back to. */
  opener(key: string): HTMLElement | null {
    return this.querySelector<HTMLElement>(`[data-pane-key="${CSS.escape(key)}"]`);
  }

  /** Whether the last message already says it was cut short, so the run's own notice is not repeated. */
  private lastIsIncomplete(): boolean {
    const last = this.items.at(-1);
    return last?.kind === 'assistant' && last.incomplete !== undefined;
  }

  /** The Reject button of the first card still waiting for a decision. */
  private firstReject(): HTMLButtonElement | null {
    const open = this.approvals.find((a) => !this.decisions.has(a.id));
    return open ? this.querySelector<HTMLButtonElement>(`.approval[data-interrupt="${open.id}"] [data-answer="reject"]`) : null;
  }

  override render() {
    const empty = !this.loading && this.items.length === 0 && !this.busy;
    // A turn's chart is drawn in the side pane; its last message holds an
    // entry that opens it there.
    this.charts = turnCharts(this.items);
    if (this.charts.size > 0) loadChart();
    this.labels = chartLabels(this.charts.values());
    this.connects = connectsShown(this.items, (server) => this.config?.connects?.some((entry) => entry.name === server) === true);
    return html`
      <div class="column">
        ${empty ? this.welcome() : nothing}
        ${repeat(this.items, (item) => item.id, (item) => html`${item.kind === 'user' ? this.user(item) : this.assistant(item)}${this.connectsUnder(item.id)}`)}
        ${this.stopped && !this.lastIsIncomplete() ? html`<p class="stopped">${icon('stop')}${t('stopped')}</p>` : nothing}
        ${this.approvals.map((interrupt) => this.approval(interrupt))}
        ${this.changeRunning ? html`<p class="running">${icon('clock')}<span>${t('change_running')}</span></p>` : nothing}
        ${this.busy && this.status ? html`<p class="status"><span class="pulse" aria-hidden="true"></span>${this.status}</p>` : nothing}
        ${this.notice ? html`<div class="error" role="status">${icon('info')}<span>${this.notice}</span></div>` : nothing}
        ${this.error ? html`<div class="error" role="alert">${icon('alert')}<span>${this.error}</span></div>` : nothing}
      </div>
      <div class="spacer" aria-hidden="true"></div>
      ${this.floating()}`;
  }

  /** The way to the end, when the view is away from it. Previous and Next question are under the message box. */
  private floating() {
    if (this.atEnd || this.items.length === 0) return nothing;
    return html`
      <div class="to-end">
        <div class="floating">
          <button type="button" class="btn icon-btn scroll-end" aria-label=${t('scroll_to_end')} title=${t('scroll_to_end')} @click=${() => this.scrollToBottom()}>${icon('end')}</button>
        </div>
      </div>`;
  }

  private welcome() {
    const config = this.config;
    return html`
      <div class="welcome">
        <h2>${config?.name || t('title')}</h2>
        ${config?.welcome ? html`<p>${config.welcome}</p>` : nothing}
        ${config && !config.toolsAvailable && config.enabled ? html`<p class="tools-off">${t('tools_unavailable')}</p>` : nothing}
        ${config?.starters.length ? html`
          <ul class="starters" aria-label=${t('starters')}>
            ${config.starters.map((text) => html`
              <li><button type="button" class="starter" @click=${() => this.emit('oa-starter', { text })}>${icon('prompt')}<span>${text}</span></button></li>`)}
          </ul>` : nothing}
      </div>`;
  }

  private user(item: Extract<Item, { kind: 'user' }>) {
    return html`
      <article class="msg msg-user" data-mid=${item.id}>
        <h2 class="vh">${t('you')}</h2>
        <p>${item.text}</p>
        <button type="button" class="btn ghost icon-btn ask-again" aria-label=${t('ask_again')} title=${t('ask_again')}
                @click=${() => this.emit('oa-ask-again', { text: item.text })}>${icon('edit')}</button>
      </article>`;
  }

  /** The entry for a turn's chart, in the message `answer` (its last), which it names for tests and readers of the DOM. */
  private chart(chart: TurnChart, answer: string) {
    const key = `chart:${chart.turn}`;
    const open = this.paneKey === key;
    const label = this.labels.get(chart.toolCallId) ?? chart.chart.measure.label;
    return html`
      <div class="msg-chart" data-chart-for=${answer}>
        <button type="button" class="btn open-pane chart-entry" data-pane-key=${key} data-call=${chart.toolCallId}
                aria-expanded=${String(open)} aria-controls=${open ? 'oa-pane' : nothing}
                @click=${() => this.emit('oa-pane', { key, kind: 'chart', title: label, turn: chart.turn } satisfies PaneItem)}>${icon('chart')}<span class="vh">${t('chart_show')} </span><span class="chart-entry-label">${label}</span></button>
      </div>`;
  }

  private assistant(item: Extract<Item, { kind: 'assistant' }>) {
    const streaming = item.id === this.streamingId;
    const settled = !streaming && item.text.trim() !== '';
    return html`
      <article class="msg msg-assistant" data-mid=${item.id} ?data-streaming=${streaming}>
        <h2 class="vh">${this.config?.name || t('title')}</h2>
        ${item.text !== '' ? html`<ood-agent-markdown class="md" .content=${{ text: item.text, streaming }}></ood-agent-markdown>` : nothing}
        ${item.tools.map((tool) => this.tool(tool))}
        ${this.charts.has(item.id) ? this.chart(this.charts.get(item.id) as TurnChart, item.id) : nothing}
        ${item.incomplete ? html`<p class="stopped">${icon('stop')}${t(item.incomplete === 'stopped' ? 'stopped' : item.incomplete === 'interrupted' ? 'interrupted' : item.incomplete === 'length' ? 'cut_length' : 'cut_off')}</p>` : nothing}
        ${item.moved ? html`<p class="moved">${t(item.moved.why === 'access' ? 'answered_by_access' : 'answered_by_unavailable', { entry: this.modelNames[item.moved.entry] ?? item.moved.entry, from: this.modelNames[item.moved.from] ?? item.moved.from })}</p>` : nothing}
        ${!streaming && item.readWarning ? this.readWarning(item.readWarning) : nothing}
        ${settled ? this.actions(item) : nothing}
      </article>`;
  }

  /**
   * A question's servers to connect, after its answer in reading order. The
   * latest question's are buttons, each becoming a line once its server is
   * connected; older ones are a plain line each.
   */
  private connectsUnder(id: string) {
    const shown = this.connects.get(id);
    if (!shown) return nothing;
    const entries = shown.needed.flatMap((need) => {
      const entry = this.config?.connects?.find((c) => c.name === need.server);
      return entry ? [{ need, entry }] : [];
    });
    if (!shown.live) {
      return html`
        <div class="inline-connect" data-question=${shown.question}>
          ${entries.map(({ entry }) => html`<p class="connect-past">${t('connect_was_needed', { name: entry.display })}</p>`)}
        </div>`;
    }
    return html`
      <div class="inline-connect" data-question=${shown.question}>
        ${entries.map(({ need, entry }) => {
          const name = entry.display;
          if (entry.connected && !this.unconfirmed.has(entry.name)) return html`<p class="connect-done" data-server=${entry.name} tabindex="-1">${icon('check')}<span>${entry.account ? t('connect_inline_done_as', { name, account: entry.account }) : t('connect_inline_done', { name })}</span></p>`;
          const why = `connect-why-${shown.question}-${entry.name}`;
          const suggested = need.reason === 'suggested';
          const control = this.widget && connectsOnFullPage(entry)
            ? html`<a class="btn connect-full" data-server=${entry.name} href=${this.fullPage} aria-describedby=${suggested ? why : nothing}>${t('connect_full_page', { name })}</a>`
            : html`<button type="button" class="btn connect-inline" data-server=${entry.name} aria-describedby=${suggested ? why : nothing}
                     @click=${(event: Event) => this.emit('oa-connect', { server: entry.name, opener: event.currentTarget })}>${t('connect_open', { name })}</button>`;
          return html`<p class="connect-row">${control}${suggested ? html`<span class="connect-why" id=${why}>${t('connect_suggested')}</span>` : nothing}</p>`;
        })}
      </div>`;
  }

  private tool(tool: ToolView) {
    const args = shownArguments(tool.name, tool.args).entries;
    const state = t(`status_${tool.status}` as StringKey);
    const mark = tool.status === 'running' || tool.status === 'claimed'
      ? html`<span class="spinner"></span>`
      : icon(['failed', 'declined', 'expired', 'stopped', 'superseded'].includes(tool.status) ? 'close' : tool.status === 'pending' || tool.status === 'unknown' ? 'alert' : 'check');
    return html`
      <div class="tool-wrap">
        <details class="tool" data-status=${tool.status} data-call=${tool.id}>
          <summary>
            <span class="tool-mark" aria-hidden="true">${mark}</span>
            <code class="tool-name">${tool.name}</code>
            <span class="tool-args">${brief(tool.name, tool.args)}</span>
            <span class="tool-state">${state}</span>
            <span class="tool-chevron">${icon('chevron')}</span>
          </summary>
          <div class="tool-body">
            <div class="tool-tools">
              <button type="button" class="btn ghost open-pane" data-pane-key=${`tool:${tool.id}`} aria-expanded=${String(this.paneKey === `tool:${tool.id}`)}
                      @click=${() => this.emit('oa-pane', { key: `tool:${tool.id}`, kind: 'tool', title: tool.name, id: tool.id } satisfies PaneItem)}>${icon('panel')}<span>${t('open_in_panel')}</span></button>
            </div>
            ${args.length ? html`
              <div class="tool-section">
                <p class="tool-label">${t('tool_args')}</p>
                <dl class="fields">${args.map(([key, value]) => html`<dt>${key}</dt><dd><code>${argText(value)}</code></dd>`)}</dl>
              </div>` : nothing}
            ${tool.result !== undefined ? html`
              <div class="tool-section">
                <p class="tool-label">${t('tool_result')}</p>
                <pre class="tool-raw">${tool.result}</pre>
              </div>` : nothing}
          </div>
        </details>
      </div>`;
  }

  private approval(interrupt: Interrupt) {
    const meta = interrupt.metadata ?? {};
    const title = meta.title ?? meta.tool ?? interrupt.reason;
    const decided = this.decisions.get(interrupt.id);
    const others = this.approvals.some((a) => a.id !== interrupt.id && !this.decisions.has(a.id));
    const decide = (approve: boolean | null) => this.emit('oa-decide', { interrupt, approve });
    const expires = interrupt.expiresAt ? new Date(interrupt.expiresAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
    const label = `approval-${interrupt.id}`;
    // Answered and sent from this page: while the answer goes on, the card is
    // one line, and the tool's own step above it shows how the change is
    // going. Not while another window is answering, when nothing was sent from
    // here; should the send be refused, the run ends and the whole card comes back.
    if (decided !== undefined && this.sending) {
      return html`
      <p class="approval-sent" data-interrupt=${interrupt.id} data-call=${interrupt.toolCallId ?? ''} data-answer=${decided ? 'approve' : 'reject'}>
        ${icon(decided ? 'check' : 'close')}<span>${t(decided ? 'approval_sent_confirm' : 'approval_sent_decline', { title: '' })}<bdi>${title}</bdi></span>
      </p>`;
    }
    return html`
      <section class="approval" role="group" aria-labelledby=${label} aria-describedby=${`${label}-about`} data-interrupt=${interrupt.id} data-call=${interrupt.toolCallId ?? ''}>
        <p class="approval-kicker">${icon('alert')}${t('approval_kicker')}</p>
        <h3 id=${label}><bdi>${title}</bdi></h3>
        ${meta.tool?.includes('__') ? html`<p class="approval-tool"><code>${meta.tool}</code></p>` : nothing}
        <div id=${`${label}-about`}>
          ${meta.destructive !== false ? html`<p class="approval-warning" data-warning="destructive">${icon('alert')}<span>${t('approval_destructive')}</span></p>` : nothing}
          ${meta.mayHaveRun ? html`<p class="approval-warning" data-warning="may-have-run">${icon('alert')}<span>${t('approval_may_have_run')}</span></p>` : nothing}
          ${meta.declinedBefore ? html`<p class="approval-warning" data-warning="declined-before">${icon('alert')}<span>${t('approval_declined_before')}</span></p>` : nothing}
          ${meta.instructions || meta.after?.some((read) => read.instructions)
            ? html`<p class="approval-warning" data-warning="instructions">${icon('alert')}<span>${t('approval_instructions')}</span></p>`
            : meta.unchecked || meta.after?.some((read) => read.checkFailed)
              ? html`<p class="approval-warning" data-warning="unchecked">${icon('alert')}<span>${t('approval_unchecked')}</span></p>`
              : nothing}
          ${meta.check ? this.slurmCheck(meta.check) : nothing}
          ${meta.earlierWrites?.length ? this.earlierWrites(meta.earlierWrites) : nothing}
          ${meta.facts ? this.cardFacts(meta.facts) : nothing}
          ${meta.after?.length ? html`
            <div class="approval-context">
              <p>${t('approval_after')}</p>
              <ul>
                ${meta.after.map((read) => html`<li ?data-instructions=${read.instructions === true}>
                  <span class="read-title">${revealedParts(read.title)}</span> <code>${revealedParts(readSummary(read.arguments))}</code>
                  ${read.instructions ? html`<span class="read-flag">${t('approval_read_instructions')}</span>` : nothing}
                  ${read.instructions && read.quote ? html`<blockquote class="read-quote">${revealedParts(read.quote)}</blockquote>` : nothing}
                  ${read.checkFailed ? html`<span class="read-unchecked">${t('approval_read_unchecked')}</span>` : nothing}
                  ${read.changeResult ? html`<span class="read-when">${t('approval_read_result')}</span>` : nothing}
                  ${read.earlier ? html`<span class="read-when">${t('approval_read_earlier')}</span>` : nothing}
                </li>`)}
                ${meta.afterMore ? html`<li class="read-more">${t('approval_after_more', { count: meta.afterMore })}</li>` : nothing}
              </ul>
            </div>` : nothing}
        </div>
        <dl class="fields">
          <dt>${t('approval_tool')}</dt><dd><code>${meta.tool ?? ''}</code></dd>
          ${Object.entries(meta.arguments ?? {}).map(([key, value]) => html`<dt>${revealedParts(key)}</dt><dd>${revealed(shownValue(meta.tool, key, value, meta.arguments ?? {}))}</dd>`)}
        </dl>
        <p class="approval-hint">${t('approval_nothing_yet')}${expires ? html` ${t('approval_expires', { time: expires })}.` : nothing}</p>
        ${decided === undefined ? html`
          <div class="approval-actions">
            <button type="button" class="btn" data-answer="reject" @click=${() => decide(false)}>${t('reject')}</button>
            <button type="button" class="btn primary" data-answer="approve" @click=${() => decide(true)}>${t('approve')}</button>
          </div>` : html`
          <p class="approval-decided">${decided ? t('approval_will_approve') : t('approval_will_reject')}${others ? html` ${t('approval_others')}` : nothing}</p>
          <div class="approval-actions">
            <button type="button" class="btn" data-answer="change" @click=${() => decide(null)}>${t('approval_change')}</button>
          </div>`}
      </section>`;
  }

  /** Earlier changes to the same file in this conversation. */
  private earlierWrites(writes: EarlierWrite[]) {
    const newest = writes[0] as EarlierWrite;
    const base = t(newest.mayHaveRun ? 'written_earlier_maybe' : 'written_earlier', { time: clock(newest.at) });
    const more = writes.length - 1;
    const text = more > 0 ? `${base.replace(/\.$/, '')}, ${t(more === 1 ? 'written_earlier_more_one' : 'written_earlier_more', { count: more })}.` : base;
    return html`<p class="approval-warning" data-warning="written-earlier">${icon('alert')}<span>${text}</span></p>`;
  }

  /** What was found out without the model when the card was made, with the time. */
  private cardFacts(facts: CardFacts) {
    const asOf = t('facts_as_of', { time: clock(facts.gatheredAt) });
    return html`${facts.file ? this.fileFacts(facts.file, asOf) : nothing}${facts.job ? this.jobFacts(facts.job, facts.gatheredAt) : nothing}`;
  }

  private fileFacts(file: FileFacts, asOf: string) {
    const before = file.before === undefined ? undefined : sizeText(file.before.size);
    const after = sizeText(file.after.size);
    // A later change to a file has no size to compare with, so it says only its own.
    const opening = file.laterChange ? t(file.kind === 'append' ? 'file_later_append' : 'file_later_overwrite', { size: after }) : file.kind === 'create' ? t('file_create', { size: after }) : t(file.kind === 'append' ? 'file_append' : 'file_overwrite', { before: before ?? after, after });
    const parts = [opening];
    if (file.binary) {
      const was = file.before?.sha256?.slice(0, 12);
      const now = file.after.sha256?.slice(0, 12);
      if (was && now) parts.push(t('file_binary', { before12: was, after12: now }));
      else if (now) parts.push(t('file_binary_new', { digest: now }));
    }
    if (file.secret) {
      parts.push(t('file_secret'));
      const was = file.before?.sha256?.slice(0, 12);
      const now = file.after.sha256?.slice(0, 12);
      if (was && now) parts.push(t('file_digest', { before12: was, after12: now }));
      else if (now) parts.push(t('file_digest_new', { digest: now }));
    }
    if (file.tooLarge) parts.push(t('file_too_large'));
    if (file.mismatch) parts.push(t('file_mismatch'));
    if (file.laterChange) parts.push(t('file_later_change'));
    const shrinks = file.kind === 'overwrite' && file.before !== undefined && file.after.size < file.before.size / 2;
    return html`
      <p class="approval-check" data-fact="file">${icon('info')}<span>${parts.join(' ')} ${asOf}</span></p>
      ${shrinks ? html`<p class="approval-warning" data-warning="shrinks">${icon('alert')}<span>${t('file_shrinks')}</span></p>` : nothing}
      ${file.diff ? this.diff(file.diff) : nothing}`;
  }

  /** The changed lines. The + and - stay as text and the gaps are put in words, so no line depends on colour. */
  private diff(diff: NonNullable<FileFacts['diff']>) {
    const summary = t('diff_summary', { added: diff.added, removed: diff.removed });
    if (diff.endingsOnly || diff.tooDifferent) {
      return html`<details class="approval-diff" open><summary>${summary}</summary><p>${t(diff.endingsOnly ? 'diff_endings_only' : 'diff_too_different')}</p></details>`;
    }
    const lines = diff.lines;
    // "No newline at end of file" follows the last line of each side, when that line is shown.
    const lastOf = (kinds: string[]) => lines.map((line, i) => (kinds.includes(line.kind) ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    const noNewline = new Set<number>();
    // A trailing gap means lines after the last one shown were left out, so what is shown is not the end of the file.
    const atEnd = diff.more === 0 && lines.at(-1)?.kind !== '@';
    if (atEnd && diff.noFinalNewline?.before) noNewline.add(lastOf(['-', ' ']));
    if (atEnd && diff.noFinalNewline?.after) noNewline.add(lastOf(['+', ' ']));
    noNewline.delete(-1);
    const line = (entry: DiffLine, index: number) => {
      const note = noNewline.has(index) ? html`<span class="gap">${t('diff_no_newline')}</span>\n` : nothing;
      if (entry.kind === '@') return html`<span class="gap">${entry.text === '1' ? t('diff_gap_one') : t('diff_gap', { count: entry.text })}</span>\n`;
      const cls = entry.kind === '+' ? 'add' : entry.kind === '-' ? 'del' : 'same';
      // Screen readers do not voice a + or -, so the kind is also said in words.
      const said = entry.kind === '+' ? html`<span class="vh">${t('diff_added')}</span>` : entry.kind === '-' ? html`<span class="vh">${t('diff_removed')}</span>` : nothing;
      return html`<span class=${cls}>${said}${entry.kind}${revealedParts(entry.text)}</span>\n${note}`;
    };
    return html`
      <details class="approval-diff" open>
        <summary>${summary}</summary>
        <pre tabindex="0" role="group" aria-label=${t('diff_label')}>${lines.map(line)}${diff.more > 0 ? html`<span class="gap">${t(diff.more === 1 ? 'diff_more_one' : 'diff_more', { more: diff.more })}</span>` : nothing}</pre>
      </details>`;
  }

  /** What the scheduler said of a job, which the cancel would end. */
  private jobFacts(job: JobFacts, gatheredAt: string) {
    const time = clock(gatheredAt);
    const name = revealedParts(job.name ?? t('job_name_fallback', { jobId: job.jobId }));
    const array = job.array ? html` ${t('job_array')}` : nothing;
    if (job.state === 'running' || job.state === 'suspended') {
      const resources = resourcesText(job);
      const head = job.elapsedSeconds === undefined ? 'job_running' : 'job_running_for';
      const text = t(head, { name: '\u0000', elapsed: job.elapsedSeconds === undefined ? '' : elapsedText(job.elapsedSeconds) }) + (resources ? t('job_on', { resources }) : '') + t('job_running_tail', { time });
      return html`<p class="approval-warning" data-warning="running">${icon('alert')}<span>${this.withName(text, name)}${array}</span></p>`;
    }
    const pending = job.nativeState === 'PENDING' && job.state !== 'queued_held';
    // ood_core's word for a job held back is queued_held; the page says held.
    const word = job.state === 'queued_held' ? 'held' : job.state;
    const text = pending ? t('job_pending', { name: '\u0000', time }) : t('job_state', { name: '\u0000', state: word, time });
    // The state is the scheduler's own word, so it is shown revealed like the name.
    return html`<p class="approval-check" data-fact=${pending ? 'pending' : 'job-state'}>${icon('info')}<span>${this.withName(text, name, pending ? undefined : word)}${array}</span></p>`;
  }

  /** A sentence with the job's name, and its state when given, put in by revealedParts. */
  private withName(text: string, name: ReturnType<typeof revealedParts>, state?: string) {
    const [first = '', ...rest] = text.split('\u0000');
    const tail = rest.join('\u0000');
    if (state === undefined) return html`${first}${name}${tail}`;
    const at = tail.indexOf(state);
    return at < 0 ? html`${first}${name}${tail}` : html`${first}${name}${tail.slice(0, at)}${revealedParts(state)}${tail.slice(at + state.length)}`;
  }

  /** What Slurm said of a job when its card was proposed, after the card's own warnings. */
  private slurmCheck(check: SubmitCheck) {
    const at = clock;
    const asOf = t('check_as_of', { time: at(check.checkedAt) });
    if (check.status === 'accept') {
      // "Right away" is judged against when Slurm was asked, not when the card is looked at.
      const soon = check.startTime !== undefined && Date.parse(check.startTime) - Date.parse(check.checkedAt) <= 60_000;
      const details = [
        check.startTime === undefined ? undefined : soon ? t('check_start_now') : t('check_start', { time: at(check.startTime) }),
        check.partition === undefined ? undefined : t('check_partition', { partition: check.partition }),
      ].filter((part) => part !== undefined);
      return html`<p class="approval-check" data-check="accept">${icon('check')}<span>${t('check_accept')}${details.length ? html` (${revealedParts(details.join(', '))})` : nothing}. ${asOf}</span></p>`;
    }
    if (check.status === 'refuse') {
      const stop = /[.!?]$/.test(check.reason) ? '' : '.';
      return html`<p class="approval-warning" data-warning="slurm-refuse">${icon('alert')}<span>${revealedParts(t('check_refuse', { reason: check.reason }))}${stop} ${asOf}</span></p>`;
    }
    if (check.status === 'submitted') {
      return html`<p class="approval-warning" data-warning="slurm-submitted">${icon('alert')}<span>${revealedParts(t('check_submitted', { message: check.message }))}</span></p>`;
    }
    if (check.cutOff) return html`<p class="approval-warning" data-warning="slurm-cut-off">${icon('alert')}<span>${t('check_cut_off')}</span></p>`;
    return html`<p class="approval-check" data-check="unknown">${icon('info')}<span>${t('check_unknown')}</span></p>`;
  }

  /**
   * Under an answer whose turn read instructions addressed to the assistant,
   * or read something that could not be checked, naming the reads as a card does.
   */
  private readWarning(warning: ReadWarning) {
    const instructions = warning.reads.some((read) => read.instructions);
    const kind = instructions ? 'instructions' : warning.reads.length > 0 ? 'unchecked' : 'skipped';
    const text = { instructions: 'answer_instructions', unchecked: 'answer_unchecked', skipped: 'answer_skipped' } as const;
    return html`
      <div class="answer-warning" role="note">
        <p class="approval-warning" data-warning=${kind}>${icon('alert')}<span>${t(text[kind])}</span></p>
        ${warning.reads.length === 0 ? nothing : html`<ul>
          ${warning.reads.map((read) => html`<li ?data-instructions=${read.instructions === true}>
            <span class="read-title">${revealedParts(read.title)}</span> <code>${revealedParts(readSummary(read.arguments))}</code>
            ${read.instructions ? html`<span class="read-flag">${t('approval_read_instructions')}</span>` : nothing}
            ${read.unchecked ? html`<span class="read-unchecked">${t('approval_read_unchecked')}</span>` : nothing}
            ${read.quote ? html`<blockquote class="read-quote">${revealedParts(read.quote)}</blockquote>` : nothing}
            ${read.changeResult ? html`<span class="read-when">${t('approval_read_result')}</span>` : nothing}
          </li>`)}
          ${warning.more ? html`<li class="read-more">${t('approval_after_more', { count: warning.more })}</li>` : nothing}
          ${warning.skipped ? html`<li class="read-more">${t('answer_skipped_more', { count: warning.skipped })}</li>` : nothing}
        </ul>`}
      </div>`;
  }

  private actions(item: Extract<Item, { kind: 'assistant' }>) {
    const copied = this.copiedId === item.id;
    const rating = this.ratings[item.id];
    const last = this.items.at(-1)?.id === item.id;
    // A rating is replaced by the other one, never cleared, as in ACCESS.
    const rate = (value: Rating, label: string, name: 'thumbUp' | 'thumbDown') => html`
      <button type="button" class="btn ghost icon-btn" data-act=${`rate-${value}`} aria-label=${label} title=${t('rate_hint', { label })} aria-pressed=${String(rating === value)}
              @click=${() => { if (rating !== value) this.emit('oa-rate', { item, rating: value }); }}>${icon(name)}</button>`;
    return html`
      <div class="actions" role="group" aria-label=${t('message_actions')}>
        <button type="button" class="btn ghost icon-btn" data-act="copy" aria-label=${copied ? t('copied') : t('copy_message')} title=${copied ? t('copied') : t('copy_message')}
                @click=${() => this.emit('oa-copy', { item })}>${icon(copied ? 'check' : 'copy')}</button>
        ${this.rateable.has(item.id) ? html`${rate('helpful', t('rate_helpful'), 'thumbUp')}${rate('not_helpful', t('rate_not_helpful'), 'thumbDown')}` : nothing}
        ${last && this.canRetry && (item.refusal === undefined || item.refusal === 'unavailable' || item.refusal === 'groups') && !this.busy && this.approvals.length === 0 ? html`
          <button type="button" class="btn ghost icon-btn" data-act="retry" aria-label=${t('try_again')} title=${t('try_again')}
                  @click=${() => this.emit('oa-retry')}>${icon('retry')}</button>` : nothing}
        ${this.ratedId === item.id ? html`<span class="rated-note" aria-hidden="true">${t('rated_thanks')}</span>` : nothing}
      </div>`;
  }
}

if (!customElements.get('ood-agent-thread')) customElements.define('ood-agent-thread', AgentThread);
