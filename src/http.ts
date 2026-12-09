import http from 'node:http';
import crypto from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

/**
 * Streamable HTTP transport (stateless) so the server can be used as a
 * remote connector from claude.ai / the Claude mobile app, through a tunnel.
 *
 * Auth: a shared secret in AULA_MCP_TOKEN. Accepted either as
 *   Authorization: Bearer <token>
 * or as the last path segment:  /mcp/<token>
 * (the path form is for clients that can only be given a URL).
 */
export async function startHttpServer(createServer: () => McpServer): Promise<void> {
  const token = process.env.AULA_MCP_TOKEN || '';
  const host = process.env.AULA_MCP_HOST || '127.0.0.1';
  const port = parseInt(process.env.AULA_MCP_PORT || '7878', 10);

  if (token.length < 24) {
    throw new Error('AULA_MCP_TOKEN must be set to a random secret of at least 24 characters in HTTP mode.');
  }

  const tokenBuf = Buffer.from(token);
  const safeEqual = (candidate: string) => {
    const buf = Buffer.from(candidate);
    return buf.length === tokenBuf.length && crypto.timingSafeEqual(buf, tokenBuf);
  };

  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean);

    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok');
      return;
    }

    if (parts[0] !== 'mcp' || parts.length > 2) {
      res.writeHead(404).end();
      return;
    }

    const header = req.headers.authorization || '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
    const pathToken = parts[1] || '';
    if (!(bearer && safeEqual(bearer)) && !(pathToken && safeEqual(pathToken))) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (req.method !== 'POST') {
      // Stateless mode: no server-initiated SSE stream, no sessions to delete.
      res.writeHead(405, { Allow: 'POST' }).end();
      return;
    }

    const server = createServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      console.error('MCP request failed:', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ error: 'internal error' }));
      }
    }
  });

  await new Promise<void>((resolve) => httpServer.listen(port, host, resolve));
  console.error(`Aula MCP server (HTTP) listening on http://${host}:${port}/mcp`);
}
