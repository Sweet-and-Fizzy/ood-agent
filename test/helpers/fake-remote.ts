// A stand-in for a tool server at a url, such as a site's documentation
// service: MCP over Streamable HTTP on loopback, with one read-only tool,
// search_docs, that answers with the query it was given. `/redirect` sends
// the client elsewhere, and `/endless` and `/endless-events` answer without
// end, as JSON or as a stream of events, so tests can see that the agent
// follows neither.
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
  close(): Promise<void>;
}

async function toRequest(req: IncomingMessage, origin: string): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers.set(name, value);
    else if (Array.isArray(value)) for (const v of value) headers.append(name, v);
  }
  const body = chunks.length > 0 && req.method !== 'GET' && req.method !== 'HEAD' ? Buffer.concat(chunks) : undefined;
  return new Request(new URL(req.url ?? '/', origin), { method: req.method ?? 'GET', headers, ...(body ? { body } : {}) });
}

async function send(res: ServerResponse, response: Response): Promise<void> {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body) for await (const chunk of response.body) res.write(chunk);
  res.end();
}

/**
 * `endGets` answers each GET stream with `retry: 0` and ends it at once, as a
 * server would to make a client reconnect without pause; `holdDeletes` never
 * answers the DELETE that ends a session.
 */
export async function fakeRemote(options: { endGets?: boolean; holdDeletes?: boolean } = {}): Promise<FakeRemote> {
  const state = { queries: [] as string[], ended: 0, gets: 0, abandoned: 0 };
  const mcp = new McpServer({ name: 'fake-docs', version: '0.0.1' });
  mcp.registerTool('search_docs', {
    description: 'Searches the documentation.',
    inputSchema: z.object({ query: z.string() }),
    annotations: { readOnlyHint: true },
  }, async ({ query }) => {
    state.queries.push(query);
    return { content: [{ type: 'text', text: `docs about ${query}` }] };
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
  await mcp.connect(transport);
  let origin = '';
  const server: Server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (path === '/failing') {
      // A refusal whose body is long and has lines of its own, as a misbehaving server's might.
      res.writeHead(500, { 'content-type': 'text/plain' });
      return res.end('ood-agent: forged line\n'.repeat(50_000));
    }
    if (path === '/redirect') {
      res.writeHead(307, { location: '/mcp' });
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
    await send(res, await transport.handleRequest(await toRequest(req, origin)));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Object.assign(state, {
    url: `${origin}/mcp`,
    origin,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await mcp.close();
    },
  }) as FakeRemote;
}
