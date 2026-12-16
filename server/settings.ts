// Site settings. Anything the loader does not understand leaves the app off,
// with a reason the page and the log can show.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parse } from 'yaml';
import { listedAsWrite } from './tools/classify.js';
import { parseCatalog, type ModelCatalog } from './models/catalog.js';

export const DEFAULT_SETTINGS_PATH = '/etc/ood/config/apps/ood-agent/config.yml';
export const DEFAULT_HELPER = '/var/www/ood/apps/sys/ood-api/bin/mcp-stdio';

export interface Limits {
  model_seconds: number;
  read_seconds: number;
  write_seconds: number;
  turn_seconds: number;
  steps_per_turn: number;
  turns_running: number;
  tool_result_bytes: number;
  preview_chars: number;
}

/** How much of a conversation each model request carries; see server/agent/context.ts. */
export interface ContextSettings {
  /** The model's context size, in tokens. */
  window_tokens: number;
  /** Room kept for the reply when estimating. Unset, a quarter of window_tokens, at most 8192. */
  reply_tokens: number;
  /** Set only when the site sets reply_tokens, and then sent as each request's max_tokens. */
  max_tokens?: number;
  /** Past this estimate, the oldest tool results are set aside. Unset, it scales with window_tokens. */
  clear_after_tokens: number;
  /** The most recent tool results, which are never set aside for the threshold. */
  keep_results: number;
  /** The budget shared by the results of one step's reads. Unset, it scales with window_tokens. */
  step_tokens: number;
  /** UTF-8 bytes counted as one token when estimating; at least 1, and may be a decimal. */
  bytes_per_token: number;
}

export interface Theme {
  accent?: string;
  background?: string;
  text?: string;
}

/**
 * How a server gets its credential: on descriptor 3, in one variable, or in a
 * file whose path is in one variable. `format: globus` is globus-sdk's token
 * storage file, for a server such as globus-mcp that reads it itself.
 */
export type PassAs = { fd: true } | { env: string } | { file: string; format: 'globus' };

/** A sign-in with an OAuth provider: the authorization code flow with PKCE, as a public client. */
export interface OAuth {
  authorize_url: string;
  token_url: string;
  revoke_url?: string;
  client_id: string;
  scopes: string[];
  /** portal: the provider sends the browser back to the app. paste: the provider shows a code the user pastes. */
  callback: 'portal' | 'paste';
  /** Exactly as registered with the provider. */
  redirect_uri: string;
  /** Which of the provider's tokens the server gets, by resource server, such as Globus's transfer.api.globus.org; unset, the main one. */
  token?: string;
  /**
   * The protected resource the token is for (RFC 8707), sent on the authorization
   * request, the code exchange and every refresh. Absent means send nothing.
   * A server at a url defaults to its own url.
   */
  resource?: string;
  /** Compared with the iss the provider sends back, when it sends one. */
  issuer?: string;
  /**
   * Keep a refresh token, asked for with access_type=offline, plus the
   * offline_access scope when the site lists it. It lives at the provider after
   * the user's server stops, so it is the site's choice.
   */
  refresh: boolean;
  /**
   * The provider ties every sign-in of a user to this client to one session,
   * as Keycloak does, so revoking a refresh token ends the others too. Then
   * only Disconnect revokes refresh tokens; elsewhere they are only dropped.
   */
  shared_session: boolean;
}

/** A user's account for a tool server, connected on the page. */
export interface Connect {
  /** How the user gets the credential: pasting a token, or signing in with an OAuth provider. */
  sign_in: 'token' | 'oauth';
  /** Where the user gets a token; for a pasted token only. */
  url?: string;
  oauth?: OAuth;
  pass_as: PassAs;
  /** Arguments that run the server's command to check a credential; unset, a credential is kept unchecked. */
  check?: string[];
  /** The first release's check_args read the token on standard input; check gets it as the server will. */
  check_stdin: boolean;
  /** Whether the check is given --expect-user and the user's name. */
  expect_user: boolean;
  /** The server cannot run without a credential, so it is not started until the user connects. */
  required: boolean;
  note?: string;
  /** Whether the assistant may suggest connecting this server, with suggest_connect. The loader always sets it; unset counts as true. */
  suggest?: boolean;
  /** What the server is for, in a few words, so the assistant knows when to suggest it. */
  description?: string;
}

export interface ToolServer {
  /** The command that runs the server, on this host. A server has a command or a url, never both. */
  command?: string;
  /** The address of a server reached over MCP's Streamable HTTP, such as a site's documentation service. */
  url?: string;
  args: string[];
  env: string[];
  display: string;
  connect?: Connect;
  /** Instructions for the model about this server's tools, given only when they are offered. */
  prompt?: string;
  /** Set when the server's charts may be shown; `origin` is the only origin its chart links may point at. */
  charts?: { origin: string };
  /**
   * true: every tool of this server is a change, since it may send data
   * anywhere. false: the site vouches that it reaches only addresses the site
   * set, so a tool's openWorldHint does not make it a change. Unset: a tool
   * whose annotations say openWorldHint: true is a change.
   */
  egress?: boolean;
  /** false: the instructions the server sends when it connects are not given to the model. Unset or true, they are. */
  instructions?: boolean;
}

/** The one model of a settings file with a model: block. */
export interface SingleModel {
  base_url: string;
  name: string;
  api_key_file?: string;
  local_http?: boolean;
}

/** Where the chat model comes from: the model: block, or the models: catalog with model_access:. */
export type ModelSource = { kind: 'single'; model: SingleModel } | { kind: 'catalog'; catalog: ModelCatalog };

export interface Settings {
  source: ModelSource;
  ood_api: { command: string };
  /**
   * writes: tools that always need approval. off: tools never offered. An
   * entry without a server prefix names that tool on every server. reads:
   * tools, by their full offered name, that the site vouches are reads
   * although a word of their name is a write verb, such as Globus's
   * globus_transfer_list_directory; honoured only for a tool that also says
   * it is read-only.
   */
  tools: { writes: string[]; off: string[]; reads: string[] };
  servers: Record<string, ToolServer>;
  limits: Limits;
  context: ContextSettings;
  approvals: {
    expire_minutes: number;
    /**
     * Which reads are checked for instructions addressed to the assistant:
     * cards, those before a proposed change, warned of on its card; all,
     * every read as the turn goes, warned of on the card and on the answer;
     * off, none.
     */
    injection_check: InjectionMode;
    /** With all, the most seconds a model request waits for the checks of the turn's reads, so the model can be told of a flagged one. 0 does not wait. */
    injection_wait_seconds: number;
    /** The model that checks them; the chat model when unset. Needed with injection_base_url. */
    injection_model?: string;
    /** An endpoint of its own for the check, so it does not share the chat endpoint's capacity. */
    injection_base_url?: string;
    /** The key for injection_base_url. The chat model's key is never sent there. */
    injection_api_key_file?: string;
  };
  ui: { name: string; welcome: string; starters: string[]; theme: Theme; disclaimer: string; support_url?: string; privacy_url?: string };
  prompt: { file?: string };
  storage: { host_name?: string };
  /** Per Open OnDemand profile: what the profile changes; see forProfile. */
  profiles: Record<string, Profile>;
}

