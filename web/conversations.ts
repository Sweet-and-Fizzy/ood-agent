// The conversation list: a search box; Pinned, Today and Earlier groups, or
// the archived conversations; and a menu of actions on each row. It owns only
// view state; changes are requested from the parent through events:
//
//   oa-open { id }    oa-delete { id }    oa-file { id, filing }    oa-hide-list    oa-close-list
//   oa-say { text }
import { LitElement, html, nothing } from 'lit';
import { repeat } from 'lit/directives/repeat.js';
import { api, type Filing, type Summary } from './api.js';
import { icon } from './icons.js';
import { t } from './strings.js';

export class AgentConversations extends LitElement {
  static override properties = {
    conversations: { attribute: false },
    current: { attribute: false },
    query: { state: true },
    menuFor: { state: true },
    renaming: { state: true },
    archivedView: { state: true },
  };

  declare conversations: Summary[];
  declare current: string | null;
  declare query: string;
  /** The row whose action menu is open. */
  declare menuFor: string | null;
  /** The row being renamed in place. */
  declare renaming: string | null;
  declare archivedView: boolean;

  constructor() {
    super();
    this.conversations = [];
    this.current = null;
    this.query = '';
    this.menuFor = null;
    this.renaming = null;
    this.archivedView = false;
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

  /** After a filing change: the row's menu button if the row is still shown, else the search box. */
  focusAfterFiling(id: string): void {
    (this.querySelector<HTMLElement>(`[data-id="${id}"] .row-more`) ?? this.querySelector<HTMLElement>('.search'))?.focus();
  }

  private shown(): Summary[] {
    const query = this.query.trim().toLowerCase();
    return this.conversations.filter((c) => c.archived === this.archivedView && (query === '' || c.title.toLowerCase().includes(query)));
  }

  private groups(): Array<[string, Summary[]]> {
    const shown = this.shown();
    if (this.archivedView) return shown.length ? [[t('group_archived'), shown]] : [];
    const today = new Date().toDateString();
    const isToday = (c: Summary): boolean => new Date(c.updatedAt).toDateString() === today;
    const unpinned = shown.filter((c) => !c.pinned);
    const groups: Array<[string, Summary[]]> = [
      [t('group_pinned'), shown.filter((c) => c.pinned)],
      [t('group_today'), unpinned.filter(isToday)],
      [t('group_earlier'), unpinned.filter((c) => !isToday(c))],
    ];
    return groups.filter(([, items]) => items.length > 0);
  }

  private async toggleArchived(): Promise<void> {
    this.archivedView = !this.archivedView;
    this.menuFor = null;
    await this.updateComplete;
    this.querySelector<HTMLElement>('.archived-toggle')?.focus();
    this.emit('oa-say', { text: this.archivedView ? t('showing_archived') : t('showing_conversations') });
  }

  override render() {
    const groups = this.groups();
    const query = this.query.trim();
    const archived = this.conversations.filter((c) => c.archived).length;
    const empty = query !== '' ? t('no_matches', { query }) : this.archivedView ? t('no_archived') : t('no_conversations');
    return html`
      <h2 class="vh" id="oa-list-title">${t('conversations')}</h2>
      <div class="side-head">
        <button type="button" class="btn ghost icon-btn side-back" aria-label=${t('hide_list')} title=${t('hide_list')} @click=${() => this.emit('oa-hide-list')}>${icon('back')}</button>
        <button type="button" class="btn ghost icon-btn side-close" aria-label=${t('hide_list_wide')} title=${t('hide_list_wide')} @click=${() => this.emit('oa-close-list')}>${icon('close')}</button>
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
        ${groups.length === 0 ? html`<p class="side-empty">${empty}</p>` : nothing}
        ${archived > 0 || this.archivedView ? html`
          <button type="button" class="btn ghost archived-toggle" @click=${this.toggleArchived}>
            ${icon(this.archivedView ? 'back' : 'archive')}<span>${this.archivedView ? t('hide_archived') : t('show_archived', { count: archived })}</span>
          </button>` : nothing}
      </div>`;
  }

  private row(c: Summary) {
    const current = c.id === this.current;
    const updated = new Date(c.updatedAt);
    const when = updated.toDateString() === new Date().toDateString()
      ? updated.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : updated.toLocaleDateString([], { day: 'numeric', month: 'short' });
    const open = this.menuFor === c.id;
    return html`
      <li class="row" data-id=${c.id} ?data-current=${current} ?data-menu=${open}>
        ${this.renaming === c.id ? html`
          <input class="row-rename" type="text" maxlength="120" aria-label=${t('rename_label', { title: c.title })} .value=${c.title}
                 @keydown=${(event: KeyboardEvent) => this.renameKey(event, c)} @blur=${(event: FocusEvent) => this.commitRename(event.target as HTMLInputElement, c)}>` : html`
          <button type="button" class="row-open" aria-current=${current ? 'true' : nothing} @click=${() => this.emit('oa-open', { id: c.id })}>
            <span class="row-title">${c.title}</span>
            <time class="row-time" datetime=${c.updatedAt}>${when}</time>
          </button>`}
        <button type="button" class="btn ghost icon-btn row-more" aria-label=${t('actions_for', { title: c.title })} title=${t('actions_for', { title: c.title })}
                aria-haspopup="menu" aria-expanded=${String(open)} aria-controls=${open ? `oa-menu-${c.id}` : nothing}
                @click=${() => this.toggleMenu(c.id)}>${icon('more')}</button>
        ${open ? this.menu(c) : nothing}
      </li>`;
  }

  // -- the row menu ---------------------------------------------------------

  private async toggleMenu(id: string): Promise<void> {
    this.menuFor = this.menuFor === id ? null : id;
    await this.updateComplete;
    if (this.menuFor) this.items()[0]?.focus();
  }

  private items(): HTMLElement[] {
    return Array.from(this.querySelectorAll<HTMLElement>('.row-menu [role="menuitem"]'));
  }

  private async closeMenu(focusButton: boolean): Promise<void> {
    const id = this.menuFor;
    this.menuFor = null;
    await this.updateComplete;
    if (focusButton && id) this.querySelector<HTMLElement>(`[data-id="${id}"] .row-more`)?.focus();
  }

  private menuKey(event: KeyboardEvent): void {
    const items = this.items();
    const at = items.indexOf(event.target as HTMLElement);
    const move = (to: number): void => {
      event.preventDefault();
      items[(to + items.length) % items.length]?.focus();
    };
    if (event.key === 'ArrowDown') move(at + 1);
    else if (event.key === 'ArrowUp') move(at - 1);
    else if (event.key === 'Home') move(0);
    else if (event.key === 'End') move(items.length - 1);
    else if (event.key === 'Escape') {
      // Handled here, so the page's own Escape does not also act.
      event.preventDefault();
      void this.closeMenu(true);
    } else if (event.key === 'Tab') void this.closeMenu(false);
  }

  /** A press inside the menu is under way; Safari does not focus a pressed button, so its blur names no target. */
  private pressing = false;

  private menuBlur(event: FocusEvent): void {
    const to = event.relatedTarget as Node | null;
    const row = (event.currentTarget as HTMLElement).closest('.row');
    if (this.pressing || (to && row?.contains(to))) return;
    if (this.menuFor) void this.closeMenu(false);
  }

  private act(c: Summary, action: 'rename' | 'delete' | Filing): void {
    if (action === 'rename') {
      this.menuFor = null;
      this.renaming = c.id;
      void this.updateComplete.then(() => {
        const input = this.querySelector<HTMLInputElement>('.row-rename');
        input?.focus();
        input?.select();
      });
    } else if (action === 'delete') {
      this.menuFor = null;
      this.emit('oa-delete', { id: c.id });
    } else {
      this.menuFor = null;
      this.emit('oa-file', { id: c.id, filing: action });
    }
  }

  private menu(c: Summary) {
    const item = (label: string, name: Parameters<typeof icon>[0], action: 'rename' | 'delete' | Filing, danger = false) => html`
      <button type="button" role="menuitem" tabindex="-1" class=${danger ? 'menu-item danger' : 'menu-item'} @click=${() => this.act(c, action)}>${icon(name)}<span>${label}</span></button>`;
    return html`
      <div class="row-menu" role="menu" id=${`oa-menu-${c.id}`} aria-label=${t('actions_for', { title: c.title })}
           @keydown=${this.menuKey} @focusout=${this.menuBlur}
           @pointerdown=${() => { this.pressing = true; }} @pointerup=${() => setTimeout(() => { this.pressing = false; })}>
        ${item(t('rename'), 'edit', 'rename')}
        ${c.archived ? nothing : item(c.pinned ? t('unpin') : t('pin'), 'pin', { pinned: !c.pinned })}
        ${item(c.archived ? t('unarchive') : t('archive'), 'archive', { archived: !c.archived })}
        <a role="menuitem" tabindex="-1" class="menu-item" href=${api.exportUrl(c.id)} download @click=${() => { void this.closeMenu(true); }}
           @keydown=${(event: KeyboardEvent) => { if (event.key === ' ') { event.preventDefault(); (event.currentTarget as HTMLElement).click(); } }}>${icon('download')}<span>${t('export')}</span></a>
        ${item(t('delete'), 'trash', 'delete', true)}
      </div>`;
  }

  // -- renaming in place ----------------------------------------------------

  /** The rename was ended with Enter or Escape, so focus comes back to the row; a click or Tab elsewhere keeps its own. */
  private renameByKey = false;

  private renameKey(event: KeyboardEvent, c: Summary): void {
    if (event.key !== 'Enter' && event.key !== 'Escape') return;
    event.preventDefault();
    if (event.key === 'Escape') (event.target as HTMLInputElement).value = c.title;
    this.renameByKey = true;
    (event.target as HTMLInputElement).blur();
  }

  private async commitRename(input: HTMLInputElement, c: Summary): Promise<void> {
    if (this.renaming !== c.id) return;
    const byKey = this.renameByKey;
    this.renameByKey = false;
    const title = input.value.replace(/\s+/g, ' ').trim();
    this.renaming = null;
    const changed = title !== '' && title !== c.title;
    // A saved name moves focus once, to the row's menu button, when the save is done.
    if (changed) this.emit('oa-file', { id: c.id, filing: { title }, focus: byKey });
    await this.updateComplete;
    if (byKey && !changed) this.focusRow(c.id);
  }
}

if (!customElements.get('ood-agent-conversations')) customElements.define('ood-agent-conversations', AgentConversations);
