import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { errorMessage } from '../lib/errors.js';
import type { AulaAPIClient } from '@ilenhart/aula-apiclient-ts';
import { childParam, forEachChild } from './children.js';

export function registerDailyTools(
  server: McpServer,
  getClient: () => Promise<AulaAPIClient | null>
) {
  server.registerTool(
    'aula_get_daily_overview',
    {
      description: "Get today's daily overview per child (attendance status, check-in/out times, notes).",
      inputSchema: { child: childParam },
    },
    async ({ child }) => {
      const client = await getClient();
      if (!client) {
        return {
          content: [{ type: 'text' as const, text: 'Not authenticated. Call aula_login first.' }],
          isError: true,
        };
      }

      try {
        const perChild = await forEachChild(client, child, (c) => client.GetDailyOverview(c.id));
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(perChild.map(({ child, result }) => ({ child, overview: result })), null, 2),
            },
          ],
        };
      } catch (err) {
        const message = errorMessage(err);
        return {
          content: [{ type: 'text' as const, text: `Failed to fetch daily overview: ${message}` }],
          isError: true,
        };
      }
    }
  );
}
