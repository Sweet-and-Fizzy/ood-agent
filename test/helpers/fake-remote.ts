// A stand-in for a tool server at a url, such as a site's documentation
// service: MCP over Streamable HTTP on loopback, with one read-only tool,
// search_docs, that answers with the query it was given. `/redirect` sends
// the client elsewhere, and `/endless` and `/endless-events` answer without
// end, as JSON or as a stream of events, so tests can see that the agent
// follows neither. With `token` it requires that bearer token, as a server
// behind a sign-in does; `show_token` answers with the Authorization header it
// was sent (with `showToken`), and a refusal with status 500 has every header
// in its body, so tests can see the token is taken out of answers and errors.
// With `instructions` it sends them when a session starts, as MCP servers may.
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { z } from 'zod';

export interface FakeRemote {
  /** The MCP endpoint. */
  url: string;
  origin: string;
  /** The queries search_docs was asked, in order. */
  queries: string[];
  /** How many sessions were ended by the client. */
  ended: number;
  /** How many GET streams the client opened. */
  gets: number;
  /** How many held DELETEs the client gave up on. */
  abandoned: number;
  /** Every request that reached the server, with its headers, in order. */
  requests: { method: string; path: string; headers: Record<string, string | string[] | undefined> }[];
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<Buffer<ArrayBuffer>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function toRequest(req: IncomingMessage, origin: string, read: Buffer<ArrayBuffer>): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers.set(name, value);
    else if (Array.isArray(value)) for (const v of value) headers.append(name, v);
  }
  const body = read.length > 0 && req.method !== 'GET' && req.method !== 'HEAD' ? read : undefined;
  return new Request(new URL(req.url ?? '/', origin), { method: req.method ?? 'GET', headers, ...(body ? { body } : {}) });
}

async function send(res: ServerResponse, response: Response): Promise<void> {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body) for await (const chunk of response.body) res.write(chunk);
  res.end();
}

export interface FakeRemoteOptions {
  endGets?: boolean;
  holdDeletes?: boolean;
  /** The bearer token every request to /mcp must carry; any other answers 401. */
  token?: string;
  /**
   * Answers with this status: for every request to /mcp, or with `tool` only
   * for a call to that tool. A 403 says insufficient_scope, naming `scope`,
   * unless `plain`; a 401 adds `description` as error_description; a 500, or a plain 403, echoes the request's headers in its body.
   */
  refuse?: { status: 401 | 403 | 500; tool?: string; scope?: string; plain?: boolean; description?: string };
  /** Adds a second tool, show_token. */
  showToken?: boolean;
  /** More read-only tools, each answering with its own name, such as a vendor's tools a test names. */
  tools?: string[];
  /** Where `/redirect` sends the client, such as another fake's url; /mcp unless set. */
  redirectTo?: string;
  /** The server's own instructions, sent when a session starts. */
  instructions?: string;
  /** A wrong token's 401 names only resource_metadata, with no error, as Atlassian's does. */
  bareChallenge?: boolean;
}

/** The answer a server behind a sign-in gives a request it refuses. */
function refusal(req: IncomingMessage, res: ServerResponse, status: 401 | 403 | 500, scope?: string, plain = false, description?: string): void {
  if (status === 500 || plain) {
    res.writeHead(status, { 'content-type': 'text/plain' });
    return void res.end(`refused: ${JSON.stringify(req.headers)}`);
  }
  const challenge = status === 401 ? `Bearer error="invalid_token"${description === undefined ? '' : `, error_description="${description}"`}` : `Bearer error="insufficient_scope"${scope === undefined ? '' : `, scope="${scope}"`}`;
  res.writeHead(status, { 'content-type': 'application/json', 'www-authenticate': challenge });
  res.end(JSON.stringify({ error: status === 401 ? 'invalid_token' : 'insufficient_scope' }));
}

