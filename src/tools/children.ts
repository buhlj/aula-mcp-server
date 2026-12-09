import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AulaAPIClient } from '@ilenhart/aula-apiclient-ts';

/**
 * Multi-child support.
 *
 * The Aula API client scopes posts, calendar, gallery, daily overview and
 * MeeBook to its "current child". These helpers switch that child for the
 * duration of one call (serialized, since the client is shared) so a tool can
 * fetch data for one named child or for every child.
 */

export const childParam = z
  .string()
  .optional()
  .describe("Child's first name (partial match), or 'all' for every child. Default: all children.");

type Child = AulaAPIClient['CurrentChild'];

let lock: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = lock.then(fn, fn);
  lock = run.catch(() => {});
  return run;
}

export function listChildren(client: AulaAPIClient): Child[] {
  return client.GetMyChildren() ?? [];
}

export function resolveChildren(client: AulaAPIClient, child?: string): Child[] {
  const all = listChildren(client);
  if (!child || child.trim().toLowerCase() === 'all') return all;
  const needle = child.trim().toLowerCase();
  const match = all.filter((c) => c.name?.toLowerCase().includes(needle));
  if (match.length === 0) {
    throw new Error(`No child matching "${child}". Children: ${all.map((c) => c.name).join(', ')}`);
  }
  return match;
}

/** Run fn once per selected child, with that child (and its institution) made current. */
export async function forEachChild<T>(
  client: AulaAPIClient,
  child: string | undefined,
  fn: (c: Child) => Promise<T>
): Promise<{ child: string; result: T }[]> {
  const targets = resolveChildren(client, child);
  return serialized(async () => {
    const prevChild = client.CurrentChild;
    const prevInst = client.CurrentInstitution;
    const out: { child: string; result: T }[] = [];
    try {
      for (const c of targets) {
        client.SetMyCurrentChild(c.id);
        const inst = client.AllInstitutions?.find((i) => i.institutionCode === c.institutionCode);
        if (inst) client.SetMyCurrentInstitution(inst.id);
        out.push({ child: c.name, result: await fn(c) });
      }
    } finally {
      if (prevChild) client.CurrentChild = prevChild;
      if (prevInst) client.CurrentInstitution = prevInst;
    }
    return out;
  });
}

/** Merge per-child item lists, de-duplicating by id and recording which children each item concerns. */
export function mergeById<T extends { id: unknown }>(
  perChild: { child: string; result: T[] }[]
): (T & { children: string[] })[] {
  const byId = new Map<unknown, T & { children: string[] }>();
  for (const { child, result } of perChild) {
    for (const item of result) {
      const existing = byId.get(item.id);
      if (existing) {
        if (!existing.children.includes(child)) existing.children.push(child);
      } else {
        byId.set(item.id, { ...item, children: [child] });
      }
    }
  }
  return [...byId.values()];
}

export function registerChildrenTools(server: McpServer, getClient: () => Promise<AulaAPIClient | null>) {
  server.registerTool(
    'aula_list_children',
    {
      description: 'List all children on the logged-in Aula guardian profile (name, institution). Use the names with the `child` parameter of other tools.',
      inputSchema: {},
    },
    async () => {
      const client = await getClient();
      if (!client) {
        return { content: [{ type: 'text' as const, text: 'Not authenticated. Call aula_login first.' }], isError: true };
      }
      const children = listChildren(client).map((c) => ({
        name: c.name,
        shortName: c.shortName,
        institutionName: c.institutionProfile?.institutionName,
        institutionCode: c.institutionCode,
      }));
      return { content: [{ type: 'text' as const, text: JSON.stringify(children, null, 2) }] };
    }
  );
}
