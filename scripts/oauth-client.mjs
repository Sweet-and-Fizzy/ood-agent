// Sets up sign-in to a remote MCP server for a site: discovers the server's
// sign-in metadata, checks the server supports what ood-agent needs, writes
// the client ID metadata document the site hosts, and prints the settings to
// paste.
//
//   node build/oauth-client.mjs --server jira --url https://mcp.example.com/v2/mcp \
//     --client-id https://example.edu/ood-agent-client.json \
//     --redirect-uri https://portal.example.edu/api/connect/jira/callback \
//     --scopes "read:jira-work offline_access" [--name "OnDemand assistant"] [--out client.json]
//
// It never writes the settings file and holds no secret: the client is public.
// Exits 0 when every check passes, 1 when a check fails and 2 when it could
// not run.
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

class Refused extends Error {}
class CouldNotRun extends Error {}

function options() {
  try {
    return parseArgs({
      options: {
        server: { type: 'string' },
        url: { type: 'string' },
        'client-id': { type: 'string' },
        'redirect-uri': { type: 'string', multiple: true },
        scopes: { type: 'string' },
        name: { type: 'string' },
        out: { type: 'string' },
      },
    }).values;
  } catch (error) {
    throw new CouldNotRun(error.message);
  }
}

const development = process.env.OOD_AGENT_ENV === 'development';

function parsed(value, label) {
  try {
    return new URL(value);
  } catch {
    throw new CouldNotRun(`${label} must be a URL`);
  }
}

/** https, or in development http to this host, as the app's settings require. */
function checkAddress(address, label) {
  const loopback = address.hostname === '127.0.0.1' || address.hostname === '[::1]' || address.hostname === 'localhost';
  if (address.protocol !== 'https:' && !(development && address.protocol === 'http:' && loopback)) {
    throw new CouldNotRun(`${label} must be an https address`);
  }
}

