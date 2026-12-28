import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { SessionManager } from '../session/sessionManager.js';
import type { AulaAPIClient } from '@ilenhart/aula-apiclient-ts';
import type { ConnectionManager } from '../lib/connection.js';
import { createLoginRequest, exchangeCode, parseCallbackUrl } from '../lib/oauth.js';
import { errorMessage, isLoginRequiredError } from '../lib/errors.js';

/** Started logins: state → PKCE verifier. In memory only. */
const pendingLogins = new Map<string, { verifier: string; startedAt: number }>();
const LOGIN_TTL_MS = 30 * 60_000;

/**
 * Register authentication tools on the MCP server.
 *
 * Tools:
 * - aula_login: Returns a MitID login link, or "already authenticated"
 * - aula_complete_login: Finishes the login with the address the browser ended on
 * - aula_session_status: Lightweight check if session is valid
 */
export function registerAuthTools(
  server: McpServer,
  deps: {
    sessionManager: SessionManager;
    getAulaClient: () => Promise<AulaAPIClient | null>;
    connection: ConnectionManager<AulaAPIClient>;
  }
) {
  // ── aula_login ──────────────────────────────────────────────────────
  server.registerTool(
    'aula_login',
    {
      description: 'Start Aula authentication. If a valid session exists, confirms it. Otherwise returns a login link for the user to open in their own browser; finish with aula_complete_login. Sessions renew themselves, so this is rarely needed.',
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
        // Session was rejected by Aula — fall through to a new login
      }

      const now = Date.now();
      for (const [state, login] of pendingLogins) {
        if (now - login.startedAt > LOGIN_TTL_MS) pendingLogins.delete(state);
      }
      const login = createLoginRequest();
      pendingLogins.set(login.state, { verifier: login.verifier, startedAt: now });

      return {
        content: [
          {
            type: 'text' as const,
            text: `A MitID login is needed. Give the user this link and these steps:

${login.url}

1. Open the link in a browser, preferably on a computer (on a phone the Aula app may take over the last step).
2. Log in with MitID as a guardian.
3. The browser ends on an almost empty page with a "Fortsæt login" button. That is expected; do not press it.
4. Copy the whole address from the address bar (it starts with https://app-private.aula.dk or https://app-redirect.aula.dk) and paste it here right away; it works once and only for a short time.

Then call aula_complete_login with that address.`,
          },
        ],
      };
    }
  );

  // ── aula_complete_login ─────────────────────────────────────────────
  server.registerTool(
    'aula_complete_login',
    {
      description: 'Finish a login started with aula_login, using the address the browser ended on after MitID.',
      inputSchema: {
        callback_url: z
          .string()
          .describe('The full address, starting with https://app-private.aula.dk or https://app-redirect.aula.dk'),
      },
    },
    async ({ callback_url }) => {
      const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });

      const callback = parseCallbackUrl(callback_url);
      if (!callback) {
        return fail('That address has no login code. It must be the full address the browser ended on after MitID.');
      }
      const login = pendingLogins.get(callback.state);
      if (!login || Date.now() - login.startedAt > LOGIN_TTL_MS) {
        return fail('That address does not belong to a login in progress. Call aula_login and use the new link.');
      }

      try {
        const tokens = await exchangeCode(callback.code, login.verifier);
        pendingLogins.delete(callback.state);
        deps.sessionManager.startLogin(tokens);
      } catch (err) {
        return fail(
          isLoginRequiredError(err)
            ? 'Aula refused the login code; it has expired or was already used. Call aula_login and try again.'
            : `Could not finish the login: ${errorMessage(err)}. Try the same address again.`
        );
      }

      const client = await deps.connection.reconnect();
      if (!client) {
        return fail(
          `The login is stored, but Aula could not be reached (${deps.connection.lastError || 'no answer'}). The server keeps trying by itself.`
        );
      }
      return {
        content: [
          {
            type: 'text' as const,
            text: 'Logged in to Aula. The session now renews itself. You can use all Aula tools.',
          },
        ],
      };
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

      if (!session?.tokens) {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({ authenticated: false, reason: 'No login stored. Call aula_login.' }),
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

      // Prove the session with a live request; a dead one is replaced on the way
      await deps.connection.keepaliveTick();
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
                  ? 'Aula no longer accepts the stored login. Call aula_login.'
                  : `Aula not reachable right now; reconnecting automatically. Last error: ${deps.connection.lastError || 'none'}`,
                sessionAge: deps.sessionManager.getSessionAge(),
              }),
            },
          ],
        };
      }

      const lastError = deps.connection.lastError;
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              authenticated: true,
              connection: deps.connection.state,
              ...(lastError && { warning: `Last check failed: ${lastError}. Retrying automatically.` }),
              loginAge: deps.sessionManager.getSessionAge(),
              lastPinged: new Date(deps.sessionManager.getSession()?.lastPinged ?? 0).toISOString(),
            }),
          },
        ],
      };
    }
  );
}
