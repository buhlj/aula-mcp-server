import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AulaAPIClient } from '@ilenhart/aula-apiclient-ts';
import { childParam, resolveChildren } from './children.js';
import { extractGroups, fetchGroupMembers, groupsByContextMethod, pickClassGroup, type AulaCall } from '../lib/groups.js';
import { errorMessage } from '../lib/errors.js';

type Child = ReturnType<AulaAPIClient['GetMyChildren']>[number];

/** Raw read-only call through the client's own session handling. */
function aulaCall(client: AulaAPIClient): AulaCall {
  const c = client as unknown as {
    callJsonApi: (method: string, parse: (json: string) => unknown) => Promise<unknown>;
  };
  return (method) => c.callJsonApi(method, (json) => JSON.parse(json));
}

/** The child's institution profile id, which is what group endpoints expect. */
function institutionProfileId(child: Child): number {
  return child.institutionProfile?.id ?? child.id;
}

/** The class name Aula shows for the child (e.g. "6.A"), when known. */
function className(child: Child): string | null {
  const p = child.institutionProfile as unknown as { metadata?: unknown; mainGroup?: unknown } | undefined;
  for (const v of [p?.metadata, p?.mainGroup]) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

async function groupsFor(client: AulaAPIClient, child: Child) {
  const body = await aulaCall(client)(groupsByContextMethod([institutionProfileId(child)]));
  return extractGroups(body, child.profileId);
}

const text = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] });
const notAuthenticated = {
  content: [{ type: 'text' as const, text: 'Not authenticated. Call aula_login first.' }],
  isError: true,
};

export function registerGroupTools(server: McpServer, getClient: () => Promise<AulaAPIClient | null>) {
  server.registerTool(
    'aula_list_groups',
    {
      description:
        "List the groups (class, choir, SFO/club, etc.) each child belongs to on Aula, with group ids. The child's class is marked isClass.",
      inputSchema: { child: childParam },
    },
    async ({ child }) => {
      const client = await getClient();
      if (!client) return notAuthenticated;
      try {
        const out = [];
        for (const c of resolveChildren(client, child)) {
          const groups = await groupsFor(client, c);
          const cls = pickClassGroup(groups, className(c));
          out.push({
            child: c.name,
            className: className(c),
            groups: groups.map((g) => ({ ...g, isClass: g.id === cls?.id })),
          });
        }
        return text(out);
      } catch (err) {
        return { content: [{ type: 'text' as const, text: `Error fetching groups: ${errorMessage(err)}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'aula_get_class_members',
    {
      description:
        "List the children in a child's class (or in any group by group_id), optionally with their guardians' names. Returns names and roles only — never phone numbers, e-mails or addresses.",
      inputSchema: {
        child: childParam,
        group_id: z.number().int().positive().optional().describe('A group id from aula_list_groups. Default: the child’s class.'),
        include_guardians: z.boolean().default(false).describe("Also list each child's guardians by name (default: false)"),
      },
    },
    async ({ child, group_id, include_guardians }) => {
      const client = await getClient();
      if (!client) return notAuthenticated;
      try {
        const call = aulaCall(client);
        if (group_id) {
          const members = await fetchGroupMembers(call, group_id, { includeGuardians: include_guardians });
          return text([{ groupId: group_id, count: members.length, members }]);
        }
        const out = [];
        for (const c of resolveChildren(client, child)) {
          const groups = await groupsFor(client, c);
          const cls = pickClassGroup(groups, className(c));
          if (!cls) {
            out.push({ child: c.name, error: 'Could not tell which group is the class. Use aula_list_groups and pass group_id.', groups });
            continue;
          }
          const members = await fetchGroupMembers(call, cls.id, { includeGuardians: include_guardians });
          out.push({ child: c.name, class: cls.name, groupId: cls.id, count: members.length, members });
        }
        return text(out);
      } catch (err) {
        return { content: [{ type: 'text' as const, text: `Error fetching class members: ${errorMessage(err)}` }], isError: true };
      }
    }
  );
}
