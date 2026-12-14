// Connect by signing in with an OAuth provider: the authorization code flow
// with PKCE (RFC 7636) for a public client, which has no secret, so every
// user's server may hold its settings. Codes, verifiers, states and tokens are
// kept in memory only and never logged.
import { createHash, randomBytes } from 'node:crypto';
import { scrub } from './tools/scrub.js';
import type { Connections, Credential } from './connect.js';
import type { OAuth } from './settings.js';

/** How long a sign-in may take, from opening the provider's page to coming back. */
export const ATTEMPT_MS = 10 * 60 * 1000;
/** The most of a token endpoint's answer read. */
const MAX_ANSWER_BYTES = 64 * 1024;
const FETCH_MS = 15_000;
/** How long a renewed token whose answer gave no lifetime is taken to last. */
const RENEWED_WITHOUT_LIFETIME_MS = 5 * 60 * 1000;
/** After a renewal fails for a reason that may pass, how long until the next try, so child starts do not each wait on a provider that is down. */
const RETRY_RENEWAL_MS = 60 * 1000;
/** The name of a provider's main token when it does not name its resource server. */
export const MAIN = 'main';

/** A sign-in under way, from start until the provider sends the user back. */
export interface Attempt {
  server: string;
  profile?: string;
  verifier: string;
  redirectUri: string;
  createdAt: number;
  /** The connection's generation when the sign-in began; a connect or disconnect since then wins over it. */
  generation: number;
}

/** A refusal or failure to show the user; its text never holds a code, state or token. */
export class SignInError extends Error {
  constructor(
    message: string,
    /** The provider refused the grant itself (invalid_grant) or the client (invalid_client), so it will not work again. */
    readonly invalidGrant = false,
  ) {
    super(message);
  }
}

const base64url = (bytes: Buffer): string => bytes.toString('base64url');

/** The sign-ins under way, keyed by their state. */
export class SignIns {
  readonly #pending = new Map<string, Attempt>();

  /**
   * Begins a sign-in for a server, replacing any other under way for it, and
   * returns the provider's page to open. A profile can only leave a server
   * out, never change its sign-in, so the profile is kept for the callback only.
   */
  start(server: string, profile: string | undefined, oauth: OAuth, now = Date.now(), generation = 0): string {
    this.drop(server);
    this.#expire(now);
    const state = base64url(randomBytes(32));
    const verifier = base64url(randomBytes(32));
    this.#pending.set(state, { server, ...(profile === undefined ? {} : { profile }), verifier, redirectUri: oauth.redirect_uri, createdAt: now, generation });
    const url = new URL(oauth.authorize_url);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', oauth.client_id);
    url.searchParams.set('redirect_uri', oauth.redirect_uri);
    url.searchParams.set('scope', oauth.scopes.join(' '));
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', base64url(createHash('sha256').update(verifier).digest()));
    url.searchParams.set('code_challenge_method', 'S256');
    // How Globus and Google are asked for a refresh token; OIDC providers
    // that want the offline_access scope instead get it from the site's scopes.
    if (oauth.refresh) url.searchParams.set('access_type', 'offline');
    if (oauth.resource !== undefined) url.searchParams.set('resource', oauth.resource);
    return url.toString();
  }

  /** The attempt a state names, if it is for this server and not expired; it is used up only then. */
  take(state: string, server: string, now = Date.now()): Attempt | undefined {
    this.#expire(now);
    const attempt = this.#pending.get(state);
    if (!attempt || attempt.server !== server) return undefined;
    this.#pending.delete(state);
    return attempt;
  }

  /** Whether a sign-in is under way for the server, so the page can wait for it. */
  pending(server: string, now = Date.now()): boolean {
    this.#expire(now);
    return [...this.#pending.values()].some((attempt) => attempt.server === server);
  }

  /** Drops the server's sign-ins under way, as a disconnect does, so a late one does not connect again. */
  drop(server: string): void {
    for (const [state, attempt] of this.#pending) if (attempt.server === server) this.#pending.delete(state);
  }

  #expire(now: number): void {
    for (const [state, attempt] of this.#pending) if (now - attempt.createdAt > ATTEMPT_MS) this.#pending.delete(state);
  }

  toJSON(): Record<string, never> {
    return {};
  }
}

/** POSTs a form to a provider endpoint and reads its JSON answer, with no redirects, a timeout and a size cap. */
async function post(url: string, form: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  const signal = AbortSignal.timeout(FETCH_MS);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(form).toString(),
      redirect: 'error',
      signal,
    });
  } catch (error) {
    throw new SignInError(`the provider could not be reached (${(error as Error).name === 'TimeoutError' ? 'it took too long' : 'no answer'})`);
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_ANSWER_BYTES) {
        await reader.cancel();
        throw new SignInError('the provider sent too long an answer');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof SignInError) throw error;
    throw new SignInError('the provider\'s answer was cut off');
  }
  let body: unknown = {};
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    body = {};
  }
  return { status: response.status, body: typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {} };
}