/**
 * What an Open OnDemand profile may change. A profile is the user's choice,
 * whatever chose it, so it may change only presentation and narrow what the
 * assistant offers: never the model, and never loosen anything.
 */
export interface Profile {
  ui?: Partial<Settings['ui']>;
  prompt?: { file?: string };
  /** Added to the top-level lists. */
  tools?: { writes?: string[]; off?: string[] };
  /** Tool servers this profile leaves out. */
  servers_off?: string[];
  /** At least as strict as the top level. */
  injection_check?: InjectionMode;
  /** Each at most the top level's. */
  limits?: Partial<Limits>;
}

export type InjectionMode = 'cards' | 'all' | 'off';

export type Loaded = { ok: true; settings: Settings; warnings: string[] } | { ok: false; reason: string };

const DEFAULT_LIMITS: Limits = {
  model_seconds: 120,
  read_seconds: 60,
  write_seconds: 300,
  turn_seconds: 600,
  steps_per_turn: 12,
  turns_running: 3,
  tool_result_bytes: 32768,
  preview_chars: 8000,
};

const DEFAULT_CONTEXT: ContextSettings = {
  window_tokens: 131072,
  reply_tokens: 8192,
  clear_after_tokens: 45000,
  keep_results: 4,
  step_tokens: 70000,
  bytes_per_token: 3,
};

const KNOWN: Record<string, readonly string[] | null> = {
  enabled: null,
  strict: null,
  model: ['base_url', 'name', 'api_key_file', 'local_http'],
  models: null,
  model_access: null,
  ood_api: ['command'],
  tools: ['writes', 'off', 'reads'],
  servers: null,
  limits: Object.keys(DEFAULT_LIMITS),
  context: Object.keys(DEFAULT_CONTEXT),
  approvals: ['expire_minutes', 'injection_check', 'injection_wait_seconds', 'injection_model', 'injection_base_url', 'injection_api_key_file'],
  ui: ['name', 'welcome', 'starters', 'theme', 'disclaimer', 'support_url', 'privacy_url'],
  prompt: ['file'],
  storage: ['host_name'],
  profiles: null,
};

const THEME_KEYS = ['accent', 'background', 'text'];
const CSS_COLOUR = /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,30}|(rgb|hsl)a?\([0-9.,%\s/]+\))$/;

class Invalid extends Error {}

export function fail(message: string): never {
  throw new Invalid(message);
}

// Sections where an unknown key could be a misspelled restriction or a
// setting that matters, such as a tools.writes entry, a server's egress, a
// limit, the model key or the site prompt, so it turns the app off rather
// than being ignored. ui, context and ood_api stay lenient.
const GUARDED = new Set(['tools', 'approvals', 'servers', 'limits', 'model', 'models', 'model_access', 'prompt', 'storage']);

// How this interpretation treats unknown keys, and what it has ignored.
let reading = { strict: false, warnings: [] as string[], development: false, allowHttpConnect: false };

/** An unknown key: ignored with a warning, or fatal when guarded or strict. */
function unknown(where: string, guarded: boolean): void {
  if (reading.strict || guarded) fail(`unknown setting ${where}`);
  reading.warnings.push(`ignored unknown setting ${where}`);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function section(raw: Record<string, unknown>, name: string): Record<string, unknown> {
  const value = raw[name];
  if (value === undefined) return {};
  if (!isRecord(value)) fail(`${name} must be a mapping`);
  const known = KNOWN[name] ?? [];
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) unknown(`${name}.${key}`, GUARDED.has(name));
  }
  return value;
}

export function text(value: unknown, name: string, fallback?: string): string {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== 'string' || value.trim() === '') fail(`${name} must be a non-empty string`);
  return value;
}

export function positive(value: unknown, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    fail(`${name} must be a positive whole number`);
  }
  return value;
}

export function flag(value: unknown, name: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') fail(`${name} must be true or false`);
  return value;
}

function injectionMode(value: unknown): InjectionMode {
  if (value === undefined) return 'cards';
  if (value === 'cards' || value === 'all' || value === 'off') return value;
  return fail('approvals.injection_check must be cards, all or off');
}

function waitSeconds(value: unknown): number {
  if (value === undefined) return 10;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 60) fail('approvals.injection_wait_seconds must be a number from 0 to 60');
  return value;
}

function strings(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string' && v !== '')) {
    fail(`${name} must be a list of strings`);
  }
  return value;
}

export function contextSettings(raw: Record<string, unknown>): ContextSettings {
  const window = positive(raw.window_tokens, 'context.window_tokens', DEFAULT_CONTEXT.window_tokens);
  // The thresholds keep the defaults' proportions of the window unless set.
  const scaled = (key: 'clear_after_tokens' | 'step_tokens'): number =>
    positive(raw[key], `context.${key}`, Math.round((window * DEFAULT_CONTEXT[key]) / DEFAULT_CONTEXT.window_tokens));
  const perToken = raw.bytes_per_token ?? DEFAULT_CONTEXT.bytes_per_token;
  if (typeof perToken !== 'number' || !Number.isFinite(perToken) || perToken < 1) fail('context.bytes_per_token must be a number of at least 1');
  return {
    window_tokens: window,
    reply_tokens: positive(raw.reply_tokens, 'context.reply_tokens', Math.min(DEFAULT_CONTEXT.reply_tokens, Math.floor(window / 4))),
    ...(raw.reply_tokens === undefined ? {} : { max_tokens: raw.reply_tokens as number }),
    clear_after_tokens: scaled('clear_after_tokens'),
    keep_results: positive(raw.keep_results, 'context.keep_results', DEFAULT_CONTEXT.keep_results),
    step_tokens: scaled('step_tokens'),
    bytes_per_token: perToken,
  };
}

