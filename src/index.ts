#!/usr/bin/env node

// ── Redirect console to stderr ───────────────────────────────────────
// MCP uses stdio (stdin/stdout) for JSON-RPC transport. Any stray
// console.log from dependencies (e.g. loglevel in AulaAPIClient) would
// corrupt the message stream. Redirect everything to stderr so library
// logging is harmless.
const originalLog = console.log;
const originalInfo = console.info;
const originalWarn = console.warn;
console.log = (...args: unknown[]) => console.error(...args);
console.info = (...args: unknown[]) => console.error(...args);
console.warn = (...args: unknown[]) => console.error(...args);

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { AulaAPIClient, AulaClientConfig } from '@ilenhart/aula-apiclient-ts';

import { config } from './config.js';
import { SessionManager } from './session/sessionManager.js';
import type { QRCaptureSession } from './browser/qrCapture.js';
import { registerAuthTools } from './tools/auth.js';
import { registerPostsTools } from './tools/posts.js';
import { registerMessagesTools } from './tools/messages.js';
import { registerCalendarTools } from './tools/calendar.js';
import { registerDailyTools } from './tools/daily.js';
import { registerGalleryTools } from './tools/gallery.js';
import { registerPeopleTools } from './tools/people.js';
import { registerMeebookTools } from './tools/meebook.js';
import { registerAttachmentTools } from './tools/attachments.js';
import { registerChildrenTools } from './tools/children.js';
import { registerGroupTools } from './tools/groups.js';
import { ConnectionManager } from './lib/connection.js';
import { isSessionInvalidError } from './lib/errors.js';

// ── Shared State ──────────────────────────────────────────────────────

const sessionManager = new SessionManager();
let qrSession: QRCaptureSession | null = null;

// ── Aula Client Initialization ────────────────────────────────────────

/** Create a logged-in Aula client from the stored session (does not store it). */
async function createAulaClient(): Promise<AulaAPIClient> {
  const aulaConfig = new AulaClientConfig();
  aulaConfig.sessionIdProvider = sessionManager;

  if (config.aula.apiUrl) {
    aulaConfig.aulaApiUrl = config.aula.apiUrl;
  }

  const client = new AulaAPIClient(aulaConfig);
  await client.Login();

  // Select child and institution by configured name
  if (config.aula.childName) {
    const child = client.GetMyChild(config.aula.childName);
    if (child) {
      client.SetMyCurrentChild(child.id);
    }
  }

  if (config.aula.institutionName) {
    const inst = client.GetMyInstitution(config.aula.institutionName);
    if (inst) {
      client.SetMyCurrentInstitution(inst.id);
    }
  }

  return client;
}

// ── Connection (auto-reconnect + keepalive) ───────────────────────────

const connection = new ConnectionManager<AulaAPIClient>(
  {
    init: createAulaClient,
    ping: (client) => client.PingAula(),
    hasStoredSession: () => sessionManager.isSessionAvailable(),
    markExpired: () => sessionManager.markExpired(),
    isSessionInvalid: isSessionInvalidError,
    onPinged: () => sessionManager.updateLastPinged(),
    log: (msg) => console.error(msg),
  },
  { keepaliveMs: config.pingIntervalMinutes * 60 * 1000 }
);

/** Used after a fresh MitID login: build the client and hand it to the connection. */
async function initAulaClient(): Promise<AulaAPIClient> {
  const client = await createAulaClient();
  connection.setClient(client);
  return client;
}

const getClient = () => connection.getClient();

// ── MCP Server Setup ──────────────────────────────────────────────────

// Builds an MCP server with all tools registered. All instances share the
// module-level Aula session, so HTTP mode can create one per request.
function createMcpServer(): McpServer {
  const server = new McpServer({
    name: 'aula',
    version: '1.0.0',
  });

  registerAuthTools(server, {
    sessionManager,
    getQRSession: () => qrSession!,
    setQRSession: (session) => { qrSession = session; },
    getAulaClient: getClient,
    initAulaClient,
    connection,
  });

  registerPostsTools(server, getClient);
  registerMessagesTools(server, getClient);
  registerCalendarTools(server, getClient);
  registerDailyTools(server, getClient);
  registerGalleryTools(server, getClient);
  registerPeopleTools(server, getClient);
  registerMeebookTools(server, getClient);
  registerAttachmentTools(server);
  registerChildrenTools(server, getClient);
  registerGroupTools(server, getClient);

  return server;
}

// ── Startup ───────────────────────────────────────────────────────────

async function main() {
  // Restore the stored session in the background. Network errors (e.g. right
  // after boot) are retried with backoff; only an explicit "session invalid"
  // answer from Aula marks it expired.
  void connection.start();

  const useHttp = process.argv.includes('--http') || process.env.MCP_TRANSPORT === 'http';
  if (useHttp) {
    const { startHttpServer } = await import('./http.js');
    await startHttpServer(createMcpServer);
    return;
  }

  // Connect via stdio transport (how Claude Desktop communicates with MCP servers)
  const transport = new StdioServerTransport();
  await createMcpServer().connect(transport);
}

// Handle graceful shutdown
process.on('SIGINT', async () => {
  connection.stop();
  if (qrSession?.isOpen) await qrSession.close();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  connection.stop();
  if (qrSession?.isOpen) await qrSession.close();
  process.exit(0);
});

main().catch((err) => {
  console.error('Fatal error starting Aula MCP server:', err);
  process.exit(1);
});
