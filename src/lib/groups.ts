/**
 * Groups (classes) and their members.
 *
 * Aula endpoints used (read-only):
 * - groups.getGroupsByContext&childInstitutionProfileIds[]=<id>  → the groups a child is in
 * - profiles.getContactlist&groupId=<id>&filter=child&page=<n>   → members of one group
 *
 * The contact list also carries phone numbers, e-mail and addresses — also of
 * people who have not consented to show them. We never pass those on: members
 * are reduced to names and roles.
 *
 * Pure functions with an injected `call`, so they can be unit tested.
 */

/** Calls one Aula API method (query string after `?method=`) and returns the parsed body. */
export type AulaCall = (method: string) => Promise<unknown>;

export interface AulaGroup {
  id: number;
  name: string;
  mainGroup: boolean;
  type?: string;
  institutionName?: string;
}

export interface GroupMember {
  name: string;
  role?: string;
  /** Guardians' names (only with includeGuardians). */
  guardians?: string[];
}

type Row = Record<string, unknown>;
const isRow = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Aula wraps answers as { status, data }; accept both wrapped and bare. */
export function unwrapData(body: unknown): unknown {
  return isRow(body) && 'data' in body ? body.data : body;
}

export function groupsByContextMethod(childInstitutionProfileIds: number[]): string {
  return ['groups.getGroupsByContext', ...childInstitutionProfileIds.map((id) => `childInstitutionProfileIds[]=${encodeURIComponent(String(id))}`)].join('&');
}

export function contactListMethod(groupId: number, page: number, filter = 'child'): string {
  const q = new URLSearchParams({ groupId: String(groupId), filter, field: 'name', order: 'asc', page: String(page) });
  return `profiles.getContactlist&${q.toString()}`;
}

function toGroup(g: unknown): AulaGroup | null {
  if (!isRow(g)) return null;
  const id = Number(g.id);
  if (!Number.isFinite(id) || typeof g.name !== 'string') return null;
  return {
    id,
    name: g.name,
    mainGroup: g.mainGroup === true,
    type: typeof g.uniGroupType === 'string' ? g.uniGroupType : typeof g.type === 'string' ? g.type : undefined,
    institutionName: typeof g.institutionName === 'string' ? g.institutionName : undefined,
  };
}

/**
 * Groups for one child from a groups.getGroupsByContext answer. Aula answers
 * with a list of contexts ({ profileId, groups: [...] }); a bare group list or
 * { groups } is accepted too.
 */
export function extractGroups(body: unknown, childProfileId?: number): AulaGroup[] {
  const data = unwrapData(body);
  let raw: unknown[] = [];
  if (Array.isArray(data)) {
    const contexts = data.filter((d) => isRow(d) && Array.isArray(d.groups)) as Row[];
    if (contexts.length > 0) {
      const mine =
        childProfileId !== undefined ? contexts.filter((c) => Number(c.profileId) === childProfileId) : [];
      raw = (mine.length > 0 ? mine : contexts).flatMap((c) => c.groups as unknown[]);
    } else {
      raw = data;
    }
  } else if (isRow(data) && Array.isArray(data.groups)) {
    raw = data.groups;
  }
  const seen = new Set<number>();
  const out: AulaGroup[] = [];
  for (const g of raw.map(toGroup)) {
    if (g && !seen.has(g.id)) {
      seen.add(g.id);
      out.push(g);
    }
  }
  return out;
}

/**
 * The child's class: the group named like the child's class (e.g. "6.A"),
 * else the one marked as main group, else the only group.
 */
export function pickClassGroup(groups: AulaGroup[], className?: string | null): AulaGroup | null {
  const norm = (s: string) => s.toLowerCase().replace(/[\s.]/g, '');
  if (className) {
    const exact = groups.find((g) => norm(g.name) === norm(className));
    if (exact) return exact;
  }
  const main = groups.filter((g) => g.mainGroup);
  if (main.length === 1) return main[0];
  if (groups.length === 1) return groups[0];
  return main[0] ?? null;
}

function rowName(r: Row): string | null {
  for (const key of ['fullName', 'name', 'displayName']) {
    if (typeof r[key] === 'string' && (r[key] as string).trim()) return (r[key] as string).trim();
  }
  const first = typeof r.firstName === 'string' ? r.firstName : '';
  const last = typeof r.lastName === 'string' ? r.lastName : '';
  const joined = `${first} ${last}`.trim();
  return joined || null;
}

/** Reduce a contact-list row to name, role and (optionally) guardian names. No contact details. */
export function toMember(row: unknown, includeGuardians: boolean): GroupMember | null {
  if (!isRow(row)) return null;
  const name = rowName(row);
  if (!name) return null;
  const member: GroupMember = { name };
  if (typeof row.role === 'string' && row.role) member.role = row.role;
  if (includeGuardians && Array.isArray(row.relations)) {
    const names = row.relations.filter(isRow).map(rowName).filter((n): n is string => !!n);
    if (names.length > 0) member.guardians = [...new Set(names)];
  }
  return member;
}

/** All pages of a group's contact list (1-based pages), stopping at an empty or repeated page. */
export async function fetchGroupMembers(
  call: AulaCall,
  groupId: number,
  opts: { filter?: string; includeGuardians?: boolean; maxPages?: number } = {}
): Promise<GroupMember[]> {
  const maxPages = opts.maxPages ?? 20;
  const members: GroupMember[] = [];
  const seen = new Set<string>();
  let previousFirst: string | null = null;
  for (let page = 1; page <= maxPages; page++) {
    const data = unwrapData(await call(contactListMethod(groupId, page, opts.filter ?? 'child')));
    if (!Array.isArray(data) || data.length === 0) break;
    const firstKey = JSON.stringify(data[0]);
    if (firstKey === previousFirst) break; // Aula repeated the last page
    previousFirst = firstKey;
    for (const row of data) {
      const m = toMember(row, opts.includeGuardians ?? false);
      if (!m) continue;
      const key = `${m.role ?? ''}|${m.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      members.push(m);
    }
  }
  return members.sort((a, b) => a.name.localeCompare(b.name, 'da'));
}