const DISCLAIMER = "AI can make mistakes. Don't share passwords or secrets.";

/** A link the page shows: an https or http address, or a path on the portal. */
function link(value: unknown, key: 'support_url' | 'privacy_url', where = 'ui'): Partial<Record<typeof key, string>> {
  if (value === undefined) return {};
  // A browser reads a backslash as a slash, so "/\\host" would leave the portal; neither is allowed after the first slash.
  if (typeof value === 'string' && (/^https?:\/\/[^\s\\]+$/i.test(value) || /^\/(?![/\\])[^\s\\]*$/.test(value))) return { [key]: value };
  return fail(`${where}.${key} must be an http or https address, or a path starting with /`);
}

function theme(value: unknown, where = 'ui.theme', guarded = false): Theme {
  if (value === undefined) return {};
  if (!isRecord(value)) fail(`${where} must be a mapping`);
  const result: Theme = {};
  for (const [key, colour] of Object.entries(value)) {
    if (!THEME_KEYS.includes(key)) {
      unknown(`${where}.${key}`, guarded);
      continue;
    }
    if (typeof colour !== 'string' || !CSS_COLOUR.test(colour)) {
      fail(`${where}.${key} must be a CSS colour`);
    }
    result[key as keyof Theme] = colour;
  }
  return result;
}

const SERVER_NAME = /^[a-z][a-z0-9]{0,15}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const SERVER_KEYS = ['command', 'url', 'local_http', 'args', 'env', 'display', 'connect', 'charts', 'egress', 'prompt', 'instructions'];
/** The most of a server's prompt, in bytes. */
export const MAX_SERVER_PROMPT_BYTES = 8 * 1024;
/** The most of all servers' prompts together, in bytes, since each run carries them. */
export const MAX_SERVER_PROMPTS_BYTES = 16 * 1024;
const CONNECT_KEYS = ['kind', 'sign_in', 'check_args', 'check', 'url', 'note', 'pass_as', 'expect_user', 'required', 'oauth', 'suggest', 'description'];
/** The longest connect.description, which the model is given in suggest_connect's description. */
const MAX_CONNECT_DESCRIPTION = 200;
const OAUTH_KEYS = ['authorize_url', 'token_url', 'revoke_url', 'client_id', 'scopes', 'callback', 'redirect_uri', 'token', 'issuer', 'refresh', 'shared_session', 'resource'];
/** Variables a server always gets, which a credential may not take the place of. */
export const BASE_ENV = ['HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'LC_ALL', 'TZ'];
/** Variables that tell a loader or interpreter what code to run, which a user's token must never become. */
const LOADER_ENV = new RegExp(`^(${[
  'LD_\\w*', 'DYLD_\\w*', 'GIT_\\w*', 'BASH_FUNC_\\w*',
  'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS',
  'PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONHOME', 'PYTHONUSERBASE',
  'PERL5OPT', 'PERL5LIB', 'PERLLIB', 'RUBYOPT', 'RUBYLIB',
  'BASH_ENV', 'ENV', 'IFS', 'SHELLOPTS', 'BASHOPTS', 'PROMPT_COMMAND', 'PS4',
  'CLASSPATH', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS', 'JAVA_OPTIONS',
  'PHPRC', 'PHP_INI_SCAN_DIR', 'LUA_INIT', 'LUA_PATH', 'LUA_CPATH',
  'GCONV_PATH', 'LOCPATH', 'NLSPATH', 'GLIBC_TUNABLES',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'OPENSSL_CONF', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
].join('|')})$`);
/** What the Connect dialog told XDMoD users before a site could set its own note. */
const XDMOD_NOTE = 'XDMoD allows one API token per account, so a new one replaces any you use elsewhere, such as in Jupyter.';

/**
 * An https address, or, in development only, http to this host, for a test
 * provider. `browserLoopback` also allows http to this host outside
 * development, for the redirect_uri alone: it is where the browser goes back
 * to on its own machine, as for a portal at http://localhost (RFC 8252 8.3).
 */
function oauthUrl(value: unknown, where: string, browserLoopback = false): string {
  const raw = text(value, where);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    fail(`${where} must be a URL`);
  }
  if (parsed.protocol === 'https:' || ((reading.development || browserLoopback) && parsed.protocol === 'http:' && loopback(parsed.hostname))) return raw;
  fail(`${where} must be an https address`);
}

/**
 * oauth.resource: for a server at a url, its url unless set, or false for none,
 * or an address with the same origin; for a command server, an https address or
 * nothing.
 */
function resourceSetting(value: unknown, where: string, remoteUrl?: string): string | undefined {
  if (value === false) return undefined;
  if (remoteUrl === undefined) return value === undefined ? undefined : oauthUrl(value, where);
  if (value === undefined) return remoteUrl;
  const raw = text(value, where);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    fail(`${where} must be a URL`);
  }
  if (parsed.protocol !== 'https:' && !(reading.allowHttpConnect && parsed.protocol === 'http:')) fail(`${where} must be an https address`);
  if (parsed.origin !== new URL(remoteUrl).origin) fail(`${where} must have the same origin as the server's url`);
  return raw;
}

