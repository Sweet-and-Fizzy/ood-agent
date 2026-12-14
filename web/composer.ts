// The message box. Emits oa-send { text }, oa-stop and oa-announce { text }. It
// stays open while approvals wait; only a running answer holds it.
//
// Up in the empty box brings back the conversation's last question, and
// again the one before, as a shell or Slack does; Down goes the other way,
// back to the empty box. Only while the question brought back is unchanged
// and the caret is on its first line (for Up) or last (for Down), so editing
// a message keeps the arrows for moving in it.
import { LitElement, html, nothing, type PropertyValues } from 'lit';
import { icon } from './icons.js';
import type { Config } from './api.js';
import { t } from './strings.js';
import { isMac } from './thread.js';

export class AgentComposer extends LitElement {
  static override properties = {
    busy: { attribute: false },
    waiting: { attribute: false },
    notice: { attribute: false },
    config: { attribute: false },
    history: { attribute: false },
    questionNav: { attribute: false },
    projects: { attribute: false },
    project: { attribute: false },
    retryProject: { attribute: false },
    modelName: { attribute: false },
  };

  declare busy: boolean;
  declare waiting: boolean;
  declare notice: string;
  /** The site's disclaimer and links, from its settings. */
  declare config: Pick<Config, 'disclaimer' | 'supportUrl' | 'privacyUrl' | 'models'> | null;
  /** The conversation's questions, oldest first, for Up and Down to bring back. */
  declare history: string[];
  /** Offers Previous and Next question, under the box, once a conversation has two questions. */
  declare questionNav: boolean;
  /** The projects to choose from, for a conversation that has none yet; none for no choice. */
  declare projects: string[];
  /** The project the conversation is pinned to, shown once it has one. */
  declare project: string;
  /** The last turn is waiting for a project: the picker offers Try again. */
  declare retryProject: boolean;
  /** The name of the model answering this conversation, or the one a new one would get; empty for none. */
  declare modelName: string;
  private refocus = false;
  /** Which question Up or Down brought back, while it is unchanged in the box. */
  private recalled: number | null = null;