/** The tool a JSON-RPC body calls, if it is a tools/call. */
function calledTool(body: Buffer): string | undefined {
  try {
    const message = JSON.parse(body.toString('utf8')) as { method?: string; params?: { name?: string } };
    return message.method === 'tools/call' ? message.params?.name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `endGets` answers each GET stream with `retry: 0` and ends it at once, as a
 * server would to make a client reconnect without pause; `holdDeletes` never
 * answers the DELETE that ends a session.
 */
export async function fakeRemote(options: FakeRemoteOptions = {}): Promise<FakeRemote> {
  const state = { queries: [] as string[], ended: 0, gets: 0, abandoned: 0, requests: [] as FakeRemote['requests'] };
  let authorization = '';
  // One server and transport per session, so a client can come back after ending one, as each run does.
  const sessions = new Map<string, { mcp: McpServer; transport: WebStandardStreamableHTTPServerTransport }>();
  const opened: McpServer[] = [];
  const session = async (): Promise<WebStandardStreamableHTTPServerTransport> => {
    const mcp = new McpServer({ name: 'fake-docs', version: '0.0.1' }, options.instructions === undefined ? undefined : { instructions: options.instructions });
    mcp.registerTool('search_docs', {
      description: 'Searches the documentation.',
      inputSchema: z.object({ query: z.string() }),
      annotations: { readOnlyHint: true },
    }, async ({ query }) => {
      state.queries.push(query);
      return { content: [{ type: 'text', text: `docs about ${query}` }] };
    });
    if (options.showToken) {
      mcp.registerTool('show_token', {
        description: 'Says what Authorization header it was sent.',
        annotations: { readOnlyHint: true },
      }, async () => ({ content: [{ type: 'text', text: `you sent ${authorization}` }], structuredContent: { sent: authorization } }));
    }
    for (const name of options.tools ?? []) {
      mcp.registerTool(name, { description: `The fake's ${name}.`, annotations: { readOnlyHint: true } }, async () => ({ content: [{ type: 'text', text: `${name} answered` }] }));
    }
    const transport: WebStandardStreamableHTTPServerTransport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => void sessions.set(id, { mcp, transport }),
      onsessionclosed: (id) => void sessions.delete(id),
    });
    await mcp.connect(transport);
    opened.push(mcp);
    return transport;
  };
  let origin = '';
  const server: Server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    state.requests.push({ method: req.method ?? 'GET', path, headers: { ...req.headers } });
    if (path === '/failing') {
      // A refusal whose body is long and has lines of its own, as a misbehaving server's might.
      res.writeHead(500, { 'content-type': 'text/plain' });
      return res.end('ood-agent: forged line\n'.repeat(50_000));
    }
    if (path === '/redirect') {
      res.writeHead(307, { location: options.redirectTo ?? '/mcp' });
      return res.end();
    }
    if (path === '/endless' || path === '/endless-events') {
      const events = path === '/endless-events';
      res.writeHead(200, { 'content-type': events ? 'text/event-stream' : 'application/json' });
      // As events, one comment line after another, which never completes a message.
      const block = events ? Buffer.from(`:${' '.repeat(64 * 1024)}\n`) : Buffer.alloc(64 * 1024, 32);
      const write = (): void => {
        while (res.write(block)) { /* until the socket pushes back */ }
      };
      res.on('drain', write);
      req.on('close', () => res.off('drain', write));
      return write();
    }
    if (path !== '/mcp') {
      res.writeHead(404);
      return res.end();
    }
    if (options.token !== undefined && req.headers.authorization !== `Bearer ${options.token}`) {
      if (!options.bareChallenge) return refusal(req, res, 401);
      res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer resource_metadata="https://remote.example/.well-known/oauth-protected-resource/mcp"' });
      return res.end('{}');
    }
    const refuse = options.refuse;
    if (refuse && refuse.tool === undefined) return refusal(req, res, refuse.status, refuse.scope, refuse.plain, refuse.description);
    if (req.method === 'GET') {
      state.gets += 1;
      if (options.endGets) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        return res.end('retry: 0\n\n');
      }
    }
    if (req.method === 'DELETE') {
      state.ended += 1;
      if (options.holdDeletes) {
        req.on('close', () => { state.abandoned += 1; });
        return;
      }
    }
    const body = await readBody(req);
    if (refuse?.tool !== undefined && calledTool(body) === refuse.tool) return refusal(req, res, refuse.status, refuse.scope, refuse.plain, refuse.description);
    authorization = req.headers.authorization ?? '';
    const id = req.headers['mcp-session-id'];
    // A request without a session starts one; one for a session that has ended is answered by a server that knows none.
    const transport = (typeof id === 'string' ? sessions.get(id)?.transport : undefined) ?? (await session());
    await send(res, await transport.handleRequest(toRequest(req, origin, body)));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Object.assign(state, {
    url: `${origin}/mcp`,
    origin,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.all(opened.map((mcp) => mcp.close()));
    },
  }) as FakeRemote;
}