function oauthSettings(value: unknown, name: string, where: string, remoteUrl?: string): OAuth {
  if (!isRecord(value)) fail(`${where} must be a mapping`);
  for (const key of Object.keys(value)) {
    if (!OAUTH_KEYS.includes(key)) fail(`unknown setting ${where}.${key}`);
  }
  const callback = value.callback ?? 'portal';
  if (callback !== 'portal' && callback !== 'paste') fail(`${where}.callback must be portal or paste`);
  const redirect = oauthUrl(value.redirect_uri, `${where}.redirect_uri`, true);
  // The provider sends the browser back to this server's own callback route, and nowhere else.
  if (callback === 'portal' && !new URL(redirect).pathname.endsWith(`/api/connect/${name}/callback`)) {
    fail(`${where}.redirect_uri must end with /api/connect/${name}/callback, this server's callback`);
  }
  const scopes = strings(value.scopes, `${where}.scopes`);
  if (scopes.length === 0) fail(`${where}.scopes must list at least one scope`);
  // A space separates scopes, so one may hold spaces only inside [...], where
  // Globus lists a scope's dependent scopes, such as a collection's
  // data_access, and those may nest; no other whitespace anywhere.
  const outside = (scope: string): string => {
    let rest = scope;
    for (let inner = rest.replace(/\[[^[\]]*\]/g, ''); inner !== rest; inner = rest.replace(/\[[^[\]]*\]/g, '')) rest = inner;
    return rest;
  };
  if (scopes.some((scope) => /[^\S ]/.test(scope) || / /.test(outside(scope)))) fail(`${where}.scopes must not hold spaces outside [...] or other whitespace; list each scope`);
  const refresh = flag(value.refresh, `${where}.refresh`, false);
  if (scopes.includes('offline_access') && !refresh) fail(`${where}: offline_access asks for a refresh token, so it needs refresh: true`);
  const resource = resourceSetting(value.resource, `${where}.resource`, remoteUrl);
  return {
    authorize_url: oauthUrl(value.authorize_url, `${where}.authorize_url`),
    token_url: oauthUrl(value.token_url, `${where}.token_url`),
    ...(value.revoke_url === undefined ? {} : { revoke_url: oauthUrl(value.revoke_url, `${where}.revoke_url`) }),
    client_id: text(value.client_id, `${where}.client_id`),
    scopes,
    callback,
    redirect_uri: redirect,
    ...(value.token === undefined ? {} : { token: text(value.token, `${where}.token`) }),
    ...(value.issuer === undefined ? {} : { issuer: text(value.issuer, `${where}.issuer`) }),
    ...(resource === undefined ? {} : { resource }),
    refresh,
    shared_session: flag(value.shared_session, `${where}.shared_session`, false),
  };
}

/** connect.suggest and connect.description, which every kind of sign-in takes. */
function suggesting(value: Record<string, unknown>, where: string): Pick<Connect, 'suggest' | 'description'> {
  if (value.description !== undefined && typeof value.description !== 'string') fail(`${where}.description must be text`);
  const description = typeof value.description === 'string' ? value.description.trim() : '';
  if (description.length > MAX_CONNECT_DESCRIPTION) fail(`${where}.description is over ${MAX_CONNECT_DESCRIPTION} characters`);
  return { suggest: flag(value.suggest, `${where}.suggest`, true), ...(description ? { description } : {}) };
}

function connect(value: unknown, where: string, name: string, remoteUrl?: string): NonNullable<ToolServer['connect']> {
  if (!isRecord(value)) fail(`${where} must be a mapping`);
  for (const key of Object.keys(value)) {
    if (!CONNECT_KEYS.includes(key)) fail(`unknown setting ${where}.${key}`);
  }
  const suggestion = suggesting(value, where);
  // kind and check_args are the first release's names, xdmod its name for a
  // pasted token; that form still needs its check and reads it on stdin.
  const legacy = value.kind !== undefined;
  if (legacy && value.sign_in !== undefined) fail(`${where}: use sign_in, not kind`);
  if (legacy && value.kind !== 'token' && value.kind !== 'xdmod') fail(`${where}.kind must be token`);
  if (!legacy && value.sign_in !== 'token' && value.sign_in !== 'oauth') fail(`${where}.sign_in must be token or oauth`);
  if (remoteUrl !== undefined) {
    // A server at a url takes the user's token as a bearer header, from a sign-in only.
    if (value.sign_in !== 'oauth') fail(`${where}: a server at a url needs sign_in: oauth`);
    for (const key of ['pass_as', 'check']) {
      if (value[key] !== undefined) fail(`${where}.${key} is for a server run by command, not one at a url`);
    }
    if (!/^https:/i.test(remoteUrl) && !reading.allowHttpConnect) fail(`${where}: a server at a url with connect needs an https url`);
  }
  if (value.sign_in === 'oauth') {
    for (const key of ['url', 'check', 'check_args', 'expect_user']) {
      if (value[key] !== undefined) fail(`${where}.${key} is for a pasted token, not an oauth sign-in`);
    }
    if (value.note !== undefined && typeof value.note !== 'string') fail(`${where}.note must be text`);
    const note = typeof value.note === 'string' ? value.note.trim() : undefined;
    const oauth = oauthSettings(value.oauth, name, `${where}.oauth`, remoteUrl);
    if (remoteUrl !== undefined && oauth.token !== undefined) fail(`${where}.oauth.token is for a server run by command, not one at a url`);
    const passAs = passing(value.pass_as, `${where}.pass_as`);
    // The file names the user's identity, which comes from the ID token.
    if ('file' in passAs && !oauth.scopes.includes('openid')) fail(`${where}.pass_as file needs the openid scope, for the user's identity`);
    // Without token, the file would hold the provider's main token, Globus Auth's, not the service's.
    if ('file' in passAs && oauth.token === undefined) fail(`${where}.pass_as file needs oauth.token, the resource server whose token the file holds`);
    return {
      sign_in: 'oauth',
      oauth,
      pass_as: passAs,
      check_stdin: false,
      expect_user: false,
      required: flag(value.required, `${where}.required`, false),
      ...(note ? { note } : {}),
      ...suggestion,
    };
  }
  if (value.oauth !== undefined) fail(`${where}.oauth is for sign_in: oauth`);
  if (value.check_args !== undefined && value.check !== undefined) fail(`${where}: use check, not check_args`);
  const checkStdin = value.check_args !== undefined || legacy;
  const checkArgs = value.check !== undefined || value.check_args !== undefined || legacy
    ? strings(value.check ?? value.check_args, `${where}.${value.check !== undefined ? 'check' : 'check_args'}`)
    : undefined;
  if (checkArgs !== undefined && checkArgs.length === 0) fail(`${where}.${value.check !== undefined ? 'check' : 'check_args'} must be a non-empty list of strings`);
  const passAs = passing(value.pass_as, `${where}.pass_as`);
  if ('file' in passAs) fail(`${where}.pass_as file is for sign_in: oauth`);
  if (checkStdin && 'env' in passAs) fail(`${where}: check_args reads the token on standard input; use check with pass_as env`);
  const address = text(value.url, `${where}.url`);
  if (!/^https:\/\/[^\s\\]+$/i.test(address)) fail(`${where}.url must be an https address`);
  // An empty note shows none, even for the xdmod kind's default.
  if (value.note !== undefined && typeof value.note !== 'string') fail(`${where}.note must be text`);
  const note = value.note === undefined ? (value.kind === 'xdmod' ? XDMOD_NOTE : undefined) : value.note.trim();
  return {
    sign_in: 'token',
    url: address,
    pass_as: passAs,
    ...(checkArgs ? { check: checkArgs } : {}),
    check_stdin: checkStdin,
    expect_user: flag(value.expect_user, `${where}.expect_user`, true),
    required: flag(value.required, `${where}.required`, false),
    ...(note ? { note } : {}),
    ...suggestion,
  };
}