/** Fetches JSON without following redirects. Missing is null; a server that cannot be reached stops the run. */
async function getJson(address) {
  let response;
  try {
    response = await fetch(address, { redirect: 'manual', signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' } });
  } catch (error) {
    throw new CouldNotRun(`could not reach ${address}: ${error.cause?.code ?? error.message}`);
  }
  if (response.status !== 200) return null;
  try {
    const body = await response.json();
    return body !== null && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

async function firstOf(addresses) {
  for (const address of addresses) {
    const found = await getJson(address);
    if (found) return { found, address };
  }
  return undefined;
}

/** A well-known path inserted between the host and the path, as RFC 8414 and RFC 9728 do. */
function inserted(base, suffix, withPath) {
  const path = withPath ? base.pathname.replace(/\/+$/, '') : '';
  return `${base.origin}/.well-known/${suffix}${path}`;
}

function stringList(list) {
  return Array.isArray(list) ? list.filter((item) => typeof item === 'string') : undefined;
}

async function main() {
  const values = options();
  const name = values.server;
  if (!name || !/^[a-z][a-z0-9]{0,15}$/.test(name) || name === 'ood') throw new CouldNotRun('--server is required: the name the server has under servers: in the settings (lowercase letters and digits, at most 16)');
  if (!values.url) throw new CouldNotRun('--url is required: the server\'s address');
  const server = parsed(values.url, '--url');
  checkAddress(server, '--url');
  if (!values['client-id']) throw new CouldNotRun('--client-id is required: the public https address where the client document will be hosted');
  const clientId = parsed(values['client-id'], '--client-id');
  if (clientId.protocol !== 'https:') throw new CouldNotRun('--client-id must be an https address');
  if (clientId.pathname === '/' || clientId.hash !== '') throw new CouldNotRun('--client-id must be an https address with a path and no fragment, such as https://example.edu/ood-agent-client.json');
  const redirects = values['redirect-uri'] ?? [];
  if (redirects.length === 0) throw new CouldNotRun('--redirect-uri is required: the portal\'s callback address for this server (repeat for each portal host)');
  for (const redirect of redirects) {
    const address = parsed(redirect, '--redirect-uri');
    checkAddress(address, '--redirect-uri');
    if (!address.pathname.endsWith(`/api/connect/${name}/callback`)) throw new CouldNotRun(`--redirect-uri ${redirect} must end with /api/connect/${name}/callback`);
  }
  const scopes = (values.scopes ?? '').split(/\s+/).filter(Boolean);
  if (scopes.length === 0) throw new CouldNotRun('--scopes is required: the scopes to ask for, separated by spaces');

  // 1. The server's protected-resource metadata (RFC 9728), with the url's path appended, then without.
  const pathed = inserted(server, 'oauth-protected-resource', true);
  const rooted = inserted(server, 'oauth-protected-resource', false);
  const resourceMeta = await firstOf(pathed === rooted ? [pathed] : [pathed, rooted]);
  if (!resourceMeta) {
    // Deliberately no fallback to authorization-server metadata at the server's own origin: only the server's
    // own protected-resource metadata may say who issues tokens for it.
    throw new Refused(`${server.origin} publishes no protected-resource metadata (tried ${pathed} and ${rooted}), so there is no way to tell which authorization server issues its tokens`);
  }
  if (resourceMeta.found.resource !== values.url) {
    throw new Refused(`the protected-resource metadata at ${resourceMeta.address} is for the resource ${JSON.stringify(resourceMeta.found.resource)}, not --url ${values.url}`);
  }
  const servers = stringList(resourceMeta.found.authorization_servers) ?? [];
  if (servers.length === 0) throw new Refused('the protected-resource metadata names no authorization server');
  const issuerUrl = parsed(servers[0], 'the authorization server');
  checkAddress(issuerUrl, 'the authorization server');

  // 1b. That authorization server's metadata: RFC 8414, then OpenID discovery.
  const pathPart = issuerUrl.pathname.replace(/\/+$/, '');
  const authMeta = await firstOf([
    inserted(issuerUrl, 'oauth-authorization-server', true),
    inserted(issuerUrl, 'openid-configuration', true),
    `${issuerUrl.origin}${pathPart}/.well-known/openid-configuration`,
  ]);
  if (!authMeta) throw new Refused(`${servers[0]} publishes no authorization-server metadata`);
  const meta = authMeta.found;
  if (meta.issuer !== servers[0]) {
    throw new Refused(`the authorization server's metadata at ${authMeta.address} has issuer ${JSON.stringify(meta.issuer)}, not ${servers[0]}, the server the protected-resource metadata names`);
  }

  // 2 and 3. What ood-agent needs.
  const grants = stringList(meta.grant_types_supported);
  if (grants && !grants.includes('authorization_code')) throw new Refused('the authorization server does not support the authorization-code grant');
  if (!stringList(meta.code_challenge_methods_supported)?.includes('S256')) throw new Refused('the authorization server does not support PKCE with S256');
  if (!stringList(meta.token_endpoint_auth_methods_supported)?.includes('none')) throw new Refused('the authorization server does not accept public clients (token_endpoint_auth_method none)');
  if (meta.client_id_metadata_document_supported !== true) throw new Refused('the authorization server does not support client ID metadata documents, which ood-agent needs (it does not register clients dynamically)');
  for (const key of ['authorization_endpoint', 'token_endpoint']) {
    if (typeof meta[key] !== 'string') throw new Refused(`the authorization server's metadata has no ${key}`);
    checkAddress(parsed(meta[key], key), key);
  }

  // 4. The document the site hosts.
  const portalHost = new URL(redirects[0]).host;
  const document = {
    client_id: values['client-id'],
    client_name: values.name ?? `OnDemand assistant (${portalHost})`,
    redirect_uris: redirects,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
  const text = `${JSON.stringify(document, null, 2)}\n`;
  if (values.out) {
    try {
      writeFileSync(values.out, text);
    } catch (error) {
      throw new CouldNotRun(`could not write ${values.out}: ${error.message}`);
    }
  }

  // 5. The settings to paste.
  const refresh = scopes.includes('offline_access') || stringList(meta.grant_types_supported)?.includes('refresh_token') === true;
  const issuerReturned = meta.authorization_response_iss_parameter_supported === true;
  const q = (value) => JSON.stringify(value).replace(/[\u0085\u2028\u2029]/g, '');
  // Metadata is the provider's text. Everything interpolated below is JSON-quoted, which escapes any newline, so
  // nothing it says can start a line of its own in what the admin pastes.
  const quoted = (list) => list.map(q).join(' ');
  const lines = [];
  if (!values.out) lines.push('# Host this document at the --client-id address, exactly as written:', ...text.trimEnd().split('\n').map((l) => `#   ${l}`), '');
  lines.push(
    `# Users will sign in at ${q(new URL(meta.authorization_endpoint).host).slice(1, -1)} (authorization server ${q(servers[0])}).`,
    '# Paste this under servers: in the settings file; set display to the name users see.',
  );
  if (servers.length > 1) lines.push(`# The server names ${servers.length} authorization servers; the first is used.`);
  if (stringList(meta.scopes_supported)?.length) lines.push(`# The provider's scopes_supported, for reference: ${quoted(stringList(meta.scopes_supported))}`);
  if (redirects.length > 1) lines.push(`# The document also lists these redirect_uri values, for other portal hosts: ${quoted(redirects.slice(1))}`);
  lines.push(
    '# Changing client_id signs every user out. Some providers, such as ServiceNow, need an admin to register the document',
    '# address before anyone can connect.',
    'servers:',
    `  ${name}:`,
    `    url: ${q(values.url)}`,
    `    display: ${q(name)}`,
    '    connect:',
    '      sign_in: oauth',
    '      oauth:',
    `        authorize_url: ${q(meta.authorization_endpoint)}`,
    `        token_url: ${q(meta.token_endpoint)}`,
    `        client_id: ${q(values['client-id'])}`,
    `        scopes: ${q(scopes)}`,
    `        redirect_uri: ${q(redirects[0])}`,
    `        resource: ${q(resourceMeta.found.resource)}`,
    `        refresh: ${refresh}`,
  );
  if (issuerReturned) lines.push(`        issuer: ${q(meta.issuer)}`);
  process.stdout.write(`${lines.join('\n')}\n`);
  if (values.out) process.stderr.write(`Wrote ${values.out}. Host it at ${values['client-id']}.\n`);
}

try {
  await main();
} catch (error) {
  if (error instanceof Refused) {
    console.error(`FAIL: ${error.message}`);
    process.exit(1);
  }
  console.error(error instanceof CouldNotRun ? error.message : `could not run: ${error.message}`);
  process.exit(2);
}