/** The provider's reason for a refusal, short and plain, for the page only, with anything secret it echoed taken out. */
function refusal(body: Record<string, unknown>, status: number, secrets: string[]): SignInError {
  const clean = (text: string): string => secrets.reduce((out, secret) => (secret ? scrub(out, secret) : out), text).replace(/[^\x20-\x7e]/g, ' ');
  const code = typeof body.error === 'string' ? clean(body.error.slice(0, 64)) : `HTTP ${status}`;
  const description = typeof body.error_description === 'string' ? `: ${clean(body.error_description).slice(0, 200)}` : '';
  return new SignInError(`the provider refused (${code}${description})`, body.error === 'invalid_grant' || body.error === 'invalid_client');
}

/** An id_token's claims, decoded only: it came straight from the token endpoint. */
function claimsOf(idToken: unknown): Record<string, unknown> | undefined {
  if (typeof idToken !== 'string') return undefined;
  const payload = idToken.split('.')[1];
  if (!payload) return undefined;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof claims === 'object' && claims !== null && !Array.isArray(claims) ? (claims as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Who signed in, for display. */
function accountOf(claims: Record<string, unknown> | undefined): string | undefined {
  const name = [claims?.preferred_username, claims?.email, claims?.sub].find((value): value is string => typeof value === 'string' && value !== '');
  return name?.replace(/[^\x20-\x7e]/g, '').slice(0, 120);
}

type Tokens = Credential['tokens'];

/** One token from a token endpoint's answer, under its resource server's name. */
function tokenOf(entry: Record<string, unknown>, now: number): [string, Tokens[string]] | undefined {
  if (typeof entry.access_token !== 'string' || entry.access_token === '') return undefined;
  const name = typeof entry.resource_server === 'string' && entry.resource_server !== '' ? entry.resource_server : MAIN;
  const seconds = typeof entry.expires_in === 'number' && entry.expires_in > 0 ? entry.expires_in : undefined;
  return [name, {
    secret: entry.access_token,
    ...(seconds === undefined ? {} : { expiresAt: now + seconds * 1000 }),
    ...(typeof entry.refresh_token === 'string' && entry.refresh_token !== '' ? { refresh: entry.refresh_token } : {}),
    ...(typeof entry.scope === 'string' && entry.scope !== '' ? { scope: entry.scope } : {}),
  }];
}

/** Every token in an answer: the main one and, from Globus, other_tokens. */
function tokensOf(body: Record<string, unknown>, now: number): { tokens: Tokens; main?: string } {
  const tokens: Tokens = {};
  const main = tokenOf(body, now);
  if (main) tokens[main[0]] = main[1];
  for (const other of Array.isArray(body.other_tokens) ? body.other_tokens : []) {
    if (typeof other !== 'object' || other === null) continue;
    const found = tokenOf(other as Record<string, unknown>, now);
    if (found) tokens[found[0]] = found[1];
  }
  return { tokens, ...(main ? { main: main[0] } : {}) };
}

/** The resource indicator (RFC 8707) for a token request, when the settings give one. */
const resourceOf = (oauth: OAuth): { resource?: string } => (oauth.resource === undefined ? {} : { resource: oauth.resource });

/** The token a server is given: the one its settings name, or the provider's main one. */
export function chosen(oauth: OAuth, credential: Credential): string {
  return oauth.token ?? credential.main ?? MAIN;
}

/**
 * Trades the code the provider sent back for tokens, with the attempt's
 * verifier and the same redirect_uri. The server's chosen token must be among
 * them, so a wrong `token` setting shows now rather than at first use.
 */
export async function exchange(oauth: OAuth, attempt: Attempt, code: string, iss: string | undefined, now = Date.now()): Promise<Credential> {
  // With issuer set, a sign-in that comes back to the portal must say who sent it (RFC 9207); a pasted code has no way to.
  if (oauth.issuer !== undefined && (iss !== undefined || oauth.callback === 'portal') && iss !== oauth.issuer) throw new SignInError('the sign-in came back from another provider');
  const { status, body } = await post(oauth.token_url, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: attempt.redirectUri,
    client_id: oauth.client_id,
    code_verifier: attempt.verifier,
    ...resourceOf(oauth),
  });
  if (status !== 200) throw refusal(body, status, [code, attempt.verifier]);
  const { tokens, main } = tokensOf(body, now);
  if (Object.keys(tokens).length === 0) throw new SignInError('the provider sent no token');
  const which = oauth.token ?? main ?? MAIN;
  const kept = tokens[which];
  // Other services' tokens go back to the provider at once. A refresh token
  // the site did not ask for is only dropped: some providers, Keycloak among
  // them, end the access token with it when it is revoked.
  const unused: Credential = { tokens: Object.fromEntries(Object.entries(tokens).filter(([name]) => name !== which)), verified: false };
  if (kept?.refresh && !oauth.refresh) delete kept.refresh;
  if (!kept) {
    revoke(oauth, { tokens, verified: false });
    throw new SignInError(`the provider sent no token for ${oauth.token ?? 'this service'}; check the scopes and the token setting`);
  }
  revoke(oauth, unused);
  const credential: Credential = { tokens: { [which]: kept }, verified: false, main: which };
  const claims = claimsOf(body.id_token);
  const account = accountOf(claims);
  if (account) credential.account = account;
  if (typeof claims?.sub === 'string' && claims.sub !== '') credential.identity = claims.sub;
  return credential;
}

/** Renews one token with its refresh token, keeping the old refresh token when the provider sends no new one. */
async function renew(oauth: OAuth, credential: Credential, name: string, now = Date.now()): Promise<Credential> {
  const old = credential.tokens[name];
  if (!old?.refresh) throw new SignInError('there is no refresh token');
  const { status, body } = await post(oauth.token_url, { grant_type: 'refresh_token', refresh_token: old.refresh, client_id: oauth.client_id, ...resourceOf(oauth) });
  if (status !== 200) throw refusal(body, status, [old.refresh]);
  // Only the token renewed is kept; any other a provider sends with it goes back.
  const extras = tokensOf({ other_tokens: body.other_tokens }, now).tokens;
  if (Object.keys(extras).length > 0) void revoke(oauth, { tokens: extras, verified: false });
  if (typeof body.resource_server === 'string' && body.resource_server !== '' && body.resource_server !== name && !(name === MAIN && credential.main === MAIN)) {
    if (typeof body.access_token === 'string') void revoke(oauth, { tokens: { other: { secret: body.access_token, ...(typeof body.refresh_token === 'string' ? { refresh: body.refresh_token } : {}) } }, verified: false });
    throw new SignInError('the renewal was for another service');
  }
  const found = tokenOf({ ...body, resource_server: name, other_tokens: undefined }, now);
  if (!found) throw new SignInError('the provider sent no token');
  const [, fresh] = found;
  // A renewal that does not say how long it lasts is not taken to last forever.
  const expiresAt = fresh.expiresAt ?? (old.expiresAt === undefined ? undefined : now + RENEWED_WITHOUT_LIFETIME_MS);
  return { ...credential, tokens: { ...credential.tokens, [name]: { secret: fresh.secret, ...(expiresAt === undefined ? {} : { expiresAt }), refresh: fresh.refresh ?? old.refresh, ...((fresh.scope ?? old.scope) === undefined ? {} : { scope: fresh.scope ?? old.scope }) } } };
}

/** Renewals under way, per set of connections and server, so only one is made at a time. */
const refreshing = new WeakMap<Connections, Map<string, Promise<void>>>();

/**
 * Before a server's child starts: renews its token when it would run out
 * within `minMs`, or when the server refused it, one renewal at a time per
 * server. A refused refresh token ends the connection; a provider that cannot
 * be reached leaves it as it is.
 */
export async function ensureFresh(name: string, oauth: OAuth, connections: Connections, minMs: number, now = Date.now()): Promise<void> {
  const credential = connections.credential(name);
  if (!credential) return;
  const which = chosen(oauth, credential);
  const token = credential.tokens[which];
  if (!token?.refresh) return;
  // A token the server refused is renewed once whatever its expiry; the renewal is marked so a second refusal ends it.
  const forced = token.rejectedAt !== undefined;
  if (!forced && (token.expiresAt === undefined || token.expiresAt - now >= minMs)) return;
  if (token.renewFailedAt !== undefined && now - token.renewFailedAt < RETRY_RENEWAL_MS) return;
  const mine = refreshing.get(connections) ?? new Map<string, Promise<void>>();
  refreshing.set(connections, mine);
  const running = mine.get(name);
  if (running) return running;
  // Changes the token as held now, which a rejection may have marked since
  // the renewal began, so long as it is still the same sign-in.
  const update = (change: (held: Tokens[string]) => Tokens[string]): boolean => {
    const current = connections.credential(name);
    const held = current?.tokens[which];
    if (!current || !held) return false;
    return connections.refreshed(name, credential, { ...current, tokens: { ...current.tokens, [which]: change(held) } });
  };
  const work = (async () => {
    try {
      const renewed = await renew(oauth, credential, which, now);
      const fresh = renewed.tokens[which]!;
      // Disconnected or signed in again meanwhile: these tokens are nobody's.
      if (!update(() => (forced ? { ...fresh, afterRejection: true } : fresh))) void giveBack(oauth, { tokens: { [which]: fresh }, verified: false });
      const left = renewed.tokens[which]?.expiresAt;
      if (left !== undefined && left - now < minMs) {
        process.stderr.write(`ood-agent: ${name}'s tokens last less than an answer can take; set the provider's token lifetime to at least ${Math.ceil(minMs / 60_000)} minutes\n`);
      }
    } catch (error) {
      if (error instanceof SignInError && error.invalidGrant) {
        // The refresh token is dropped quietly, not the connection, so an
        // answer under way is not told the connection changed; once the
        // access token ends, the sign-in is no longer usable and the page
        // offers Connect again.
        update(({ refresh: _spent, ...rest }) => rest);
        process.stderr.write(`ood-agent: the ${name} sign-in can no longer be renewed; the user connects again once its token ends\n`);
      } else {
        // Kept for a later try; until one works, a sign-in whose token has
        // ended reads as not connected, so the page offers Sign in again.
        update((held) => ({ ...held, renewFailedAt: now }));
        process.stderr.write(`ood-agent: the ${name} token could not be renewed (${(error as Error).message})\n`);
      }
    } finally {
      mine.delete(name);
    }
  })();
  mine.set(name, work);
  return work;
}

/**
 * Tells the provider to forget a credential's tokens, refresh tokens first.
 * Callers need not wait; the promise is for a shutdown that gives it a moment.
 */
export function revoke(oauth: OAuth, credential: Credential): Promise<void> {
  const url = oauth.revoke_url;
  if (!url) return Promise.resolve();
  const tokens = Object.values(credential.tokens);
  // Refresh tokens first, one at a time, so none can renew an access token
  // already given back.
  const all = [...tokens.flatMap((token) => (token.refresh ? [token.refresh] : [])), ...tokens.map((token) => token.secret)];
  return (async () => {
    let failed = 0;
    for (const token of all) {
      try {
        if ((await post(url, { token, client_id: oauth.client_id })).status >= 300) failed += 1;
      } catch {
        failed += 1;
      }
    }
    if (failed > 0) process.stderr.write(`ood-agent: ${failed} token(s) could not be revoked at the provider\n`);
  })();
}

/**
 * Gives back tokens nobody asked to sign out of: a sign-in that lost a race,
 * a renewal nobody holds, or what a stopping server held. With a shared
 * session only the access tokens go, since revoking a refresh token would end
 * the user's other sign-ins to the same client, on another portal host or in
 * another window; the refresh tokens are dropped.
 */
export function giveBack(oauth: OAuth, credential: Credential): Promise<void> {
  if (!oauth.shared_session) return revoke(oauth, credential);
  const tokens = Object.fromEntries(Object.entries(credential.tokens).map(([name, token]) => [name, { secret: token.secret }]));
  return revoke(oauth, { ...credential, tokens });
}

/**
 * Whether a sign-in can still give its server a token: its access token has
 * not ended, or a refresh token can renew it and its last try did not fail. One that cannot is shown as not
 * connected, without clearing it, so an answer under way is not stopped. A
 * token the server refused is not usable until a renewal replaces it.
 */
export function usable(oauth: OAuth, credential: Credential | undefined, now = Date.now()): boolean {
  const token = credential?.tokens[chosen(oauth, credential)];
  if (token === undefined || token.rejectedAt !== undefined) return false;
  if (token.expiresAt === undefined || token.expiresAt > now) return true;
  return token.refresh !== undefined && token.renewFailedAt === undefined;
}
