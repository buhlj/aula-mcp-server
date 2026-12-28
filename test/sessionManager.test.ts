import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionManager } from '../src/session/sessionManager.js';

function tempStore() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aula-session-')), 'session.json');
  return { file, store: new SessionManager(file) };
}
const tokens = { accessToken: 'a', refreshToken: 'r', expiresAt: 1 };

test('a new session id keeps the tokens, also after a restart', async () => {
  const { file, store } = tempStore();
  store.startLogin(tokens);
  await store.setKnownAulaSessionId('s1');
  const reopened = new SessionManager(file);
  assert.deepEqual(reopened.getTokens(), tokens);
  assert.equal(await reopened.getKnownAulaSessionId(), 's1');
  assert.equal(reopened.isSessionAvailable(), true);
});

test('a session id from Aula does not revive an expired login', async () => {
  const { store } = tempStore();
  store.startLogin(tokens);
  store.markExpired();
  await store.setKnownAulaSessionId('s2');
  assert.equal(store.isSessionAvailable(), false);
});

test('a file from before token login needs a new login', () => {
  const { file, store } = tempStore();
  fs.writeFileSync(file, JSON.stringify({ phpsessid: 'x', status: 'active', createdAt: 1, lastPinged: 1 }));
  assert.equal(store.isSessionAvailable(), false);
});
