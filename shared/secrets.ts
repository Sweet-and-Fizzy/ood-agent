// Masking for text that shows a file's content on a card, in a diff, in the
// tool rows or in an export, so a secret in a file does not reach the screen
// or the stored conversation. It works by pattern: a value that is not
// labelled and has no known shape is not recognised. Every pattern here is
// anchored to the start of a word or a fixed prefix and bounded, so a long
// line costs time in proportion to its length.

export const MASK = '\u2022'.repeat(8);

/** A line is read, and masked, only this far; the page cuts further. */
export const LINE_LIMIT = 4096;

const PASSWORD_WORDS = new Set(['secret', 'secrets', 'password', 'passwords', 'passwd', 'pwd', 'pass', 'passphrase', 'credential', 'credentials']);
const TOKEN_WORDS = new Set(['token', 'tokens', 'authorization']);
const AUTH_WORDS = new Set(['auth', 'auths']);
const PASSWORD_SUFFIXES = ['password', 'passwd'];
const META_LAST = new Set(['type', 'method', 'file', 'path', 'length', 'sock', 'url']);
const META_FIRST = new Set(['max', 'num']);

type Family = 'password' | 'token' | 'auth';

/**
 * Which kind of secret a key names, reading apiKey as api_key and the words as
 * parts, or as the end of a glued name, or none. A password's value is
 * masked whatever it looks like; a token's or an auth value's may be a
 * number, a name or a call, as code has them.
 */
function keyFamily(key: string): Family | undefined {
  const name = key.replace(/^\$/, '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  const parts = name.split(/[_.-]+/).filter((part) => part !== '');
  const last = parts.at(-1);
  if (last === undefined || META_LAST.has(last) || META_FIRST.has(parts[0] ?? '')) return undefined;
  const has = (word: string): boolean => parts.includes(word);
  const glued = parts.join('');
  if (parts.some((part) => PASSWORD_WORDS.has(part)) || (has('private') && has('key')) || PASSWORD_SUFFIXES.some((word) => glued.endsWith(word) || glued.endsWith(`${word}s`))) return 'password';
  if (parts.some((part) => TOKEN_WORDS.has(part)) || (has('api') && has('key')) || (has('access') && has('key')) || glued.includes('apikey') || glued.endsWith('token') || glued.endsWith('tokens')) return 'token';
  if (parts.some((part) => AUTH_WORDS.has(part))) return 'auth';
  return undefined;
}

/** A name that refers to a secret held elsewhere, as `token` does in `self.token = token`. */
const SECRET_NAME = /^(?:(?:access|auth|api|refresh|id|bearer)_?)?(?:token|secret|key|password|passwd)s?$/i;

const ENV_REFERENCE = /^(?:\$\{[^}]*\}|%[A-Za-z_]\w*%|os\.environ\[.*\]|os\.getenv\(.*\)|getenv\(.*\)|process\.env\.\w+|ENV\[.*\])$/;

/**
 * A value that is no secret: nothing, a flag, or a reference to a value held
 * elsewhere. For a token or an auth value, also a number, a name or a call,
 * as code has them. `assigned` is whether the separator was `=`, the only
 * place a bare `$word` is read as an environment variable.
 */
