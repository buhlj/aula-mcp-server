import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  contactListMethod,
  extractGroups,
  fetchGroupMembers,
  groupsByContextMethod,
  pickClassGroup,
  toMember,
} from '../src/lib/groups.js';

// Shapes modelled on Aula answers (names invented).
const contexts = {
  status: { code: 0, message: 'OK' },
  data: [
    {
      profileId: 111,
      groups: [
        { id: 5001, name: '6.A', mainGroup: true, uniGroupType: 'Hovedgruppe', institutionName: 'Testskolen' },
        { id: 5002, name: 'Kor', mainGroup: false },
      ],
    },
    { profileId: 222, groups: [{ id: 6001, name: '2.B', mainGroup: true }] },
  ],
};

test('builds the Aula method strings', () => {
  assert.equal(groupsByContextMethod([1, 2]), 'groups.getGroupsByContext&childInstitutionProfileIds[]=1&childInstitutionProfileIds[]=2');
  assert.equal(contactListMethod(5001, 2), 'profiles.getContactlist&groupId=5001&filter=child&field=name&order=asc&page=2');
});

test('extractGroups picks the child context by profile id', () => {
  assert.deepEqual(extractGroups(contexts, 222).map((g) => g.name), ['2.B']);
  assert.deepEqual(extractGroups(contexts, 111).map((g) => g.id), [5001, 5002]);
});

test('extractGroups falls back to all contexts and accepts bare lists', () => {
  assert.equal(extractGroups(contexts, 999).length, 3);
  assert.deepEqual(extractGroups({ data: [{ id: 1, name: 'X' }] }).map((g) => g.name), ['X']);
  assert.deepEqual(extractGroups({ data: { groups: [{ id: '7', name: 'Y' }] } }).map((g) => g.id), [7]);
  assert.deepEqual(extractGroups({ data: null }), []);
});

test('pickClassGroup prefers the class name, then the main group', () => {
  const groups = extractGroups(contexts, 111);
  assert.equal(pickClassGroup(groups, '6a')?.id, 5001);
  assert.equal(pickClassGroup(groups, 'Kor')?.id, 5002);
  assert.equal(pickClassGroup(groups, null)?.id, 5001);
  assert.equal(pickClassGroup([], '6.A'), null);
});

test('toMember never passes on contact details', () => {
  const row = {
    fullName: 'Anna Andersen',
    role: 'child',
    mobilePhoneNumber: '12345678',
    email: 'a@example.com',
    address: { street: 'Vej 1' },
    relations: [
      { firstName: 'Bo', lastName: 'Andersen', mobilePhoneNumber: '87654321' },
      { fullName: 'Cille Andersen', email: 'c@example.com' },
    ],
  };
  const m = toMember(row, true)!;
  assert.deepEqual(m, { name: 'Anna Andersen', role: 'child', guardians: ['Bo Andersen', 'Cille Andersen'] });
  assert.deepEqual(toMember(row, false), { name: 'Anna Andersen', role: 'child' });
  assert.equal(JSON.stringify(m).includes('1234'), false);
  assert.equal(toMember({ role: 'child' }, true), null);
});

test('fetchGroupMembers pages until empty, de-duplicates and sorts', async () => {
  const calls: string[] = [];
  const pages: Record<number, unknown[]> = {
    1: [{ fullName: 'Ørn Østergaard', role: 'child' }, { fullName: 'Bent B', role: 'child' }],
    2: [{ fullName: 'Anna A', role: 'child' }, { fullName: 'Bent B', role: 'child' }],
    3: [],
  };
  const members = await fetchGroupMembers(async (method) => {
    calls.push(method);
    const page = Number(new URLSearchParams(method.split('&').slice(1).join('&')).get('page'));
    return { data: pages[page] ?? [] };
  }, 5001);
  assert.deepEqual(members.map((m) => m.name), ['Anna A', 'Bent B', 'Ørn Østergaard']);
  assert.equal(calls.length, 3);
});

test('fetchGroupMembers stops when Aula repeats a page', async () => {
  let n = 0;
  const members = await fetchGroupMembers(async () => {
    n++;
    return { data: [{ fullName: 'Same Kid', role: 'child' }] };
  }, 1);
  assert.equal(n, 2);
  assert.equal(members.length, 1);
});