function passing(value: unknown, where: string): PassAs {
  if (value === undefined || value === 'fd') return { fd: true };
  const file = isRecord(value) && value.file !== undefined;
  const keys = isRecord(value) ? Object.keys(value).sort().join(',') : '';
  if (!isRecord(value) || (file ? keys !== 'file,format' : keys !== 'env') || typeof (file ? value.file : value.env) !== 'string') {
    fail(`${where} must be fd, a mapping with env: NAME, or a mapping with file: NAME and format: globus`);
  }
  if (file && value.format !== 'globus') fail(`${where}.format must be globus`);
  const name = (file ? value.file : value.env) as string;
  const key = file ? 'file' : 'env';
  if (!ENV_NAME.test(name) || name.startsWith('OOD_API_') || BASE_ENV.includes(name) || LOADER_ENV.test(name)) {
    fail(`${where}.${key} must be an environment variable name, not one a server always gets, not one that tells a program what to load, and not start with OOD_API_ (${name})`);
  }
  return file ? { file: name, format: 'globus' } : { env: name };
}

function charts(value: unknown, where: string): NonNullable<ToolServer['charts']> {
  if (!isRecord(value)) fail(`${where} must be a mapping`);
  for (const key of Object.keys(value)) {
    if (key !== 'origin') fail(`unknown setting ${where}.${key}`);
  }
  const origin = text(value.origin, `${where}.origin`);
  let parsed: URL | undefined;
  try {
    parsed = new URL(origin);
  } catch {
    // Left undefined, and refused below.
  }
  if (parsed?.protocol !== 'https:') fail(`${where}.origin must be an https URL`);
  return { origin: parsed.origin };
}

function servers(value: unknown): Record<string, ToolServer> {
  if (value === undefined) return {};
  if (!isRecord(value)) fail('servers must be a mapping');
  const result: Record<string, ToolServer> = {};
  for (const [name, entry] of Object.entries(value)) result[name] = server(name, entry, `servers.${name}`);
  const prompts = Object.values(result).reduce((total, entry) => total + Buffer.byteLength(entry.prompt ?? ''), 0);
  if (prompts > MAX_SERVER_PROMPTS_BYTES) fail(`the servers' prompts come to over ${MAX_SERVER_PROMPTS_BYTES} bytes together`);
  return result;
}

/** One entry of servers. */
function server(name: string, entry: unknown, where: string): ToolServer {
  if (!SERVER_NAME.test(name) || name === 'ood') {
    fail(`${where}: a server name is lowercase letters and digits, at most 16 characters, and not ood`);
  }
  if (!isRecord(entry)) fail(`${where} must be a mapping`);
  for (const key of Object.keys(entry)) {
    if (!SERVER_KEYS.includes(key)) fail(`unknown setting ${where}.${key}`);
  }
  // A server is a command on this host, or one reached at a url.
  const remote = entry.url !== undefined;
  if (remote) {
    if (entry.command !== undefined) fail(`${where}: a server has a command or a url, not both`);
    for (const key of ['args', 'env']) {
      if (entry[key] !== undefined) fail(`${where}.${key} is for a server run by command, not one at a url`);
    }
  } else if (entry.local_http !== undefined) fail(`${where}.local_http is for a server at a url`);
  // Kept as written: a trailing slash can be part of the address, and redirects are not followed.
  const address = remote ? url(entry.url, `${where}.url`, flag(entry.local_http, `${where}.local_http`, false) || reading.development, `${where}.local_http`, true) : undefined;
  if (address !== undefined && new URL(address).username + new URL(address).password !== '') fail(`${where}.url must not hold a user name or password`);
  const command = remote ? undefined : text(entry.command, `${where}.command`);
  if (command !== undefined && !isAbsolute(command)) fail(`${where}.command must be an absolute path`);
  const env = strings(entry.env, `${where}.env`);
  for (const variable of env) {
    if (!ENV_NAME.test(variable) || variable.startsWith('OOD_API_')) {
      fail(`${where}.env names must be environment variable names and not start with OOD_API_ (${variable})`);
    }
  }
  const prompt = entry.prompt === undefined ? undefined : text(entry.prompt, `${where}.prompt`).trim();
  const connecting = entry.connect === undefined ? undefined : connect(entry.connect, `${where}.connect`, name, address);
  const credentialEnv = connecting && ('env' in connecting.pass_as ? connecting.pass_as.env : 'file' in connecting.pass_as ? connecting.pass_as.file : undefined);
  if (credentialEnv !== undefined && env.includes(credentialEnv)) {
    fail(`${where}.env passes ${credentialEnv} through, which connect.pass_as sets to the user's credential`);
  }
  if (prompt !== undefined && Buffer.byteLength(prompt) > MAX_SERVER_PROMPT_BYTES) fail(`${where}.prompt is over ${MAX_SERVER_PROMPT_BYTES} bytes`);
  return {
    ...(command === undefined ? {} : { command }),
    ...(address === undefined ? {} : { url: address }),
    args: strings(entry.args, `${where}.args`),
    env,
    display: text(entry.display, `${where}.display`),
    ...(connecting ? { connect: connecting } : {}),
    ...(entry.charts === undefined ? {} : { charts: charts(entry.charts, `${where}.charts`) }),
    ...(entry.egress === undefined ? {} : { egress: flag(entry.egress, `${where}.egress`, false) }),
    ...(prompt === undefined ? {} : { prompt }),
    ...(entry.instructions === undefined ? {} : { instructions: flag(entry.instructions, `${where}.instructions`, true) }),
  };
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

function hostName(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !NAME.test(value)) fail('storage.host_name must be a short host name');
  return value;
}