function benign(raw: string, family: Family, assigned: boolean): boolean {
  const value = raw.trim().replace(/[,;]+$/, '');
  if (value === '' || /^(?:!\w+\s*)?[|>][+-]?\d*$/.test(value)) return true;
  const inner = /^(["'])(.*)\1$/.exec(value)?.[2] ?? value;
  const quoted = inner !== value;
  if (ENV_REFERENCE.test(inner) || (assigned && /^\$[A-Za-z_]\w*$/.test(inner))) return true;
  if (quoted || /^["']/.test(value)) return false;
  if (/^(?:true|false|null)$/i.test(value)) return true;
  if (family === 'password') return false;
  if (/^-?\d+$/.test(value) || /^(?:none|nil|undefined)$/i.test(value) || /^\$[A-Za-z_]\w*$/.test(value)) return true;
  if (/^[A-Za-z_][\w.]*\([^)]*\)$/.test(value) || /^[A-Za-z_][\w.]*\[.*\]$/.test(value)) return true;
  if (/^[A-Za-z_][\w.]*$/.test(value) && (value.includes('.') || SECRET_NAME.test(value))) return true;
  return family === 'auth' && /^[a-z]{1,15}$/.test(value);
}

/** The value that starts at `at`: a quoted run, or a bare one to the end of the line or to a delimiter. */
function valueAt(text: string, at: number, toEnd: boolean): { start: number; end: number; quote: string } {
  const first = text[at];
  if (first === '"' || first === "'") {
    let end = at + 1;
    while (end < text.length && text[end] !== first) end += text[end] === '\\' ? 2 : 1;
    return { start: at + 1, end: Math.min(end, text.length), quote: first };
  }
  let end = at;
  if (toEnd) end = text.length;
  else while (end < text.length && !/[\s,;&})\]]/.test(text[end] ?? '')) end++;
  return { start: at, end, quote: '' };
}

