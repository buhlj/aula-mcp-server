/**
 * Aula's OAuth login (the one the Aula mobile app uses) and token renewal.
 *
 * The user logs in with MitID in their own browser and ends on a URL that
 * carries a one-time code. The code is exchanged for an access token and a
 * refresh token. A refresh token can be swapped for a new pair without MitID,
 * so a dead Aula session can be replaced automatically.
 *
 * Aula rotates the refresh token: each one works once, so a new pair must be
 * stored before it is used. This is an unofficial API and can change.
 */
import crypto from 'node:crypto';

const CLIENT_ID = '_99949a54b8b65423862aac1bf629599ed64231607a';
const SCOPE = 'aula-sensitive';
const REDIRECT_URI = 'https://app-private.aula.dk';
const AUTHORIZE_URL = 'https://login.aula.dk/simplesaml/module.php/oidc/authorize.php';
const TOKEN_URL = 'https://login.aula.dk/simplesaml/module.php/oidc/token.php';

const TIMEOUT_MS = 20_000;
const FIRST_API_VERSION = 25;
const MAX_VERSION_TRIES = 5;

export interface AulaTokens {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

/** Aula refused the refresh token or login code; only a new MitID login helps. */
export class LoginRequiredError extends Error {
  override name = 'LoginRequiredError';
}

/** The API refused the access token; a renewed one may still work. */
export class AccessTokenRejectedError extends Error {
  override name = 'AccessTokenRejectedError';
}

type Fetch = typeof fetch;

// ── Login ─────────────────────────────────────────────────────────────

export interface LoginRequest {
  url: string;
  state: string;
  verifier: string;
}

export function createLoginRequest(): LoginRequest {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const state = crypto.randomBytes(16).toString('base64url');
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    scope: SCOPE,
    redirect_uri: REDIRECT_URI,
    state,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  });
  return { url: `${AUTHORIZE_URL}?${params}`, state, verifier };
}

/**
 * Read code and state from the address the browser ends on. Aula first shows
 * https://app-private.aula.dk/?code=…&state=… and after 3 seconds moves on to
 * https://app-redirect.aula.dk/?returnUri=<base64 of that address>. Both work.
 */
export function parseCallbackUrl(input: string): { code: string; state: string } | null {
  let url: URL;
  try {
    url = new URL(input.trim());
    if (url.hostname === 'app-redirect.aula.dk') {
      // An unescaped "+" in the base64 text is read as a space.
      const encoded = (url.searchParams.get('returnUri') ?? '').replace(/ /g, '+');
      url = new URL(Buffer.from(encoded, 'base64').toString('utf-8'));
    }
  } catch {
    return null;
  }
  if (url.hostname !== 'app-private.aula.dk') return null;
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  return code && state ? { code, state } : null;
}

// ── Tokens ────────────────────────────────────────────────────────────

export function exchangeCode(code: string, verifier: string, fetchFn: Fetch = fetch): Promise<AulaTokens> {
  return requestTokens(
    { grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, code_verifier: verifier },
    undefined,
    fetchFn
  );
}

export function refreshTokens(refreshToken: string, fetchFn: Fetch = fetch): Promise<AulaTokens> {
  return requestTokens({ grant_type: 'refresh_token', refresh_token: refreshToken }, refreshToken, fetchFn);
}

async function requestTokens(
  params: Record<string, string>,
  fallbackRefreshToken: string | undefined,
  fetchFn: Fetch
): Promise<AulaTokens> {
  const res = await fetchFn(TOKEN_URL, {
    method: 'POST',
    headers: { Accept: 'application/json' },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...params }),
    redirect: 'manual',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;

  if (!res.ok) {
    // Only this explicit answer means the token is dead. Maintenance pages,
    // rate limits and server errors must not throw away a working login.
    if (body?.error === 'invalid_grant') {
      throw new LoginRequiredError('Aula no longer accepts the stored login');
    }
    throw new Error(`Aula token server answered HTTP ${res.status}`);
  }

  const refreshToken = body?.refresh_token ?? fallbackRefreshToken;
  if (typeof body?.access_token !== 'string' || typeof refreshToken !== 'string') {
    throw new Error('Aula token server gave an answer without tokens');
  }
  const expiresIn = Number(body.expires_in) || 0;
  return { accessToken: body.access_token, refreshToken, expiresAt: Date.now() + expiresIn * 1000 };
}

// ── Session ───────────────────────────────────────────────────────────

/** Open a new Aula web session with an access token; returns its PHPSESSID. */
export async function openSession(accessToken: string, apiUrl: string, fetchFn: Fetch = fetch): Promise<string> {
  for (let version = FIRST_API_VERSION; version < FIRST_API_VERSION + MAX_VERSION_TRIES; version++) {
    const base = `${apiUrl}v${version}/`;
    const login = new URLSearchParams({ method: 'profiles.getProfilesByLogin', access_token: accessToken });
    const res = await get(`${base}?${login}`, {}, fetchFn);
    if (res.status === 410) continue; // API version retired
    if (res.status === 401 || res.status === 403) {
      throw new AccessTokenRejectedError(`Aula refused the access token (HTTP ${res.status})`);
    }
    if (!res.ok) throw new Error(`Aula answered HTTP ${res.status} when opening a session`);

    const cookies = readCookies(res);
    const sessionId = cookies.get('PHPSESSID');
    if (!sessionId) throw new Error('Aula did not start a session');

    // Child-specific calls need the session to act as a guardian.
    const context = await get(
      `${base}?method=profiles.getProfileContext&portalrole=guardian`,
      { Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
      fetchFn
    );
    if (!context.ok) throw new Error(`Aula answered HTTP ${context.status} when selecting the guardian role`);
    return readCookies(context).get('PHPSESSID') ?? sessionId;
  }
  throw new Error('No working Aula API version found');
}

function get(url: string, headers: Record<string, string>, fetchFn: Fetch): Promise<Response> {
  return fetchFn(url, {
    headers: { Accept: 'application/json', ...headers },
    redirect: 'manual',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

function readCookies(res: Response): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const header of res.headers.getSetCookie()) {
    const pair = header.split(';', 1)[0];
    const eq = pair.indexOf('=');
    if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return cookies;
}