export function url(value: unknown, name: string, anyPort: boolean, flagName = 'model.local_http', exact = false): string {
  const raw = text(value, name);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    fail(`${name} must be a URL`);
  }
  // Plain http is allowed only to this host, where nothing crosses the
  // network, and only on a port below 1024, which only root can listen on.
  // model.local_http, or development, allows any port on this host.
  const port = parsed.port === '' ? 80 : Number(parsed.port);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback(parsed.hostname) && (port < 1024 || anyPort))) {
    fail(`${name} must be an https address, or http to this host (localhost, 127.x.x.x or [::1]) on a port below 1024, or to 127.x.x.x or [::1] on any port with ${flagName}: true`);
  }
  // localhost may be ::1 as well as 127.0.0.1, and a service listening on one
  // alone leaves the other free on a port any user may take; outside
  // development, where every user is one, the address names one of them.
  if (parsed.protocol === 'http:' && parsed.hostname === 'localhost' && port >= 1024 && !reading.development) {
    fail(`${name} must name 127.0.0.1 or [::1], not localhost, on a port of 1024 or above`);
  }
  return exact ? raw : raw.replace(/\/+$/, '');
}

/** Where key files live: ood-api's file tools refuse everything under it. */
const KEY_DIR = '~/.config/ondemand/';

export function keyFile(value: unknown, name: string): string {
  const path = text(value, name);
  if (!path.startsWith(KEY_DIR) || path.split('/').includes('..')) fail(`${name} must be a path under ${KEY_DIR}`);
  return path;
}

function promptFile(value: unknown): string {
  const path = text(value, 'prompt.file');
  if (!isAbsolute(path)) fail('prompt.file must be an absolute path');
  return path;
}

function loopback(host: string): boolean {
  return host === 'localhost' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);
}

/**
 * Checks a parsed settings document and returns the settings it describes.
 * `development` allows plain http to this host on any port, as
 * model.local_http does.
 */
/** A prefixed entry must name a configured server. */
function toolEntries(settings: Settings, entries: string[], where: string): void {
  for (const entry of entries) {
    if (entry.includes('__') && !Object.keys(settings.servers).some((name) => entry.startsWith(`${name}__`))) {
      fail(`${where} entry ${entry} does not start with a configured server name and __`);
    }
  }
}

// An Open OnDemand profile name, as ood-agent accepts one.
export const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PROFILE_KEYS = ['ui', 'prompt', 'tools', 'servers_off', 'approvals', 'limits'];
const STRICTNESS: Record<InjectionMode, number> = { off: 0, cards: 1, all: 2 };

/**
 * The profiles block. Every profile is checked here, so a mistake in one
 * turns the app off at start rather than when a user first picks it. An
 * unknown key in a profile always turns the app off, since it could be a
 * restriction the site meant to set.
 */
function profiles(value: unknown, base: Settings): Record<string, Profile> {
  if (value === undefined) return {};
  if (!isRecord(value)) fail('profiles must be a mapping');
  const result: Record<string, Profile> = {};
  for (const [name, entry] of Object.entries(value)) {
    const where = `profiles.${name}`;
    if (!PROFILE_NAME.test(name)) fail(`${where}: a profile name is letters, digits, ., _ and -, at most 64 characters`);
    if (entry === null || entry === undefined) {
      result[name] = {};
      continue;
    }
    if (!isRecord(entry)) fail(`${where} must be a mapping`);
    for (const key of Object.keys(entry)) {
      if (!PROFILE_KEYS.includes(key)) fail(`unknown setting ${where}.${key}`);
    }
    const profile: Profile = {};
    const sub = (key: string, known: readonly string[]): Record<string, unknown> => {
      const v = entry[key];
      if (v === undefined) return {};
      if (!isRecord(v)) fail(`${where}.${key} must be a mapping`);
      for (const k of Object.keys(v)) if (!known.includes(k)) fail(`unknown setting ${where}.${key}.${k}`);
      return v;
    };
    const ui = sub('ui', KNOWN.ui!);
    if (Object.keys(ui).length > 0) {
      const ui2: Partial<Settings['ui']> = {};
      if (ui.name !== undefined) ui2.name = text(ui.name, `${where}.ui.name`);
      if (ui.welcome !== undefined) ui2.welcome = text(ui.welcome, `${where}.ui.welcome`);
      if (ui.starters !== undefined) ui2.starters = strings(ui.starters, `${where}.ui.starters`);
      if (ui.theme !== undefined) ui2.theme = theme(ui.theme, `${where}.ui.theme`, true);
      if (ui.disclaimer !== undefined) ui2.disclaimer = typeof ui.disclaimer === 'string' ? ui.disclaimer.trim() : fail(`${where}.ui.disclaimer must be text`);
      Object.assign(ui2, link(ui.support_url, 'support_url', `${where}.ui`), link(ui.privacy_url, 'privacy_url', `${where}.ui`));
      profile.ui = ui2;
    }
    const prompt = sub('prompt', KNOWN.prompt!);
    if (prompt.file !== undefined) profile.prompt = { file: promptFile(prompt.file) };
    // A profile may only narrow, so it cannot vouch for reads.
    const tools = sub('tools', ['writes', 'off']);
    if (Object.keys(tools).length > 0) {
      profile.tools = {
        ...(tools.writes === undefined ? {} : { writes: strings(tools.writes, `${where}.tools.writes`) }),
        ...(tools.off === undefined ? {} : { off: strings(tools.off, `${where}.tools.off`) }),
      };
      toolEntries(base, profile.tools.writes ?? [], `${where}.tools.writes`);
      toolEntries(base, profile.tools.off ?? [], `${where}.tools.off`);
    }
    if (entry.servers_off !== undefined) {
      const off = strings(entry.servers_off, `${where}.servers_off`);
      for (const server of off) if (!Object.hasOwn(base.servers, server)) fail(`${where}.servers_off names ${server}, which is not a configured server`);
      profile.servers_off = off;
    }
    const approvals = sub('approvals', ['injection_check']);
    if (approvals.injection_check !== undefined) {
      const mode = injectionMode(approvals.injection_check);
      if (STRICTNESS[mode] < STRICTNESS[base.approvals.injection_check]) {
        fail(`${where}.approvals.injection_check may only be at least as strict as the top level's, ${base.approvals.injection_check}`);
      }
      profile.injection_check = mode;
    }
    const limits = sub('limits', Object.keys(DEFAULT_LIMITS));
    if (Object.keys(limits).length > 0) {
      const lowered: Partial<Limits> = {};
      for (const [key, v] of Object.entries(limits)) {
        const k = key as keyof Limits;
        const n = positive(v, `${where}.limits.${key}`, base.limits[k]);
        if (n > base.limits[k]) fail(`${where}.limits.${key} may only be at most the top level's, ${base.limits[k]}`);
        lowered[k] = n;
      }
      profile.limits = lowered;
    }
    result[name] = profile;
    const effective = forProfile({ ...base, profiles: result }, name);
    if (effective.limits.write_seconds >= effective.limits.turn_seconds) {
      fail(`${where}: limits.write_seconds must be less than limits.turn_seconds`);
    }
  }
  return result;
}

