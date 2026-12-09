import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { SessionManager } from '../session/sessionManager.js';
import type { QRCaptureSession } from '../browser/qrCapture.js';
import type { AulaAPIClient } from '@ilenhart/aula-apiclient-ts';
import type { ConnectionManager } from '../lib/connection.js';
import { isSessionInvalidError, errorMessage } from '../lib/errors.js';

/**
 * Register authentication tools on the MCP server.
 *
 * Tools:
 * - aula_login: Start MitID auth flow, returns QR screenshot or "already authenticated"
 * - aula_check_auth: Poll for completed QR scan, returns status
 * - aula_session_status: Lightweight check if session is valid
 */
export function registerAuthTools(
  server: McpServer,
  deps: {
    sessionManager: SessionManager;
    getQRSession: () => QRCaptureSession;
    setQRSession: (session: QRCaptureSession) => void;
    getAulaClient: () => Promise<AulaAPIClient | null>;
    initAulaClient: () => Promise<AulaAPIClient>;
    connection: ConnectionManager<AulaAPIClient>;
  }
) {
  // ── aula_login ──────────────────────────────────────────────────────
  server.registerTool(
    'aula_login',
    {
      description: 'Start Aula authentication. If a valid session exists, confirms it. Otherwise opens a Chrome window with the MitID QR code and returns a screenshot for you to scan with your phone.',
      inputSchema: {},
    },
    async () => {
      // First, try the existing session (reconnects automatically if needed)
      if (deps.sessionManager.isSessionAvailable()) {
        const client = await deps.getAulaClient();
        if (client) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Already authenticated. Session age: ${deps.sessionManager.getSessionAge() || 'unknown'}. You can now use any Aula data tools.`,
              },
            ],
          };
        }
        if (deps.connection.state !== 'expired') {
          // Aula could not be reached, but the session was not rejected.
          // Don't throw away a possibly valid session for a network problem.
          return {
            content: [
              {
                type: 'text' as const,
                text: `Aula could not be reached right now (${deps.connection.lastError || 'no answer'}). The stored session is kept and the server keeps reconnecting automatically. Try again in a minute.`,
              },
            ],
            isError: true,
          };
        }
        // Session was rejected by Aula — fall through to QR flow
      }

      // Need fresh authentication — launch browser and capture QR
      try {
        const { QRCaptureSession } = await import('../browser/qrCapture.js');
        const qrSession = new QRCaptureSession(deps.sessionManager);
        deps.setQRSession(qrSession);

        const screenshotBase64 = await qrSession.launchAndCaptureQR();

        return {
          content: [
            {
              type: 'text' as const,
              text: 'A Chrome window has opened with the Aula/MitID login page. The user needs to complete a few manual steps (click login, enter username, then scan the QR code with MitID). IMPORTANT: Immediately call aula_check_auth now WITHOUT waiting for the user to message you. The user will be busy in the browser. Keep calling aula_check_auth until it returns "authenticated" or "browser_closed".',
            },
            {
              type: 'image' as const,
              data: screenshotBase64,
              mimeType: 'image/png',
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: 'text' as const, text: `Failed to start login flow: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // ── aula_check_auth ─────────────────────────────────────────────────
  server.registerTool(
    'aula_check_auth',
    {
      description: 'Check if the MitID QR code was scanned and authentication completed. Call this after aula_login. May return a refreshed QR screenshot if the previous one expired.',
      inputSchema: {},
    },
    async () => {
      const qrSession = deps.getQRSession();
      if (!qrSession || !qrSession.isOpen) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'No authentication flow in progress. Call aula_login first.',
            },
          ],
          isError: true,
        };
      }

      // Validate a candidate session by actually initializing the API client;
      // until that succeeds, keep the browser open and keep polling.
      const result = await qrSession.pollForAuth(120_000, async () => {
        try {
          await deps.initAulaClient();
          return true;
        } catch {
          return false;
        }
      });

      switch (result.status) {
        case 'authenticated':
          return {
            content: [
              {
                type: 'text' as const,
                text: 'Authentication successful! Session captured and stored. You can now use any Aula data tools.',
              },
            ],
          };

        case 'waiting':
          return {
            content: [
              {
                type: 'text' as const,
                text: 'Still waiting for the user to complete authentication in the browser. IMPORTANT: Call aula_check_auth again immediately — do NOT wait for a user message. The user is busy with the MitID flow in the Chrome window.',
              },
            ],
          };

        case 'qr_refreshed':
          return {
            content: [
              {
                type: 'text' as const,
                text: 'The QR code was refreshed (the previous one expired). Here is the updated QR. IMPORTANT: Call aula_check_auth again immediately — do NOT wait for a user message.',
              },
              {
                type: 'image' as const,
                data: result.screenshot,
                mimeType: 'image/png',
              },
            ],
          };

        case 'browser_closed':
          return {
            content: [
              {
                type: 'text' as const,
                text: 'The authentication browser window was closed. Call aula_login to start a new authentication flow.',
              },
            ],
          };
      }
    }
  );

  // ── aula_session_status ─────────────────────────────────────────────
  server.registerTool(
    'aula_session_status',
    {
      description: 'Check if the current Aula session is valid without starting an auth flow.',
      inputSchema: {},
    },
    async () => {
      const session = deps.sessionManager.getSession();

      if (!session || !session.phpsessid) {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({ authenticated: false, reason: 'No session stored' }),
            },
          ],
        };
      }

      if (session.status !== 'active') {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                authenticated: false,
                reason: `Session status: ${session.status}`,
                sessionAge: deps.sessionManager.getSessionAge(),
              }),
            },
          ],
        };
      }

      // Try a live ping (reconnects automatically if the client was lost)
      const client = await deps.getAulaClient();
      if (!client) {
        const expired = deps.connection.state === 'expired';
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                authenticated: false,
                connection: deps.connection.state,
                reason: expired
                  ? 'Session was rejected by Aula. Call aula_login.'
                  : `Aula not reachable right now; reconnecting automatically. Last error: ${deps.connection.lastError || 'none'}`,
                sessionAge: deps.sessionManager.getSessionAge(),
              }),
            },
          ],
        };
      }

      try {
        await client.PingAula();
        deps.sessionManager.updateLastPinged();
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                authenticated: true,
                connection: deps.connection.state,
                sessionAge: deps.sessionManager.getSessionAge(),
                lastPinged: new Date(Date.now()).toISOString(),
              }),
            },
          ],
        };
      } catch (err) {
        const invalid = isSessionInvalidError(err);
        if (invalid) deps.sessionManager.markExpired();
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                authenticated: false,
                reason: invalid
                  ? 'Session expired. Call aula_login.'
                  : `Ping failed (${errorMessage(err)}); session kept, will retry automatically.`,
                sessionAge: deps.sessionManager.getSessionAge(),
              }),
            },
          ],
        };
      }
    }
  );
}
