// A stand-in OAuth provider on loopback for tests. The browser's visit to the
// authorize page is played by `approve`, which reads the challenge from the
// URL the app built and hands back a code, as a provider does after sign-in.
// Its token endpoint checks PKCE, single use and the redirect_uri, gives
// Globus-style other_tokens when asked, rotates refresh tokens, and logs
// revokes. Tests use made-up tokens only.
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeProvider {
  url: string;
  /** Plays the user approving the sign-in at the authorize URL; returns the code and state the provider sends back. */
  approve(authorizeUrl: string): { code: string; state: string };
  /** Every token request's form, in order, logged as it arrives, before any hold. */
  requests: Record<string, string>[];
  revoked: string[];
  /** The next refresh answers with `refreshError`. */
  refuseRefresh: boolean;
  /** The error a refused refresh answers with; invalid_grant unless set. */
  refreshError: string;
  /** Refreshes answer 503, as a provider that is down. */
  downForRefresh: boolean;
  /** Refreshes answer without expires_in. */
  refreshWithoutLifetime: boolean;
  /** Refreshes answer for this other resource server instead. */
  refreshFor: string | undefined;
  /** How many seconds each access token lasts. */
  lifetime: number;
  /** While set, the token endpoint answers only once it settles. */
  hold: Promise<void> | undefined;
  close(): Promise<void>;
}

/** `resourceServer: false` answers without resource_server, as Atlassian's Rovo provider does. */
export async function fakeProvider(options: { otherTokens?: boolean; idToken?: boolean; resourceServer?: boolean; codeLength?: number } = {}): Promise<FakeProvider> {
  const codes = new Map<string, { challenge: string; redirectUri: string; clientId: string }>();
  const refreshTokens = new Set<string>();
  let serial = 0;
  const provider: Omit<FakeProvider, 'url' | 'close' | 'approve'> = { requests: [], revoked: [], refuseRefresh: false, refreshError: 'invalid_grant', downForRefresh: false, refreshWithoutLifetime: false, refreshFor: undefined, lifetime: 3600, hold: undefined };
  const issued = (resource: string) => {
    serial += 1;
    const refresh = `refresh-${resource}-${serial}`;
    refreshTokens.add(refresh);
    return { access_token: `access-${resource}-${serial}`, expires_in: provider.lifetime, ...(options.resourceServer === false ? {} : { resource_server: resource }), refresh_token: refresh, token_type: 'Bearer', scope: `urn:${resource}:all` };
  };
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', async () => {
      const form = Object.fromEntries(new URLSearchParams(body));
      // Logged before any hold, so a test can wait for a request to arrive.
      if (req.url === '/token') {
        provider.requests.push(form);
        await provider.hold;
      }
      const answer = (status: number, json: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      if (req.url === '/revoke') {
        provider.revoked.push(form.token ?? '');
        return answer(200, {});
      }
      if (req.url !== '/token') return answer(404, { error: 'not_found' });
      if (form.grant_type === 'authorization_code') {
        const issuedFor = codes.get(form.code ?? '');
        codes.delete(form.code ?? '');
        if (!issuedFor) return answer(400, { error: 'invalid_grant', error_description: 'unknown or used code' });
        const challenge = createHash('sha256').update(form.code_verifier ?? '').digest('base64url');
        if (!form.code_verifier || challenge !== issuedFor.challenge) return answer(400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
        if (form.redirect_uri !== issuedFor.redirectUri || form.client_id !== issuedFor.clientId) return answer(400, { error: 'invalid_grant', error_description: 'redirect_uri or client mismatch' });
        const main = issued('auth.example.org');
        const idClaims = Buffer.from(JSON.stringify({ preferred_username: 'alice@example.edu', sub: 'b0d5a0c6-0000-4000-8000-000000000001' })).toString('base64url');
        return answer(200, {
          ...main,
          ...(options.idToken ? { id_token: `x.${idClaims}.y` } : {}),
          ...(options.otherTokens ? { other_tokens: [issued('transfer.example.org')] } : {}),
        });
      }
      if (form.grant_type === 'refresh_token') {
        if (provider.downForRefresh) return answer(503, { error: 'temporarily_unavailable' });
        if (provider.refuseRefresh) return answer(400, { error: provider.refreshError });
        if (!refreshTokens.has(form.refresh_token ?? '')) return answer(400, { error: 'invalid_grant' });
        // Rotation: the old refresh token is used up.
        refreshTokens.delete(form.refresh_token ?? '');
        const resource = (form.refresh_token ?? '').split('-').slice(1, -1).join('-');
        const fresh: Record<string, unknown> = issued(provider.refreshFor ?? resource);
        if (provider.refreshWithoutLifetime) delete fresh.expires_in;
        return answer(200, fresh);
      }
      return answer(400, { error: 'unsupported_grant_type' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Object.assign(provider, {
    url,
    approve(authorizeUrl: string) {
      const asked = new URL(authorizeUrl);
      if (asked.searchParams.get('code_challenge_method') !== 'S256') throw new Error('no S256 challenge');
      serial += 1;
      // Some providers' codes are signed tokens, longer than 2 KB (Atlassian's are about 2,200 characters).
      const code = `code-${serial}`.padEnd(options.codeLength ?? 0, 'x');
      codes.set(code, { challenge: asked.searchParams.get('code_challenge') ?? '', redirectUri: asked.searchParams.get('redirect_uri') ?? '', clientId: asked.searchParams.get('client_id') ?? '' });
      return { code, state: asked.searchParams.get('state') ?? '' };
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }) as FakeProvider;
}
