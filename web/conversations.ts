// The conversation list: a search box, Today and Earlier groups, and a
// delete button per row. It owns only view state; changes are requested
// from the parent through events:
//
//   oa-open { id }    oa-delete { id }    oa-hide-list    oa-ask-every-time { value }
import { LitElement, html, nothing } from 'lit';
import { repeat } from 'lit/directives/repeat.js';
import type { Summary } from './api.js';
import { icon } from './icons.js';
import { t } from './strings.js';

export class AgentConversations extends LitElement {
  static override properties = {
    conversations: { attribute: false },
    current: { attribute: false },
    askEveryTime: { attribute: false },
    query: { state: true },
  };

  declare conversations: Summary[];
  declare current: string | null;
  /** The user's choice, or null when the site never lets a change run without asking. */
  declare askEveryTime: boolean | null;
  declare query: string;

  constructor() {
    super();
    this.conversations = [];
    this.current = null;
    this.askEveryTime = null;
    this.query = '';
  }

  // Rendered into the parent's shadow root, which carries the stylesheet.
  override createRenderRoot(): HTMLElement {
    return this;
  }

  private emit(name: string, detail: unknown = {}): void {
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true }));
  }

  focusFirst(): void {
    ((this.querySelector('.row-open') ?? this.querySelector('.search')) as HTMLElement | null)?.focus();
  }

  focusRow(id: string | null): void {
    const target = id ? this.querySelector<HTMLElement>(`[data-id="${id}"] .row-open`) : null;
    (target ?? this.querySelector<HTMLElement>('.search'))?.focus();
  }

  private shown(): Summary[] {
    const query = this.query.trim().toLowerCase();
    return this.conversations.filter((c) => query === '' || c.title.toLowerCase().includes(query));
  }

  private groups(): Array<[string, Summary[]]> {
    const today = new Date().toDateString();
    const shown = this.shown();
    const isToday = (c: Summary): boolean => new Date(c.updatedAt).toDateString() === today;
    const groups: Array<[string, Summary[]]> = [
      [t('group_today'), shown.filter(isToday)],
      [t('group_earlier'), shown.filter((c) => !isToday(c))],
    ];
    return groups.filter(([, items]) => items.length > 0);
  }

  override render() {
    const groups = this.groups();
    const query = this.query.trim();
    return html`
      <h2 class="vh" id="oa-list-title">${t('conversations')}</h2>
      <div class="side-head">
        <button type="button" class="btn ghost icon-btn side-back" aria-label=${t('hide_list')} title=${t('hide_list')} @click=${() => this.emit('oa-hide-list')}>${icon('back')}</button>
        <label class="search-box">
          ${icon('search')}
          <input class="search" type="search" aria-label=${t('search')} placeholder=${t('search_placeholder')} autocomplete="off"
                 .value=${this.query} @input=${(event: Event) => { this.query = (event.target as HTMLInputElement).value; }}>
        </label>
      </div>
      <div class="side-list">
        ${groups.map(([label, items]) => html`
          <section class="group">
            <h3>${label}</h3>
            <ul>${repeat(items, (c) => c.id, (c) => this.row(c))}</ul>
          </section>`)}
        ${groups.length === 0 ? html`<p class="side-empty">${query === '' ? t('no_conversations') : t('no_matches', { query })}</p>` : nothing}
      </div>
      ${this.askEveryTime === null ? nothing : html`
        <div class="side-foot">
          <label class="ask-every-time">
            <input type="checkbox" .checked=${this.askEveryTime} aria-describedby="oa-ask-hint"
                   @change=${(event: Event) => this.emit('oa-ask-every-time', { value: (event.target as HTMLInputElement).checked })}>
            <span>${t('ask_every_time')}</span>
          </label>
          <p class="ask-hint" id="oa-ask-hint">${t('ask_every_time_hint')}</p>
        </div>`}`;
  }

  private row(c: Summary) {
    const current = c.id === this.current;
    const updated = new Date(c.updatedAt);
    const when = updated.toDateString() === new Date().toDateString()
      ? updated.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : updated.toLocaleDateString([], { day: 'numeric', month: 'short' });
    return html`
      <li class="row" data-id=${c.id} ?data-current=${current}>
        <button type="button" class="row-open" aria-current=${current ? 'true' : nothing} @click=${() => this.emit('oa-open', { id: c.id })}>
          <span class="row-title">${c.title}</span>
          <time class="row-time" datetime=${c.updatedAt}>${when}</time>
        </button>
        <button type="button" class="btn ghost icon-btn row-delete" aria-label=${t('delete_named', { title: c.title })} title=${t('delete')}
                @click=${() => this.emit('oa-delete', { id: c.id })}>${icon('trash')}</button>
      </li>`;
  }
}

if (!customElements.get('ood-agent-conversations')) customElements.define('ood-agent-conversations', AgentConversations);
