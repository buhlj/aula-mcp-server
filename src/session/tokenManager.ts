import { openSession, refreshTokens, AccessTokenRejectedError, LoginRequiredError, type AulaTokens } from '../lib/oauth.js';

/** Renew this long before the access token runs out. */
const EXPIRY_MARGIN_MS = 60_000;

export interface TokenStore {
  getTokens(): AulaTokens | null;
  /** Must be on disk when this returns: the old refresh token is already used up. */
  saveTokens(tokens: AulaTokens): void;
  setKnownAulaSessionId(sessionId: string): Promise<void>;
}

export interface TokenManagerDeps {
  refresh: (refreshToken: string) => Promise<AulaTokens>;
  openSession: (accessToken: string) => Promise<string>;
}

/** Keeps the stored tokens fresh and turns them into Aula sessions. */
export class TokenManager {
  private store: TokenStore;
  private deps: TokenManagerDeps;
  private refreshing: Promise<AulaTokens> | null = null;

  constructor(store: TokenStore, apiUrl: string, deps: Partial<TokenManagerDeps> = {}) {
    this.store = store;
    this.deps = { refresh: refreshTokens, openSession: (token) => openSession(token, apiUrl), ...deps };
  }

  /** A valid access token, renewed when needed. */
  async getAccessToken(): Promise<string> {
    const tokens = this.store.getTokens();
    if (!tokens) throw new LoginRequiredError('Not logged in to Aula');
    if (Date.now() < tokens.expiresAt - EXPIRY_MARGIN_MS) return tokens.accessToken;
    return (await this.refresh()).accessToken;
  }

  /** Start a new Aula session and store it. Needs no MitID. */
  async renewSession(): Promise<void> {
    let sessionId: string;
    try {
      sessionId = await this.deps.openSession(await this.getAccessToken());
    } catch (err) {
      if (!(err instanceof AccessTokenRejectedError)) throw err;
      sessionId = await this.deps.openSession((await this.refresh()).accessToken);
    }
    await this.store.setKnownAulaSessionId(sessionId);
  }

  /** Single-flight: a refresh token works once, so two calls must never race. */
  private refresh(): Promise<AulaTokens> {
    this.refreshing ??= (async () => {
      const tokens = this.store.getTokens();
      if (!tokens) throw new LoginRequiredError('Not logged in to Aula');
      const renewed = await this.deps.refresh(tokens.refreshToken);
      this.store.saveTokens(renewed);
      console.error(`[${new Date().toISOString()}] Aula tokens renewed`);
      return renewed;
    })().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }
}
