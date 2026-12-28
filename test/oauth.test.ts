import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  AccessTokenRejectedError,
  LoginRequiredError,
  createLoginRequest,
  openSession,
  parseCallbackUrl,
  refreshTokens,
  type AulaTokens,
} from '../src/lib/oauth.js';
import { TokenManager } from '../src/session/tokenManager.js';

const json = (body: unknown, status = 200, cookies: string[] = []) =>
  new Response(JSON.stringify(body), { status, headers: cookies.map((c) => ['Set-Cookie', c] as [string, string]) });

/** Answers requests in order and records them. */
function fakeFetch(...answers: (() => Response)[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return answers[calls.length - 1]();
  }) as unknown as typeof fetch;
  return { fn, calls };
}

test('the login link carries a PKCE challenge for its verifier', () => {
  const login = createLoginRequest();
  const url = new URL(login.url);
  assert.equal(url.hostname, 'login.aula.dk');
  assert.equal(url.searchParams.get('state'), login.state);
  assert.equal(
    url.searchParams.get('code_challenge'),
    crypto.createHash('sha256').update(login.verifier).digest('base64url')
  );
});

test('the callback is read from both addresses the browser can end on', () => {
  const direct = 'https://app-private.aula.dk/?code=abc%2B1&state=s1';
  const wrapped = `https://app-redirect.aula.dk/?returnUri=${btoa(direct)}`;
  const expected = { code: 'abc+1', state: 's1' };
  assert.deepEqual(parseCallbackUrl(` ${direct}\n`), expected);
  assert.deepEqual(parseCallbackUrl(wrapped), expected);
});

test('other addresses are not accepted as a callback', () => {
  for (const url of [
    'nonsense',
    'https://evil.example/?code=a&state=b',
    'https://app-private.aula.dk/?state=b',
    `https://app-redirect.aula.dk/?returnUri=${btoa('https://evil.example/?code=a&state=b')}`,
  ]) {
    assert.equal(parseCallbackUrl(url), null, url);
  }
});

test('refresh returns the rotated token pair', async () => {
  const { fn, calls } = fakeFetch(() => json({ access_token: 'a2', refresh_token: 'r2', expires_in: 3600 }));
  const tokens = await refreshTokens('r1', fn);
  assert.equal(tokens.accessToken, 'a2');
  assert.equal(tokens.refreshToken, 'r2');
  assert.ok(tokens.expiresAt > Date.now() + 3_500_000);
  assert.equal((calls[0].init.body as URLSearchParams).get('refresh_token'), 'r1');
});

test('only invalid_grant means a new login; outages do not', async () => {
  await assert.rejects(refreshTokens('r', fakeFetch(() => json({ error: 'invalid_grant' }, 400)).fn), LoginRequiredError);
  for (const answer of [
    () => new Response('<html>maintenance</html>', { status: 503 }),
    () => new Response(null, { status: 302, headers: { Location: '/' } }),
    () => json({ error: 'server_error' }, 400),
    () => new Response('<html>ok</html>'),
  ]) {
    await assert.rejects(refreshTokens('r', fakeFetch(answer).fn), (err: Error) => !(err instanceof LoginRequiredError));
  }
});

test('openSession skips retired API versions and selects the guardian role', async () => {
  const { fn, calls } = fakeFetch(
    () => json({}, 410),
    () => json({}, 200, ['PHPSESSID=sess1; path=/; HttpOnly', 'Csrfp-Token=c1; path=/']),
    () => json({})
  );
  assert.equal(await openSession('tok', 'https://api/', fn), 'sess1');
  assert.match(calls[1].url, /v26\/\?method=profiles\.getProfilesByLogin&access_token=tok/);
  assert.match(calls[2].url, /getProfileContext&portalrole=guardian/);
  assert.doesNotMatch(calls[2].url, /access_token/);
  assert.equal((calls[2].init.headers as Record<string, string>).Cookie, 'PHPSESSID=sess1; Csrfp-Token=c1');
});

function managerHarness(expiresAt: number) {
  const events: string[] = [];
  let tokens: AulaTokens | null = { accessToken: 'a1', refreshToken: 'r1', expiresAt };
  const store = {
    getTokens: () => tokens,
    saveTokens: (t: AulaTokens) => {
      events.push(`save ${t.refreshToken}`);
      tokens = t;
    },
    setKnownAulaSessionId: async (id: string) => {
      events.push(`session ${id}`);
    },
  };
  const deps = {
    refresh: async (r: string) => {
      events.push(`refresh ${r}`);
      return { accessToken: 'a2', refreshToken: 'r2', expiresAt: Date.now() + 3_600_000 };
    },
    openSession: async (a: string) => {
      events.push(`open ${a}`);
      return `for-${a}`;
    },
  };
  return { events, deps, manager: new TokenManager(store, '', deps), store };
}

test('a valid access token opens a session without a refresh', async () => {
  const { manager, events } = managerHarness(Date.now() + 3_600_000);
  await manager.renewSession();
  assert.deepEqual(events, ['open a1', 'session for-a1']);
});

test('an expired access token is renewed, and stored before it is used', async () => {
  const { manager, events } = managerHarness(0);
  await manager.renewSession();
  assert.deepEqual(events, ['refresh r1', 'save r2', 'open a2', 'session for-a2']);
});

test('a refused access token is renewed once', async () => {
  const { events, deps, store } = managerHarness(Date.now() + 3_600_000);
  const manager = new TokenManager(store, '', {
    ...deps,
    openSession: async (a) => {
      if (a === 'a1') throw new AccessTokenRejectedError('no');
      return deps.openSession(a);
    },
  });
  await manager.renewSession();
  assert.deepEqual(events, ['refresh r1', 'save r2', 'open a2', 'session for-a2']);
});

test('concurrent callers use the one-time refresh token once', async () => {
  const { manager, events } = managerHarness(0);
  await Promise.all([manager.getAccessToken(), manager.getAccessToken(), manager.renewSession()]);
  assert.equal(events.filter((e) => e.startsWith('refresh')).length, 1);
});
