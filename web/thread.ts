// The messages of one conversation and its waiting approval cards. It is a
// function of its properties; what the reader does is reported upward:
//
//   oa-starter { text }    oa-decide { interrupt, approve }    oa-copy { item }
//   oa-pane { PaneItem }    oa-rate { item, rating }    oa-retry
import { LitElement, html, nothing } from 'lit';
import { repeat } from 'lit/directives/repeat.js';
import type { Config, Interrupt, Rating } from './api.js';
import { icon } from './icons.js';
import './markdown.js';
import { t, type StringKey } from './strings.js';
import { argText, chartLabels, readSummary, revealHidden, turnCharts, type Item, type PaneItem, type ToolView, type TurnChart } from './view.js';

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

function brief(args: string): string {
  try {
    const parsed = JSON.parse(args) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.entries(parsed as Record<string, unknown>).map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`).join(', ');
    }
  } catch {
    // Shown as it came.
  }
  return args;
}

function parsedArgs(args: string): Array<[string, unknown]> {
  try {
    const parsed = JSON.parse(args) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return Object.entries(parsed as Record<string, unknown>);
  } catch {
    // Falls through.
  }
  return args.trim() === '' ? [] : [['', args]];
}

/** An argument value with line breaks kept and hidden characters named. */
function revealedParts(text: string) {
  return revealHidden(text).map((part) =>
    typeof part === 'string' ? part : html`<span class="ctl" title=${part.code}>${part.code}</span>`);
}

function revealed(value: unknown) {
  return html`<pre class="arg-value">${revealedParts(argText(value))}</pre>`;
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
    scheme: { attribute: false },
    widget: { attribute: false },
  };

  /** The answers that end an exchange, which are the ones that can be rated, as in ACCESS. */
  private get rateable(): Set<string> {
    const ids = new Set<string>();
    let last: string | undefined;
    for (const item of this.items) {
      if (item.kind === 'user') {
        if (last) ids.add(last);
        last = undefined;
      } else if (item.text.trim() !== '') last = item.id;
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
  /** The colour scheme the page is in, for charts' series colours. */
  declare scheme: 'light' | 'dark';
  /** Shown as a widget on another page, whose own CSP may not allow drawing a chart's PNG. */
  declare widget: boolean;
  private pinned = true;
  /** Each turn's chart, by the id of the turn's last message, and the name each goes by. */
  private charts = new Map<string, TurnChart>();
  private labels = new Map<string, string>();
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
    this.scheme = 'light';
    this.widget = false;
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
      this.pinned = this.scrollHeight - this.scrollTop - this.clientHeight < 48;
    });
    this.addEventListener('oa-rendered', () => this.scrollToEnd());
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

  protected override updated(): void {
    if (this.focusedEntry) {
      const active = (this.getRootNode() as Document | ShadowRoot).activeElement;
      if (!(active instanceof HTMLElement) || !active.classList.contains('chart-entry')) this.opener(this.focusedEntry)?.focus();
      this.focusedEntry = null;
    }
    this.scrollToEnd();
    // Buttons built by the markdown renderer are outside the template, so
    // their open state is kept here.
    this.querySelectorAll<HTMLElement>('.md [data-action="open-pane"]').forEach((button) => {
      button.setAttribute('aria-expanded', String(this.paneKey !== null && button.dataset.paneKey === this.paneKey));
    });
  }

  scrollToEnd(force = false): void {
    if (force) this.pinned = true;
    if (this.pinned) this.scrollTop = this.scrollHeight;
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
  firstReject(): HTMLButtonElement | null {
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
    return html`
      <div class="column">
        ${empty ? this.welcome() : nothing}
        ${repeat(this.items, (item) => item.id, (item) => (item.kind === 'user' ? this.user(item) : this.assistant(item)))}
        ${this.stopped && !this.lastIsIncomplete() ? html`<p class="stopped">${icon('stop')}${t('stopped')}</p>` : nothing}
        ${this.approvals.map((interrupt) => this.approval(interrupt))}
        ${this.changeRunning ? html`<p class="running">${icon('clock')}<span>${t('change_running')}</span></p>` : nothing}
        ${this.busy && this.status ? html`<p class="status"><span class="pulse" aria-hidden="true"></span>${this.status}</p>` : nothing}
        ${this.notice ? html`<div class="error" role="status">${icon('info')}<span>${this.notice}</span></div>` : nothing}
        ${this.error ? html`<div class="error" role="alert">${icon('alert')}<span>${this.error}</span></div>` : nothing}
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
        ${settled ? this.actions(item) : nothing}
      </article>`;
  }

  private tool(tool: ToolView) {
    const args = parsedArgs(tool.args);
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
            <span class="tool-args">${brief(tool.args)}</span>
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
    const expires = interrupt.expiresAt ? new Date(interrupt.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    const label = `approval-${interrupt.id}`;
    return html`
      <section class="approval" role="group" aria-labelledby=${label} aria-describedby=${`${label}-about`} data-interrupt=${interrupt.id} data-call=${interrupt.toolCallId ?? ''}>
        <p class="approval-kicker">${icon('alert')}${t('approval_kicker')}</p>
        <h3 id=${label}>${title}</h3>
        <div id=${`${label}-about`}>
          ${meta.destructive !== false ? html`<p class="approval-warning" data-warning="destructive">${icon('alert')}<span>${t('approval_destructive')}</span></p>` : nothing}
          ${meta.mayHaveRun ? html`<p class="approval-warning" data-warning="may-have-run">${icon('alert')}<span>${t('approval_may_have_run')}</span></p>` : nothing}
          ${meta.declinedBefore ? html`<p class="approval-warning" data-warning="declined-before">${icon('alert')}<span>${t('approval_declined_before')}</span></p>` : nothing}
          ${meta.instructions || meta.after?.some((read) => read.instructions) ? html`<p class="approval-warning" data-warning="instructions">${icon('alert')}<span>${t('approval_instructions')}</span></p>` : nothing}
          ${meta.after?.length ? html`
            <div class="approval-context">
              <p>${t('approval_after')}</p>
              <ul>
                ${meta.after.map((read) => html`<li ?data-instructions=${read.instructions === true}>
                  <span class="read-title">${revealedParts(read.title)}</span> <code>${revealedParts(readSummary(read.arguments))}</code>
                  ${read.instructions ? html`<span class="read-flag">${t('approval_read_instructions')}</span>` : nothing}
                  ${read.instructions && read.quote ? html`<blockquote class="read-quote">${revealedParts(read.quote)}</blockquote>` : nothing}
                  ${read.checkFailed ? html`<span class="read-unchecked">${t('approval_read_unchecked')}</span>` : nothing}
                </li>`)}
                ${meta.afterMore ? html`<li class="read-more">${t('approval_after_more', { count: meta.afterMore })}</li>` : nothing}
              </ul>
            </div>` : nothing}
        </div>
        <dl class="fields">
          <dt>${t('approval_tool')}</dt><dd><code>${meta.tool ?? ''}</code></dd>
          ${Object.entries(meta.arguments ?? {}).map(([key, value]) => html`<dt>${key}</dt><dd>${revealed(value)}</dd>`)}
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
        ${last && this.canRetry && !this.busy && this.approvals.length === 0 ? html`
          <button type="button" class="btn ghost icon-btn" data-act="retry" aria-label=${t('try_again')} title=${t('try_again')}
                  @click=${() => this.emit('oa-retry')}>${icon('retry')}</button>` : nothing}
        ${this.ratedId === item.id ? html`<span class="rated-note" aria-hidden="true">${t('rated_thanks')}</span>` : nothing}
      </div>`;
  }
}

if (!customElements.get('ood-agent-thread')) customElements.define('ood-agent-thread', AgentThread);
