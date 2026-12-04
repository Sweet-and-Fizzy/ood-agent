// Takes a connected token out of what a tool server sends back: its answers,
// which reach the model and the conversation, and its standard error, which
// reaches the log. A server given the token may echo it, such as in an
// "unauthorized key" error.

/** The token and, for a token of the form id.secret, its secret part. */
function secretsOf(token: string): string[] {
  const dot = token.indexOf('.');
  return dot > 0 && dot < token.length - 1 ? [token, token.slice(dot + 1)] : [token];
}

/** The text with every copy of the token, or of its secret part, replaced. */
export function scrub(text: string, token: string): string {
  if (token === '') return text;
  return secretsOf(token).reduce((out, secret) => out.split(secret).join('[token]'), text);
}

/** A value with every string in it scrubbed, such as a tool's structured content. */
export function scrubValue(value: unknown, token: string): unknown {
  if (typeof value === 'string') return scrub(value, token);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, token));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubValue(item, token)]));
  }
  return value;
}

/** The most of an unfinished line held back, so a token split across chunks is still found. */
const HELD_BYTES = 64 * 1024;

/**
 * A standard-error sink that writes whole lines, scrubbed, so a token split
 * across two chunks is still caught. A line longer than the hold is written
 * as it stands, scrubbed. `flush` writes what is left when the child exits.
 */
export function scrubbingSink(token: string, write: (text: string) => void): { sink: (chunk: Buffer) => void; flush: () => void } {
  let held = '';
  return {
    sink: (chunk) => {
      held += chunk.toString('utf8');
      const end = held.lastIndexOf('\n');
      if (end !== -1) {
        write(scrub(held.slice(0, end + 1), token));
        held = held.slice(end + 1);
      }
      if (held.length > HELD_BYTES) {
        write(scrub(held, token));
        held = '';
      }
    },
    flush: () => {
      if (held !== '') write(scrub(held, token));
      held = '';
    },
  };
}
