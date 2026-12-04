// Takes a connected token out of what a tool server sends back: its answers,
// errors and tool listing, which reach the model and the conversation, and its
// standard error, which reaches the log. A server given the token may echo it,
// such as in an "unauthorized key" error.
import { StringDecoder } from 'node:string_decoder';

/** The shortest secret part of an id.secret token that is scrubbed on its own; shorter would hit ordinary text. */
const MIN_SECRET = 8;

/** The token and, for a token of the form id.secret, its secret part. */
function secretsOf(token: string): string[] {
  const dot = token.indexOf('.');
  const part = dot > 0 ? token.slice(dot + 1) : '';
  return part.length >= MIN_SECRET ? [token, part] : [token];
}

/** The text with every copy of the token, or of its secret part, replaced. */
export function scrub(text: string, token: string): string {
  if (token === '') return text;
  let out = text;
  for (const secret of secretsOf(token)) if (out.includes(secret)) out = out.split(secret).join('[token]');
  return out;
}

/** How deep scrubValue goes; anything deeper is replaced, so a hostile nesting cannot overflow the stack. */
const MAX_DEPTH = 64;

/** A value with every string in it, keys included, scrubbed, such as a tool's structured content. */
export function scrubValue(value: unknown, token: string, depth = 0): unknown {
  if (typeof value === 'string') return scrub(value, token);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[too deeply nested]';
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, token, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrub(key, token), scrubValue(item, token, depth + 1)]));
}

/** An error whose message is scrubbed, for an error a tool server's answer became. */
export function scrubError(error: unknown, token: string | undefined): unknown {
  if (token === undefined || !(error instanceof Error)) return error;
  const scrubbed = scrub(error.message, token);
  if (scrubbed === error.message) return error;
  const copy = new Error(scrubbed);
  copy.name = error.name;
  return copy;
}

/** The most of an unfinished line held back, so a token split across chunks is still found. */
const HELD_CHARS = 64 * 1024;

/**
 * A standard-error sink that writes whole lines, scrubbed, so a token split
 * across two chunks is still caught. A line longer than the hold is written
 * scrubbed, keeping back its last characters in case a token starts there.
 * `flush` writes what is left when the child exits.
 */
export function scrubbingSink(token: string, write: (text: string) => void): { sink: (chunk: Buffer) => void; flush: () => void } {
  const decoder = new StringDecoder('utf8');
  const keep = Math.max(...secretsOf(token).map((secret) => secret.length)) - 1;
  let held = '';
  return {
    sink: (chunk) => {
      held += decoder.write(chunk);
      const end = held.lastIndexOf('\n');
      if (end !== -1) {
        write(scrub(held.slice(0, end + 1), token));
        held = held.slice(end + 1);
      }
      if (held.length > HELD_CHARS) {
        // Scrub the whole of it first, then write all but a tail long enough to hold a token's start.
        const clean = scrub(held, token);
        write(clean.slice(0, clean.length - keep));
        held = clean.slice(clean.length - keep);
      }
    },
    flush: () => {
      held += decoder.end();
      if (held !== '') write(scrub(held, token));
      held = '';
    },
  };
}
