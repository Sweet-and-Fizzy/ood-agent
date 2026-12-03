// Markdown from the model, rendered to DOM. Raw HTML is shown as text,
// images are reduced to their alt text, and only http, https and mailto
// links, and links to pages on this portal that a tool gave, survive, each
// followed by the host or address it goes to.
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
  // The renderer writes no data-* or aria-* attribute; the ones the thread
  // uses are added after sanitizing, by the code below.
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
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

// A link on this portal opens with the user's session and is labelled as
// the portal's own, so the model may link only to a page that one of the
// tools that build portal addresses gave in this conversation. A file the
// assistant read, a search or a job's script is a tool result too, but its
// text is whatever someone wrote, so a path in it never becomes a link.
// Even then,
// paths where a plain GET acts or connects elsewhere stay text: /nginx/
// stops or restarts the user's server, /logout signs them out, the
// Dashboard's apps/restart sends to /nginx/stop, its products pages run
// developer actions, and noVNC connects to whatever host its query names.
const ACTING = [/^\/nginx\//i, /^\/logout/i, /novnc/i, /^\/pun\/[^/]+\/dashboard\/apps\/restart/i, /^\/pun\/[^/]+\/dashboard\/products/i];
const IN_TEXT = /\/pun\/[^\s"'`<>()[\]{},]+/g;

let toolPaths = new Set<string>();

/** A path on this portal, resolved, as path and query; null when it is not one. */
function onPortal(href: string, origin: string): URL | null {
  if (!href.startsWith('/') || href.startsWith('//')) return null;
  let url: URL;
  try {
    url = new URL(href, origin);
  } catch {
    return null;
  }
  // An encoded slash, backslash or dot would be decoded by the web server
  // into a different path from the one checked here.
  if (url.origin !== origin || /%(?:2f|5c|2e)|\\/i.test(url.pathname)) return null;
  // The web server treats a run of slashes as one, so the path is checked
  // and written in that form.
  url.pathname = url.pathname.replace(/\/{2,}/g, '/');
  return url;
}

/** Every portal path written anywhere in an answer. */
function pathsIn(result: string): string[] {
  return Array.from(result.matchAll(IN_TEXT), (match) => match[0].replace(/[.:;!?]+$/, ''));
}

// The Project Manager tools build their pages from ids, but their answers
// also carry names, descriptions and titles that any member of a shared
// project can edit, and a path written there could name another project's
// launcher. So only the page the call itself was for counts: the page built
// from its own ids, when the answer gives it as a whole word, or for
// list_projects the lines ood-api starts with "page". The ids follow
// ood-api's rules, which need no encoding.
const DASHBOARD = '/pun/sys/dashboard';
const PROJECT_ID = /^[\w.-]{1,64}$/;
const LAUNCHER_ID = /^\w{8}$/;

function idArg(args: Record<string, unknown>, key: string, pattern: RegExp): string | null {
  const value = args[key];
  return typeof value === 'string' && pattern.test(value) ? value : null;
}

/** The path, when the answer gives it as a whole word. */
function ifGiven(result: string, path: string | null): string[] {
  return path !== null && result.split(/\s+/).includes(path) ? [path] : [];
}

type LinkSource = (result: string, args: Record<string, unknown>) => string[];

/** The tools whose answers give portal pages they built themselves, and how to find those pages. */
export const LINK_SOURCES: Readonly<Record<string, LinkSource>> = {
  list_interactive_apps: pathsIn,
  list_interactive_sessions: pathsIn,
  list_projects: (result) => [
    ...ifGiven(result, `${DASHBOARD}/projects`),
    ...result.split('\n').flatMap((line) => {
      const page = /^ {2}page (\S+)$/.exec(line)?.[1];
      const id = page?.startsWith(`${DASHBOARD}/projects/`) ? page.slice(`${DASHBOARD}/projects/`.length) : null;
      return id !== null && PROJECT_ID.test(id) ? [`${DASHBOARD}/projects/${id}`] : [];
    }),
  ],
  get_project: (result, args) => {
    const project = idArg(args, 'project_id', PROJECT_ID);
    return ifGiven(result, project && `${DASHBOARD}/projects/${project}`);
  },
  open_launcher: (result, args) => {
    const project = idArg(args, 'project_id', PROJECT_ID);
    const launcher = idArg(args, 'launcher_id', LAUNCHER_ID);
    return ifGiven(result, project && launcher && `${DASHBOARD}/projects/${project}/launchers/${launcher}`);
  },
};

function parsedArgs(args: string | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(args ?? '') as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Records the portal paths in the answers of the link-source tools in the
 * conversation, which links may use.
 */
export function setToolResults(results: Iterable<{ name: string; args?: string; result?: string }>, origin: string = window.location.origin): void {
  const found = new Set<string>();
  for (const { name, args, result } of results) {
    const source = Object.hasOwn(LINK_SOURCES, name) ? LINK_SOURCES[name] : undefined;
    if (!source || result === undefined) continue;
    for (const path of source(result, parsedArgs(args))) {
      const url = onPortal(path, origin);
      if (url) found.add(`${url.pathname}${url.search}`);
    }
  }
  toolPaths = found;
}

/**
 * A path on this portal as the link to write, or null when it may not be
 * one: a tool must have given exactly that path and query in this
 * conversation, and it must not be one that acts on a plain visit.
 */
export function portalHref(href: string, origin: string = window.location.origin, known: ReadonlySet<string> = toolPaths): string | null {
  const url = onPortal(href, origin);
  if (!url || ACTING.some((pattern) => pattern.test(url.pathname))) return null;
  if (!known.has(`${url.pathname}${url.search}`)) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * A link whose path, query and fragment come to more than this many
 * characters shows them, shortened, after its host. Most links to
 * documentation fit, so they show the host alone.
 */
export const LINK_PATH_LIMIT = 40;
/** How much of a long path, query and fragment is shown. */
const LINK_PATH_SHOWN = 24;

/**
 * The text shown after a link: its host and a short path, or the address of
 * a mailto link. A link with a query, a name or password, or a long path
 * shows the start of its path and says it carries data, so a reader can see
 * what the link sends before following it.
 */
export function linkTarget(href: string): string {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return '';
  }
  if (url.protocol === 'mailto:') {
    let address = url.pathname;
    try {
      address = decodeURIComponent(address);
    } catch {
      // Shown as written.
    }
    return url.search === '' ? address : `${address}, ${t('link_carries_data')}`;
  }
  const rest = `${url.pathname === '/' ? '' : url.pathname}${url.search}${url.hash}`;
  const credentials = url.username !== '' || url.password !== '';
  if (rest === '' && !credentials) return url.host;
  // A short path with no query is shown whole, so a reader sees where it goes.
  if (url.search === '' && !credentials && rest.length <= LINK_PATH_LIMIT) return `${url.host}${rest}`;
  const chars = [...rest];
  const shown = chars.length > LINK_PATH_SHOWN ? `${chars.slice(0, LINK_PATH_SHOWN).join('')}…` : rest;
  return `${url.host}${shown}, ${t('link_carries_data')}`;
}

/** HTML from the renderer, reduced to the allow list above. */
export function sanitize(markup: string): DocumentFragment {
  return purify.sanitize(markup, SANITIZE_CONFIG) as DocumentFragment;
}

function toFragment(tokens: Token[], links: TokensList['links'], complete: boolean): DocumentFragment {
  const list = Object.assign([...tokens], { links }) as TokensList;
  const fragment = sanitize(marked.parser(list));

  fragment.querySelectorAll('a').forEach((link) => {
    let href = link.getAttribute('href');
    // An address that resolves to this portal, however it is written (such as
    // https:/path), is held to the same rules as a path.
    let resolved: URL | undefined;
    try {
      resolved = href === null ? undefined : new URL(href, location.href);
    } catch {
      resolved = undefined;
    }
    // The portal's host by any scheme or port, or with a trailing dot, is still the portal.
    const host = (name: string): string => name.toLowerCase().replace(/\.$/, '');
    const samePortal = resolved !== undefined && /^https?:$/.test(resolved.protocol) && host(resolved.hostname) === host(location.hostname) && !href!.startsWith('/');
    if (samePortal) href = `${resolved!.pathname}${resolved!.search}${resolved!.hash}`;
    if (href?.startsWith('/')) {
      href = portalHref(href);
      if (href === null && samePortal) {
        link.replaceWith(...Array.from(link.childNodes));
        return;
      }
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

  // The buttons wait until a block is complete, so they are not replaced
  // under the pointer while the block is still arriving.
  const open = (label: string): HTMLElement =>
    el('button', { type: 'button', class: 'btn ghost icon-btn open-pane', title: label, 'aria-label': label, 'aria-expanded': 'false', 'data-action': 'open-pane' }, [iconNode('panel')]);

  fragment.querySelectorAll('table').forEach((table) => {
    const wrapper = el('div', { class: 'table-wrap', tabindex: '0', role: 'group', 'aria-label': t('table') });
    table.querySelectorAll('thead th').forEach((th) => th.setAttribute('scope', 'col'));
    if (complete) {
      const block = el('div', { class: 'table-block', 'data-block': 'table' });
      table.replaceWith(block);
      wrapper.append(table);
      block.append(wrapper, el('div', { class: 'block-tools' }, [open(t('open_table_in_panel'))]));
    } else {
      table.replaceWith(wrapper);
      wrapper.append(table);
    }
  });

  if (complete) {
    fragment.querySelectorAll('pre').forEach((pre) => {
      const copy = el('button', { type: 'button', class: 'btn ghost icon-btn copy-code', title: t('copy_code'), 'aria-label': t('copy_code'), 'data-action': 'copy-code' }, [iconNode('copy')]);
      const wrapper = el('div', { class: 'code-block', 'data-block': 'code' });
      pre.replaceWith(wrapper);
      wrapper.append(pre, el('div', { class: 'code-tools' }, [open(t('open_code_in_panel')), copy]));
    });
  }
  return fragment;
}

export function renderMarkdown(container: Element, text: string): void {
  const tokens = marked.lexer(text);
  container.replaceChildren(toFragment(tokens, tokens.links, true));
}

/** The words of an answer as a screen reader should say them, without the markdown's marks. */
export function plainText(text: string): string {
  const holder = document.createElement('div');
  renderMarkdown(holder, text);
  for (const host of holder.querySelectorAll('.link-host')) host.before(' ');
  for (const br of holder.querySelectorAll('br')) br.replaceWith(' ');
  return (holder.textContent ?? '').replace(/\s+/g, ' ').trim();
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