/**
 * The settings for a user in an Open OnDemand profile. A name the settings
 * do not define, or none, gives the top-level settings.
 */
export function forProfile(settings: Settings, name: string | undefined): Settings {
  const profile = name !== undefined && Object.hasOwn(settings.profiles, name) ? settings.profiles[name]! : undefined;
  if (!profile) return settings;
  const off = new Set(profile.servers_off ?? []);
  return {
    ...settings,
    tools: {
      writes: [...new Set([...settings.tools.writes, ...(profile.tools?.writes ?? [])])],
      off: [...new Set([...settings.tools.off, ...(profile.tools?.off ?? [])])],
      reads: settings.tools.reads.filter((entry) => !(profile.tools?.writes ?? []).some((write) => listedAsWrite(entry, [write]))),
    },
    servers: Object.fromEntries(Object.entries(settings.servers).filter(([server]) => !off.has(server))),
    approvals: { ...settings.approvals, ...(profile.injection_check ? { injection_check: profile.injection_check } : {}) },
    limits: { ...settings.limits, ...profile.limits },
    ui: { ...settings.ui, ...profile.ui },
    prompt: profile.prompt ?? settings.prompt,
  };
}

export function interpret(
  raw: unknown,
  development = process.env.OOD_AGENT_ENV === 'development',
  /** allowHttpConnect is for tests: it lets a server at an http url have connect. No runtime path sets it. */
  options: { allowHttpConnect?: boolean } = {},
): Loaded {
  try {
    if (!isRecord(raw)) fail('settings must be a mapping');
    reading = { strict: flag(raw.strict, 'strict', false), warnings: [], development, allowHttpConnect: options.allowHttpConnect === true };
    // An unknown top-level key could be a misspelled section, so it is fatal.
    for (const key of Object.keys(raw)) {
      if (!(key in KNOWN)) fail(`unknown setting ${key}`);
    }
    if (raw.enabled !== true) {
      return { ok: false, reason: raw.enabled === undefined ? 'enabled is not set' : 'enabled is not true' };
    }

    // A site has one model, or a catalog of them with who may use which.
    const catalogued = raw.models !== undefined;
    if (catalogued && raw.model !== undefined) fail('use either model or models, not both');
    if (!catalogued && raw.model_access !== undefined) fail('model_access is only for models');
    const model = catalogued ? {} : section(raw, 'model');
    const oodApi = section(raw, 'ood_api');
    const tools = section(raw, 'tools');
    const limits = section(raw, 'limits');
    const context = section(raw, 'context');
    const approvals = section(raw, 'approvals');
    const ui = section(raw, 'ui');
    const prompt = section(raw, 'prompt');
    const storage = section(raw, 'storage');
    const host = hostName(storage.host_name);
    const localHttp = flag(model.local_http, 'model.local_http', false);
    if (catalogued) {
      // Each entry has its own check and its own sizes, so one value here could not fit them all.
      for (const key of ['injection_model', 'injection_base_url', 'injection_api_key_file']) {
        if (approvals[key] !== undefined) fail(`approvals.${key} cannot be set with models; set check on each model`);
      }
      for (const key of ['window_tokens', 'reply_tokens', 'clear_after_tokens', 'step_tokens']) {
        if (context[key] !== undefined) fail(`context.${key} cannot be set with models; it follows from each model's window_tokens`);
      }
    }
    const contexts = contextSettings(context);

    const settings: Settings = {
      source: catalogued
        ? { kind: 'catalog', catalog: parseCatalog(raw.models, raw.model_access, { keep_results: contexts.keep_results, bytes_per_token: contexts.bytes_per_token }, development) }
        : {
            kind: 'single',
            model: {
              base_url: url(model.base_url, 'model.base_url', localHttp || development),
              name: text(model.name, 'model.name'),
              ...(model.api_key_file === undefined ? {} : { api_key_file: keyFile(model.api_key_file, 'model.api_key_file') }),
              ...(localHttp ? { local_http: true } : {}),
            },
          },
      ood_api: { command: text(oodApi.command, 'ood_api.command', DEFAULT_HELPER) },
      tools: { writes: strings(tools.writes, 'tools.writes'), off: strings(tools.off, 'tools.off'), reads: strings(tools.reads, 'tools.reads') },
      servers: servers(raw.servers),
      limits: Object.fromEntries(
        Object.entries(DEFAULT_LIMITS).map(([key, fallback]) => [key, positive(limits[key], `limits.${key}`, fallback)]),
      ) as unknown as Limits,
      context: contexts,
      approvals: {
        expire_minutes: positive(approvals.expire_minutes, 'approvals.expire_minutes', 30),
        injection_check: injectionMode(approvals.injection_check),
        injection_wait_seconds: waitSeconds(approvals.injection_wait_seconds),
        ...(approvals.injection_model === undefined ? {} : { injection_model: text(approvals.injection_model, 'approvals.injection_model') }),
        ...(approvals.injection_base_url === undefined ? {} : { injection_base_url: url(approvals.injection_base_url, 'approvals.injection_base_url', localHttp || development) }),
        ...(approvals.injection_api_key_file === undefined ? {} : { injection_api_key_file: keyFile(approvals.injection_api_key_file, 'approvals.injection_api_key_file') }),
      },
      ui: {
        name: text(ui.name, 'ui.name', 'Assistant'),
        welcome: text(ui.welcome, 'ui.welcome', 'Ask about your jobs and files.'),
        starters: strings(ui.starters, 'ui.starters'),
        theme: theme(ui.theme),
        // The ACCESS client's wording. An empty string shows none.
        disclaimer: ui.disclaimer === undefined ? DISCLAIMER : typeof ui.disclaimer === 'string' ? ui.disclaimer.trim() : fail('ui.disclaimer must be text'),
        ...link(ui.support_url, 'support_url'),
        ...link(ui.privacy_url, 'privacy_url'),
      },
      prompt: prompt.file === undefined ? {} : { file: promptFile(prompt.file) },
      storage: host === undefined ? {} : { host_name: host },
      profiles: {},
    };
    if (settings.source.kind === 'single' && localHttp && ![settings.source.model.base_url, settings.approvals.injection_base_url].some((address) => address !== undefined && /^http:/i.test(address))) {
      fail('model.local_http is only for an http address on this host in model.base_url or approvals.injection_base_url');
    }
    if (settings.approvals.injection_base_url !== undefined && settings.approvals.injection_model === undefined) {
      fail('approvals.injection_model must name the check model when approvals.injection_base_url is set');
    }
    if (settings.approvals.injection_api_key_file !== undefined && settings.approvals.injection_base_url === undefined) {
      fail('approvals.injection_api_key_file is only for approvals.injection_base_url');
    }
    if (!isAbsolute(settings.ood_api.command)) fail('ood_api.command must be an absolute path');
    toolEntries(settings, settings.tools.writes, 'tools.writes');
    toolEntries(settings, settings.tools.off, 'tools.off');
    toolEntries(settings, settings.tools.reads, 'tools.reads');
    for (const entry of settings.tools.reads) {
      if (listedAsWrite(entry, settings.tools.writes)) fail(`tools.reads and tools.writes both name ${entry}`);
    }
    if (settings.limits.write_seconds >= settings.limits.turn_seconds) {
      fail('limits.write_seconds must be less than limits.turn_seconds');
    }
    const room = settings.context.window_tokens - settings.context.reply_tokens;
    if (room <= 0) fail('context.reply_tokens must be less than context.window_tokens');
    if (settings.context.clear_after_tokens >= room) {
      fail('context.clear_after_tokens must be less than context.window_tokens minus context.reply_tokens');
    }
    if (settings.context.step_tokens >= room) {
      fail('context.step_tokens must be less than context.window_tokens minus context.reply_tokens');
    }
    settings.profiles = profiles(raw.profiles, settings);
    return { ok: true, settings, warnings: reading.warnings };
  } catch (error) {
    if (error instanceof Invalid) return { ok: false, reason: error.message };
    throw error;
  }
}

