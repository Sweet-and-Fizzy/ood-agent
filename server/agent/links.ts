// Whether an answer links anywhere outside the portal, found the way the
// page finds links: Markdown parsed with GFM, so autolinks, bare addresses
// and e-mail addresses count, and raw HTML attributes too. A link is out
// unless it resolves to the portal itself.
import { Marked, type Token } from 'marked';

const parser = new Marked({ gfm: true });
/** Stands in for the portal's origin, so a path on the portal resolves to it. */
const PORTAL = 'https://portal.invalid';
const ATTRIBUTE = /\b(?:href|src|action|formaction|srcset|xlink:href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", colon: ':', sol: '/', tab: '\t', newline: '\n', period: '.' };

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);?/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED[name.toLowerCase()] ?? whole;
  });
}

/** Whether an address, as a link or an attribute holds it, leads off the portal. */
export function leavesPortal(address: string): boolean {
  // Browsers drop control characters and whitespace from a URL before resolving it.
  const href = decode(address).replace(/[\u0000- \u007f]+/g, '');
  // A character reference this decoder does not know may stand for anything
  // the browser does, so such an address counts as leaving.
  if (/&[a-z][a-z0-9]*;/i.test(href)) return true;
  if (href === '' || href.startsWith('#')) return false;
  try {
    const url = new URL(href, `${PORTAL}/pun/sys/ood-agent/`);
    return url.origin !== PORTAL;
  } catch {
    return true;
  }
}

function addresses(tokens: Token[], out: string[]): void {
  // walkTokens reaches every token the page renders, table cells and list items included.
  parser.walkTokens(tokens, (token) => {
    if (token.type === 'link' || token.type === 'image') out.push((token as { href: string }).href);
    // Code is shown as text, so only HTML and text that the page may turn into markup count.
    if (token.type === 'html' || token.type === 'text') for (const m of token.raw.matchAll(ATTRIBUTE)) out.push(m[1] ?? m[2] ?? m[3] ?? '');
  });
}

/** Whether Markdown text, as the page renders it, holds a link or image that leads off the portal. */
export function linksOut(markdown: string): boolean {
  const found: string[] = [];
  addresses(parser.lexer(markdown), found);
  // Reference-style definitions are resolved by the lexer into links; any left are counted too.
  for (const m of markdown.matchAll(/^\s{0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s|$)/gm)) found.push(m[1]!);
  return found.some(leavesPortal);
}