const SHAPES: RegExp[] = [
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}/g,
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}/g,
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9])sk_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}/g,
  /(?<![A-Za-z0-9])xox[abposr]-[A-Za-z0-9-]{10,}/g,
  /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,}/g,
  /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}/g,
  /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{30,}/g,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
];
const URL_PASSWORD = /((?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^\s:/@]{0,256}:)[^\s/]{1,1024}(@)/g;
const BEARER = /(?<![A-Za-z0-9])(Bearer\s+)[^\s"']+/gi;
const CURL_USER = /(?<![A-Za-z0-9-])(-u|--user)(\s+["']?[^\s:"']{1,256}:)[^\s"']+/g;
const FLAG = /(?<![A-Za-z0-9-])(--[A-Za-z][A-Za-z0-9-]{0,64})(\s+|=)("[^"]*"|'[^']*'|\S+)/g;
const KEY_PREFIX = /(?<![A-Za-z0-9_.$-])(["']?)(\$?[A-Za-z][A-Za-z0-9_.-]{0,128})["']?(\s{0,16}(?:=>|[:=])\s{0,16})/g;
const LINE_START = /^\s*(?:[-*]\s+)?(?:(?:export|set)\s+)?["']?$/;

/** A line of text with the values that look like secrets replaced and the keys kept. */
export function maskSecrets(line: string): string {
  let text = line.length > LINE_LIMIT ? line.slice(0, LINE_LIMIT) : line;
  const clipped = line.length > LINE_LIMIT ? line.slice(LINE_LIMIT) : '';
  text = text.replace(URL_PASSWORD, `$1${MASK}$2`);
  for (const shape of SHAPES) text = text.replace(shape, MASK);
  text = text.replace(BEARER, `$1${MASK}`).replace(CURL_USER, `$1$2${MASK}`);
  text = text.replace(FLAG, (all, flag: string, sep: string, value: string) => {
    const family = keyFamily(flag.slice(2));
    if (family === undefined || benign(value, family, sep === '=')) return all;
    const quote = /^["']/.exec(value)?.[0] ?? '';
    return `${flag}${sep}${quote}${MASK}${quote}`;
  });

  let out = '';
  let from = 0;
  KEY_PREFIX.lastIndex = 0;
  for (let found = KEY_PREFIX.exec(text); found !== null; found = KEY_PREFIX.exec(text)) {
    const [whole, , key = '', sep = ''] = found;
    const valueFrom = found.index + whole.length;
    const family = keyFamily(key);
    if (family === undefined || text[valueFrom] === '{' || text[valueFrom] === '[') continue;
    const starts = found.index <= 64 && LINE_START.test(text.slice(0, found.index));
    const value = valueAt(text, valueFrom, starts);
    if (benign(text.slice(value.start - value.quote.length, value.end + value.quote.length), family, sep.includes('=') && !sep.includes('=>'))) continue;
    out += `${text.slice(from, value.start)}${MASK}`;
    from = value.end;
    KEY_PREFIX.lastIndex = Math.max(value.end, valueFrom);
  }
  return `${out}${text.slice(from)}${clipped === '' ? '' : '\u2026'}`;
}

/** Whether a line is a secret's key with its value to follow on the lines below, as YAML allows. */
const BARE_KEY = /^(\s*)(?:[-*]\s+)?["']?([A-Za-z0-9_.-]+)["']?\s*:\s*(?:!\w+\s*)?([|>][+-]?\d*)?\s*(?:#.*)?$/;
const KEY_LINE = /^\s*(?:[-*]\s+)?["']?[A-Za-z0-9_.-]+["']?\s*:(?:\s|$)/;

/**
 * Masks a file's lines, in order, so a value on the lines after a bare
 * `password:` or a `|` block is masked too. Each result is the line's own.
 */
export function maskLines(lines: string[]): string[] {
  const out: string[] = [];
  let block: { indent: number; literal: boolean } | undefined;
  for (const line of lines) {
    const indent = /^\s*/.exec(line)?.[0].length ?? 0;
    if (block !== undefined) {
      if (line.trim() === '') {
        out.push(line);
        continue;
      }
      if (indent > block.indent && (block.literal || !KEY_LINE.test(line))) {
        out.push(`${line.slice(0, indent)}${MASK}`);
        continue;
      }
      // A mapping under a bare key is masked by its own keys.
      if (indent > block.indent) {
        out.push(maskSecrets(line));
        continue;
      }
      block = undefined;
    }
    out.push(maskSecrets(line));
    const bare = BARE_KEY.exec(line.length > LINE_LIMIT ? line.slice(0, LINE_LIMIT) : line);
    if (bare && keyFamily(bare[2] ?? '') !== undefined) block = { indent: bare[1]?.length ?? 0, literal: bare[3] !== undefined };
  }
  return out;
}

/** Content as a card, row, pane or export shows it: masked line by line, or only its size when it is key material. */
export function shownContent(path: unknown, content: string): { text: string } | { keyBytes: number } {
  if ((typeof path === 'string' && keyMaterialPath(path)) || keyMaterialText(content)) return { keyBytes: new TextEncoder().encode(content).length };
  const lines = content.split('\n').map((line) => (line.length > LINE_LIMIT ? `${line.slice(0, LINE_LIMIT)}\u2026` : line));
  return { text: maskLines(lines).join('\n') };
}

/** The path from write_file arguments that may still be arriving, when it has arrived whole. */
export function pathFromPartial(raw: string): string | undefined {
  const found = /"path"\s*:\s*("(?:[^"\\]|\\.){0,4096}")/.exec(raw);
  if (!found?.[1]) return undefined;
  try {
    const path: unknown = JSON.parse(found[1]);
    return typeof path === 'string' ? path : undefined;
  } catch {
    return undefined;
  }
}

const KEY_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.kdbx', '.ppk', '.jks', '.keystore', '.p8', '.gpg']);
const KEY_NAMES = new Set(['.netrc', '.pgpass', '.git-credentials', '.vault-token']);
const KEY_BLOCK = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/;

/** Whether the file's name says it holds key material or credentials. */
export function keyMaterialPath(path: string): boolean {
  const lower = path.toLowerCase();
  const name = lower.split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?(?:$|[._-])/.test(name) && !name.endsWith('.pub')) return true;
  if (dot > 0 && KEY_EXTENSIONS.has(name.slice(dot))) return true;
  if (KEY_NAMES.has(name) || name.startsWith('secring.') || name.includes('kubeconfig')) return true;
  return /(?:^|\/)\.aws\/credentials$|(?:^|\/)\.docker\/config\.json$|(?:^|\/)\.kube\/config$/.test(lower);
}

/** Whether the text holds a private key block or a PuTTY key file. */
export function keyMaterialText(text: string | undefined): boolean {
  return text !== undefined && (KEY_BLOCK.test(text) || text.includes('PuTTY-User-Key-File-'));
}
