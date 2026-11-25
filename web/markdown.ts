// Markdown from the model, rendered to DOM. Raw HTML is shown as text,
// images are reduced to their alt text, and only http, https and mailto
// links, and links to the Dashboard and Files pages on this portal,
// survive, each followed by the host or address it goes to.
import createDOMPurify, { type Config } from 'dompurify';
import { Marked, type Token, type TokensList } from 'marked';
import { iconNode } from './icons.js';
import { t } from './strings.js';

// The allow list is what the renderer below can produce and no more: no
// img, no class or style, so model text cannot dress itself up as one of
// the page's own controls.
const SANITIZE_CONFIG: Config & { RETURN_DOM_FRAGMENT: true } = {
  ALLOWED_TAGS: [
    'p', 'br', 'hr', 'strong', 'em', 'del', 'code', 'pre', 'blockquote',
    'ul', 'ol', 'li', 'a', 'h3', 'h4', 'h5', 'h6',
    'table', 'thead', 'tbody', 'tr', 'th', 'td',
  ],
  ALLOWED_ATTR: ['href', 'title', 'align', 'start'],
  // A path on this site is let through here and checked by portalHref.
  ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto):|\/(?!\/))/i,
  RETURN_DOM_FRAGMENT: true,
};

// A lone list marker at the end of the stream. The list before it is kept
// open until the marker's text arrives, or the item would start a new list.
const LIST_MARKER = /^\s*(\d{1,9}[.)]?|[-+*])\s*$/;

const escape = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

const purify = createDOMPurify(window);
purify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName !== 'A') return;
  const href = node.getAttribute('href');
  if (href === null) return;
  node.setAttribute('target', '_blank');
  node.setAttribute('rel', 'noopener noreferrer');
});

const marked = new Marked({
  gfm: true,
  renderer: {
    // The thread sits under the page's h1 and each message's h2.
    heading({ tokens, depth }) {
      const level = Math.min(depth + 2, 6);
      return `<h${level}>${this.parser.parseInline(tokens)}</h${level}>\n`;
    },
    html({ text }) {
      return escape(text);
    },
    image({ text }) {
      return escape(text);
    },
  },
});

