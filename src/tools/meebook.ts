import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AulaAPIClient } from '@ilenhart/aula-apiclient-ts';
import { childParam, forEachChild } from './children.js';

export function registerMeebookTools(
  server: McpServer,
  getClient: () => Promise<AulaAPIClient | null>
) {
  server.registerTool(
    'aula_get_meebook',
    {
      description: "Get MeeBook weekly plans and book lists per child's class. Includes lesson plans, learning goals, and assigned reading.",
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
        const perChild = await forEachChild(client, child, async () => {
          try {
            return await client.getMeeBookInformation();
          } catch (err) {
            // A child whose school doesn't use MeeBook shouldn't fail the whole call
            return { error: err instanceof Error ? err.message : String(err) };
          }
        });
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(perChild.map(({ child, result }) => ({ child, meebook: result })), null, 2),
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: 'text' as const, text: `Failed to fetch MeeBook data: ${message}` }],
          isError: true,
        };
      }
    }
  );
}
