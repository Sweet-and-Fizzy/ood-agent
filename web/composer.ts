// The message box. Emits oa-send { text } and oa-stop. It stays open while
// approvals wait; only a running answer holds it.
import { LitElement, html, nothing, type PropertyValues } from 'lit';
import { icon } from './icons.js';
import type { Config } from './api.js';
import { t } from './strings.js';

export class AgentComposer extends LitElement {
  static override properties = {
    busy: { attribute: false },
    waiting: { attribute: false },
    notice: { attribute: false },
    config: { attribute: false },
  };

  declare busy: boolean;
  declare waiting: boolean;
  declare notice: string;
  /** The site's disclaimer and links, from its settings. */
  declare config: Pick<Config, 'disclaimer' | 'supportUrl' | 'privacyUrl'> | null;
  private refocus = false;

  constructor() {
    super();
    this.busy = false;
    this.waiting = false;
    this.notice = '';
    this.config = null;
  }

  override createRenderRoot(): HTMLElement {
    return this;
  }

  get input(): HTMLTextAreaElement | null {
    return this.querySelector('textarea');
  }

  focusInput(options?: FocusOptions): void {
    this.input?.focus(options);
  }

  get value(): string {
    return this.input?.value ?? '';
  }

  setValue(text: string): void {
    if (!this.input) return;
    this.input.value = text;
    this.grow();
  }

  // Sets the height through the CSS object model, which the page's CSP allows.
  private grow(): void {
    const input = this.input;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${input.scrollHeight}px`;
  }

  private send(): void {
    const text = this.value.trim();
    if (text === '' || this.busy) return;
    this.setValue('');
    this.dispatchEvent(new CustomEvent('oa-send', { detail: { text }, bubbles: true }));
  }

  // Enter sends and Shift+Enter makes a new line, except while an input
  // method is still composing a character.
  private onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      this.send();
    }
  }

  // Send and Stop take turns. If the one that is leaving has focus, the
  // text box gets it rather than the page.
  protected override willUpdate(changed: PropertyValues<this>): void {
    const active = (this.getRootNode() as ShadowRoot | Document).activeElement;
    this.refocus = changed.has('busy') && active !== null && active.matches('.send, .stop');
  }

  protected override updated(): void {
    if (this.refocus) this.focusInput();
  }

  private footer() {
    const config = this.config;
    const links = [
      config?.supportUrl ? html`<a href=${config.supportUrl} target="_blank" rel="noopener noreferrer">${t('support')}</a>` : null,
      config?.privacyUrl ? html`<a href=${config.privacyUrl} target="_blank" rel="noopener noreferrer">${t('privacy')}</a>` : null,
    ].filter((link) => link !== null);
    if (!config?.disclaimer && links.length === 0) return nothing;
    return html`<p class="disclaimer">${config?.disclaimer ?? ''}${links.map((link, i) => html`${i === 0 && config?.disclaimer ? ' ' : i > 0 ? html`<span aria-hidden="true"> · </span>` : ''}${link}`)}</p>`;
  }

  override render() {
    const hint = this.busy ? t('input_running') : this.waiting ? t('input_waiting') : t('input_hint');
    return html`
      <form class="composer" @submit=${(event: Event) => { event.preventDefault(); this.send(); }}>
        <div class="composer-box">
          <textarea rows="1" aria-label=${t('input_label')} placeholder=${t('input_placeholder')} aria-describedby="composer-hint composer-notice"
                    @keydown=${this.onKeydown} @input=${this.grow}></textarea>
          ${this.busy
            ? html`<button type="button" class="btn stop" @click=${() => this.dispatchEvent(new CustomEvent('oa-stop', { bubbles: true }))}>${icon('stop')}${t('stop')}</button>`
            : html`<button type="submit" class="btn primary icon-btn send" aria-label=${t('send')} title=${t('send')}>${icon('send')}</button>`}
        </div>
        <div class="composer-meta">
          <p id="composer-notice" class="notice">${this.notice ? html`${icon('info')}<span>${this.notice}</span>` : nothing}</p>
          <p id="composer-hint" class="hint" ?data-explains=${this.waiting || this.busy}>${hint}</p>
        </div>
        ${this.footer()}
      </form>`;
  }
}

if (!customElements.get('ood-agent-composer')) customElements.define('ood-agent-composer', AgentComposer);