function el(tag: string, attrs: Record<string, string> = {}, children: Node[] = []): HTMLElement {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

// The portal pages a link may open by path. Elsewhere on the portal a plain
// GET can act: /nginx/stop stops the user's server and /logout signs them
// out, so a link the model was talked into writing must not reach them.
const PORTAL_PAGES = ['/pun/sys/dashboard/', '/pun/sys/files/'];

/**
 * A path on this portal as the link to write, or null when it is not one
 * of the pages above. The path is resolved first, and an encoded slash,
 * backslash or dot, which the web server would decode into a way out of
 * those pages, is refused.
 */
export function portalHref(href: string, origin: string = window.location.origin): string | null {
  if (!href.startsWith('/') || href.startsWith('//')) return null;
  let url: URL;
  try {
    url = new URL(href, origin);
  } catch {
    return null;
  }
  if (url.origin !== origin || /%(?:2f|5c|2e)|\\/i.test(url.pathname)) return null;
  if (!PORTAL_PAGES.some((page) => url.pathname.startsWith(page))) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

/** The text shown after a link: its host, or the address of a mailto link. */
export function linkTarget(href: string): string {
  try {
    const url = new URL(href);
    return url.protocol === 'mailto:' ? decodeURIComponent(url.pathname) : url.host;
  } catch {
    return '';
  }
}

function toFragment(tokens: Token[], links: TokensList['links'], complete: boolean): DocumentFragment {
  const list = Object.assign([...tokens], { links }) as TokensList;
  const fragment = purify.sanitize(marked.parser(list), SANITIZE_CONFIG) as DocumentFragment;

  fragment.querySelectorAll('a').forEach((link) => {
    let href = link.getAttribute('href');
    if (href?.startsWith('/')) {
      href = portalHref(href);
      if (href !== null) {
        link.setAttribute('href', href);
        link.after(el('span', { class: 'link-host' }, [document.createTextNode(`(${t('this_portal')})`)]));
        return;
      }
    }
    if (href === null) {
      link.replaceWith(...Array.from(link.childNodes));
      return;
    }
    const target = linkTarget(href);
    if (target !== '') link.after(el('span', { class: 'link-host' }, [document.createTextNode(`(${target})`)]));
  });

  fragment.querySelectorAll('table').forEach((table) => {
    const wrapper = el('div', { class: 'table-wrap', tabindex: '0', role: 'group', 'aria-label': t('table') });
    table.replaceWith(wrapper);
    wrapper.append(table);
    table.querySelectorAll('thead th').forEach((th) => th.setAttribute('scope', 'col'));
  });

  // The copy button waits until the block is complete, so it is not
  // replaced under the pointer while the code is still arriving.
  if (complete) {
    fragment.querySelectorAll('pre').forEach((pre) => {
      const button = el('button', { type: 'button', class: 'btn ghost icon-btn copy-code', title: t('copy_code'), 'aria-label': t('copy_code'), 'data-action': 'copy-code' }, [iconNode('copy')]);
      const wrapper = el('div', { class: 'code-block' });
      pre.replaceWith(wrapper);
      wrapper.append(pre, el('div', { class: 'code-tools' }, [button]));
    });
  }
  return fragment;
}

export function renderMarkdown(container: Element, text: string): void {
  const tokens = marked.lexer(text);
  container.replaceChildren(toFragment(tokens, tokens.links, true));
}

interface MarkdownStream {
  append(delta: string): void;
  finish(): void;
}

// Renders markdown that arrives in pieces. Each animation frame parses only
// the text since the last finished block, appends blocks that have now
// finished, and replaces the one element holding the block still being
// written. Finished blocks are never touched again.
function markdownStream(container: Element, onRender: () => void): MarkdownStream {
  const open = el('div', { class: 'open-block' });
  let pending = '';
  let frame: number | null = null;
  container.append(open);

  function render(): void {
    frame = null;
    const tokens = marked.lexer(pending);
    let last = tokens.length - 1;
    while (last > 0 && tokens[last]?.type === 'space') last--;
    const finished = tokens.slice(0, Math.max(last, 0));
    const raw = finished.map((token) => token.raw).join('');
    const rest = pending.slice(raw.length);

    if (finished.length > 0 && pending.startsWith(raw) && !LIST_MARKER.test(rest)) {
      open.before(toFragment(finished, tokens.links, true));
      open.replaceChildren(toFragment(tokens.slice(last), tokens.links, false));
      pending = rest;
    } else {
      open.replaceChildren(toFragment(tokens, tokens.links, false));
    }
    onRender();
  }

  return {
    append(delta) {
      pending += delta.replace(/\r/g, '');
      if (frame === null) frame = requestAnimationFrame(render);
    },
    finish() {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      const tokens = marked.lexer(pending);
      open.before(toFragment(tokens, tokens.links, true));
      open.remove();
      pending = '';
      onRender();
    },
  };
}

/**
 * <ood-agent-markdown .content=${{ text, streaming }}>
 *
 * A template passes the whole text every time; the element works out what is
 * new and feeds only that to the incremental renderer.
 */
export class AgentMarkdown extends HTMLElement {
  private shown: string | null = null;
  private stream: MarkdownStream | null = null;

  set content({ text, streaming }: { text: string; streaming: boolean }) {
    const notify = (): void => {
      this.dispatchEvent(new CustomEvent('oa-rendered', { bubbles: true }));
    };
    if (this.shown !== null && !text.startsWith(this.shown)) {
      this.stream?.finish();
      this.stream = null;
      this.shown = null;
      this.replaceChildren();
    }
    if (streaming || this.stream) {
      if (!this.stream) {
        this.replaceChildren();
        this.shown = '';
        this.stream = markdownStream(this, notify);
      }
      const shown = this.shown ?? '';
      if (text.length > shown.length) this.stream.append(text.slice(shown.length));
      this.shown = text;
      if (!streaming) {
        this.stream.finish();
        this.stream = null;
      }
    } else if (text !== this.shown) {
      renderMarkdown(this, text);
      this.shown = text;
      notify();
    }
  }
}

if (!customElements.get('ood-agent-markdown')) customElements.define('ood-agent-markdown', AgentMarkdown);