  constructor() {
    super();
    this.busy = false;
    this.waiting = false;
    this.notice = '';
    this.config = null;
    this.history = [];
    this.questionNav = false;
    this.projects = [];
    this.project = '';
    this.retryProject = false;
    this.modelName = '';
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

  /**
   * Puts text in the box to change and send again, with the caret at its
   * end. It replaces what was there as typing would, so Undo brings a draft
   * back.
   */
  recall(text: string): void {
    const input = this.input;
    if (!input) return;
    this.recalled = null;
    input.focus();
    input.select();
    // insertText keeps the change on the box's undo stack; where it is not supported, the value is set.
    if (!document.execCommand('insertText', false, text) || input.value !== text) this.setValue(text);
    else this.grow();
    input.setSelectionRange(text.length, text.length);
  }

  private send(): void {
    const text = this.value.trim();
    if (text === '' || this.busy) return;
    this.recalled = null;
    this.setValue('');
    this.dispatchEvent(new CustomEvent('oa-send', { detail: { text, project: this.chosenProject() }, bubbles: true }));
  }

  /** The project picked in the box above the message, when it is offered. */
  private chosenProject(): string | undefined {
    return this.projects.length > 0 ? this.querySelector<HTMLSelectElement>('select.project-select')?.value || this.projects[0] : undefined;
  }

  private picker() {
    if (this.projects.length === 0) {
      // With a model label the project is part of it, so it is not said twice.
      return this.project && !this.modelName ? html`<p class="project-line">${t('project_pinned', { project: this.project })}</p>` : nothing;
    }
    return html`
      <div class="project-picker">
        <label for="composer-project">${t('project_label')}</label>
        <select id="composer-project" class="project-select">
          ${this.projects.map((name) => html`<option value=${name}>${name}</option>`)}
        </select>
        ${this.retryProject ? html`<button type="button" class="btn project-retry" ?disabled=${this.busy}
          @click=${() => this.dispatchEvent(new CustomEvent('oa-retry', { detail: { project: this.chosenProject() }, bubbles: true }))}>${t('try_again')}</button>` : nothing}
      </div>`;
  }

  // Enter sends and Shift+Enter makes a new line, except while an input
  // method is still composing a character.
  private onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      this.send();
      return;
    }
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && !event.isComposing && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      if (this.step(event.key === 'ArrowUp' ? -1 : 1)) event.preventDefault();
    }
  }

  /** Moves through the history for Up or Down; says whether it did, so the key does nothing else. */
  private step(direction: -1 | 1): boolean {
    const input = this.input;
    const history = this.history;
    if (!input || history.length === 0) return false;
    const value = input.value;
    const browsing = this.recalled !== null && value === history[this.recalled];
    if (!browsing) {
      this.recalled = null;
      // Only an empty box starts it, and only with Up.
      if (value !== '' || direction > 0) return false;
      return this.show(history.length - 1);
    }
    // Within a question of several lines, the arrows move the caret until it reaches the first or last.
    const caret = input.selectionStart ?? 0;
    if (direction < 0 && value.lastIndexOf('\n', caret - 1) !== -1) return false;
    if (direction > 0 && value.indexOf('\n', input.selectionEnd ?? caret) !== -1) return false;
    const next = this.recalled! + direction;
    if (next < 0) {
      this.say(t('question_first'));
      return true;
    }
    if (next >= history.length) {
      this.recalled = null;
      this.setValue('');
      this.say(t('recall_cleared'));
      return true;
    }
    return this.show(next);
  }

  private show(index: number): boolean {
    const text = this.history[index]!;
    this.recalled = index;
    this.setValue(text);
    this.input?.setSelectionRange(text.length, text.length);
    // A screen reader does not read a value set by the page, so the question is said.
    const flat = text.trim().replace(/\s+/g, ' ');
    this.say(t('recalled', { n: index + 1, total: this.history.length, text: flat.length > 80 ? `${flat.slice(0, 80)}…` : flat }));
    return true;
  }

  private say(text: string): void {
    this.dispatchEvent(new CustomEvent('oa-announce', { detail: { text }, bubbles: true }));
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

  /** Previous and Next question: below the box, so they never cover what is written in the thread. */
  private questionButtons() {
    const mac = isMac();
    const keys = (arrow: string) => t(mac ? 'question_keys_mac' : 'question_keys', { arrow });
    const step = (direction: -1 | 1) => this.dispatchEvent(new CustomEvent('oa-question', { detail: { step: direction }, bubbles: true }));
    return html`
      <div class="question-nav" role="group" aria-label=${t('question_nav')}>
        <button type="button" class="btn ghost icon-btn question-prev" aria-label=${t('question_prev')} title=${`${t('question_prev')} (${keys('↑')})`} aria-keyshortcuts=${mac ? 'Meta+Alt+ArrowUp' : 'Alt+Shift+ArrowUp'}
                @click=${() => step(-1)}>${icon('up')}</button>
        <button type="button" class="btn ghost icon-btn question-next" aria-label=${t('question_next')} title=${`${t('question_next')} (${keys('↓')})`} aria-keyshortcuts=${mac ? 'Meta+Alt+ArrowDown' : 'Alt+Shift+ArrowDown'}
                @click=${() => step(1)}>${icon('down')}</button>
      </div>`;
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
    const hint = this.busy ? t('input_running') : this.waiting ? t('input_waiting') : t(this.history.length > 0 ? 'input_hint_recall' : 'input_hint');
    return html`
      <form class="composer" @submit=${(event: Event) => { event.preventDefault(); this.send(); }}>
        ${this.picker()}
        <div class="composer-box">
          <textarea rows="1" aria-label=${t('input_label')} placeholder=${t('input_placeholder')} aria-describedby="composer-hint composer-notice"
                    @keydown=${this.onKeydown} @input=${this.grow}></textarea>
          ${this.busy
            ? html`<button type="button" class="btn stop" @click=${() => this.dispatchEvent(new CustomEvent('oa-stop', { bubbles: true }))}>${icon('stop')}${t('stop')}</button>`
            : html`<button type="submit" class="btn primary icon-btn send" aria-label=${t('send')} title=${t('send')}>${icon('send')}</button>`}
        </div>
        <div class="composer-meta" ?data-models=${this.config?.models !== undefined}>
          ${this.config?.models ? html`<p class="model-label" aria-live="polite">${this.modelName ? t(this.project && this.projects.length === 0 ? 'model_label_project' : 'model_label', { model: this.modelName, project: this.project }) : ''}</p>` : nothing}
          ${this.questionNav ? this.questionButtons() : nothing}
          <p id="composer-notice" class="notice">${this.notice ? html`${icon('info')}<span>${this.notice}</span>` : nothing}</p>
          <p id="composer-hint" class="hint" ?data-explains=${this.waiting || this.busy}>${hint}</p>
        </div>
        ${this.footer()}
      </form>`;
  }
}

if (!customElements.get('ood-agent-composer')) customElements.define('ood-agent-composer', AgentComposer);