/** Outside development, the settings and the site prompt must be root's. */
function rootOwnedRequired(): boolean {
  return process.env.OOD_AGENT_ENV !== 'development' && process.env.OOD_AGENT_ENV !== 'test';
}

/** The most of the site prompt that is read. */
export const MAX_SITE_PROMPT_BYTES = 32 * 1024;

/**
 * Reads the site prompt, prompt.file. Like the settings file, outside
 * development it must be owned by root and writable by nobody else, since it
 * instructs the model. At most the first 32 KiB are read.
 */
export function readSitePrompt(path: string, requireRootOwned = rootOwnedRequired()): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error('it is not a file');
    if (requireRootOwned && (info.uid !== 0 || (info.mode & 0o022) !== 0)) {
      throw new Error('it must be owned by root and writable only by root');
    }
    const buffer = Buffer.alloc(MAX_SITE_PROMPT_BYTES);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length === buffer.length && readSync(fd, Buffer.alloc(1), 0, 1, null) > 0) {
      process.stderr.write(`ood-agent: the site prompt ${path} is over ${MAX_SITE_PROMPT_BYTES} bytes; the first ${MAX_SITE_PROMPT_BYTES} are used\n`);
    }
    // A character cut at the limit is dropped rather than shown as U+FFFD.
    return new TextDecoder().decode(buffer.subarray(0, length)).replace(/\uFFFD$/, '').trim();
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads the settings file. Outside development it must be owned by root and
 * writable by nobody else, since it decides what the agent may do.
 */
export function loadSettings(
  path = process.env.OOD_AGENT_CONFIG ?? DEFAULT_SETTINGS_PATH,
  requireRootOwned = rootOwnedRequired(),
): Loaded {
  let body: string;
  try {
    const info = statSync(path);
    if (requireRootOwned && (info.uid !== 0 || (info.mode & 0o022) !== 0)) {
      return { ok: false, reason: `${path} must be owned by root and writable only by root` };
    }
    body = readFileSync(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === 'ENOENT' ? `${path} does not exist` : `${path} cannot be read (${code})` };
  }
  let raw: unknown;
  try {
    raw = parse(body);
  } catch {
    return { ok: false, reason: `${path} is not valid YAML` };
  }
  return interpret(raw);
}

/** Expands a leading ~ against the user's home directory. */
export function expandHome(path: string, home = homedir()): string {
  if (path === '~') return home;
  if (path.startsWith('~/')) return join(home, path.slice(2));
  return path;
}

/**
 * Reads the model key. It must be a regular file under ~/.config/ondemand,
 * reached with no symbolic link below the home directory, owned by the user
 * and readable by nobody else. Returns undefined when no key file is
 * configured.
 */
export function readModelKey(settings: Settings, home = homedir()): string | undefined {
  return readKeyFile(singleModel(settings).api_key_file, home);
}

/** The model: block's model, for what works with one model only, such as the eval tools. */
export function singleModel(settings: Settings): SingleModel {
  if (settings.source.kind !== 'single') throw new Error('the eval tools need a single model: block');
  return settings.source.model;
}

/** The key for the check's own endpoint, under the same rules. */
export function readCheckKey(settings: Settings, home = homedir()): string | undefined {
  return readKeyFile(settings.approvals.injection_api_key_file, home);
}

function within(path: string, dir: string): boolean {
  const inside = relative(dir, path);
  return inside !== '' && !inside.startsWith('..') && !isAbsolute(inside);
}

export function readKeyFile(configured: string | undefined, home: string): string | undefined {
  if (configured === undefined) return undefined;
  const base = join(home, '.config', 'ondemand');
  const path = resolve(expandHome(configured, home));
  if (!within(path, base)) throw new Error('the model key must be under ~/.config/ondemand');
  // Every step from the home directory to the key is checked, so the key read
  // is the file at that path and not one a link points to.
  let step = home;
  for (const part of relative(home, path).split(sep)) {
    step = join(step, part);
    if (lstatSync(step).isSymbolicLink()) throw new Error('the model key and the directories above it, up to your home directory, must not be symbolic links');
  }
  if (!within(realpathSync(path), realpathSync(base))) throw new Error('the model key must be under ~/.config/ondemand');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error('the model key must be a file');
    if ((info.mode & 0o077) !== 0) throw new Error('the model key file must be readable only by you');
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
      throw new Error('the model key file must be owned by you');
    }
    return readFileSync(fd, 'utf8').trim();
  } finally {
    closeSync(fd);
  }
}
