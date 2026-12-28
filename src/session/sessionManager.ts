import fs from 'fs';
import path from 'path';
import { config } from '../config.js';
import type { ISessionIdProvider } from '@ilenhart/aula-apiclient-ts';
import type { AulaTokens } from '../lib/oauth.js';

export interface StoredSession {
  phpsessid: string;
  /** Missing in files written before token login; those need a new login. */
  tokens?: AulaTokens;
  lastPinged: number;
  createdAt: number;
  status: 'active' | 'expired' | 'reauth_pending';
}

/**
 * File-based session store that implements ISessionIdProvider from AulaAPIClient.
 * Persists the tokens and PHPSESSID to data/session.json so they survive restarts.
 */
export class SessionManager implements ISessionIdProvider {
  private filePath: string;

  constructor(filePath?: string) {
    this.filePath = filePath || path.join(config.dataDir, 'session.json');
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
  }

  // --- ISessionIdProvider interface ---

  getKnownAulaSessionId = async (): Promise<string> => {
    const session = this.read();
    return session?.phpsessid || '';
  };

  setKnownAulaSessionId = async (aulaSessionId: string): Promise<void> => {
    const current = this.read();
    // Aula also hands out a new id when it rejects a session, so this must not
    // touch the status or the tokens.
    this.write({
      status: 'active',
      createdAt: Date.now(),
      ...current,
      phpsessid: aulaSessionId,
      lastPinged: Date.now(),
    });
  };

  // --- Tokens ---

  getTokens(): AulaTokens | null {
    return this.read()?.tokens ?? null;
  }

  /** Store renewed tokens for the current login. */
  saveTokens(tokens: AulaTokens): void {
    const current = this.read();
    this.write({
      phpsessid: current?.phpsessid ?? '',
      lastPinged: current?.lastPinged ?? 0,
      createdAt: current?.createdAt ?? Date.now(),
      status: 'active',
      tokens,
    });
  }

  /** Start over with the tokens from a new MitID login. */
  startLogin(tokens: AulaTokens): void {
    this.write({ phpsessid: '', lastPinged: 0, createdAt: Date.now(), status: 'active', tokens });
  }

  // --- Helpers ---

  getSession(): StoredSession | null {
    return this.read();
  }

  isSessionAvailable(): boolean {
    const session = this.read();
    return !!session?.tokens && session.status === 'active';
  }

  updateLastPinged(): void {
    const current = this.read();
    if (!current) return;
    current.lastPinged = Date.now();
    this.write(current);
  }

  markExpired(): void {
    const current = this.read();
    if (!current) return;
    current.status = 'expired';
    this.write(current);
  }

  clearSession(): void {
    if (fs.existsSync(this.filePath)) {
      fs.unlinkSync(this.filePath);
    }
  }

  getSessionAge(): string | null {
    const session = this.read();
    if (!session) return null;
    const ageMs = Date.now() - session.createdAt;
    const hours = Math.floor(ageMs / (1000 * 60 * 60));
    const minutes = Math.floor((ageMs % (1000 * 60 * 60)) / (1000 * 60));
    if (hours > 0) return `${hours}h ${minutes}m`;
    return `${minutes}m`;
  }

  // --- Private file I/O (atomic writes) ---

  private read(): StoredSession | null {
    try {
      if (!fs.existsSync(this.filePath)) return null;
      const data = fs.readFileSync(this.filePath, 'utf-8');
      return JSON.parse(data) as StoredSession;
    } catch {
      return null;
    }
  }

  private write(session: StoredSession): void {
    const tmpPath = this.filePath + '.tmp';
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(session, null, 2), { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      throw err;
    }
  }
}
