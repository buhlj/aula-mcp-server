/**
 * Keeps one logged-in Aula client alive and reconnects it automatically.
 *
 * - On start, restores the stored session (retrying while the network is not
 *   up yet, e.g. right after Windows boots).
 * - A keepalive timer pings Aula; transient failures are retried, and only a
 *   real "session invalid" answer marks the session expired.
 * - When the client is lost for a transient reason, reconnects with
 *   exponential backoff, and also on demand when a tool needs the client.
 *
 * A dead session cannot be revived without a new MitID scan; in that state
 * getClient() returns null and the tools tell Claude to call aula_login.
 *
 * Kept free of runtime dependencies so it can be unit tested with fakes.
 */

export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'expired';

export interface ConnectionDeps<C> {
  /** Create and log in a new client from the stored session. */
  init: () => Promise<C>;
  /** Cheap request that proves the session still works. */
  ping: (client: C) => Promise<void>;
  /** True when a session is stored and not marked expired. */
  hasStoredSession: () => boolean;
  markExpired: () => void;
  isSessionInvalid: (err: unknown) => boolean;
  onPinged?: () => void;
  log?: (msg: string) => void;
  /** Timer hooks, replaceable in tests. Return a cancel function. */
  setTimer?: (fn: () => void, ms: number) => () => void;
  setRepeating?: (fn: () => void, ms: number) => () => void;
}

export interface ConnectionOptions {
  keepaliveMs: number;
  /** First retry delay after a transient failure; doubles up to maxBackoffMs. */
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** How long a tool call waits for an on-demand reconnect. */
  connectTimeoutMs?: number;
}

const defaultSetTimer = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

const defaultSetRepeating = (fn: () => void, ms: number) => {
  const t = setInterval(fn, ms);
  t.unref?.();
  return () => clearInterval(t);
};

export class ConnectionManager<C> {
  private deps: ConnectionDeps<C>;
  private opts: Required<ConnectionOptions>;
  private client: C | null = null;
  private _state: ConnectionState = 'disconnected';
  private inflight: Promise<C | null> | null = null;
  private failures = 0;
  private cancelRetry: (() => void) | null = null;
  private cancelKeepalive: (() => void) | null = null;
  private _lastError: string | null = null;

  constructor(deps: ConnectionDeps<C>, opts: ConnectionOptions) {
    this.deps = deps;
    this.opts = {
      baseBackoffMs: 5_000,
      maxBackoffMs: 5 * 60_000,
      connectTimeoutMs: 20_000,
      ...opts,
    };
  }

  get state(): ConnectionState {
    return this._state;
  }

  get lastError(): string | null {
    return this._lastError;
  }

  /** The current client without trying to reconnect. */
  get current(): C | null {
    return this.client;
  }

  /** Restore the stored session (if any) and start the keepalive timer. */
  start(): Promise<C | null> {
    this.startKeepalive();
    if (!this.deps.hasStoredSession()) {
      this._state = 'expired';
      return Promise.resolve(null);
    }
    return this.connect();
  }

  stop(): void {
    this.cancelKeepalive?.();
    this.cancelKeepalive = null;
    this.cancelRetry?.();
    this.cancelRetry = null;
  }

  /** Use a client that was just logged in (after a MitID scan). */
  setClient(client: C): void {
    this.client = client;
    this._state = 'connected';
    this.failures = 0;
    this._lastError = null;
    this.cancelRetry?.();
    this.cancelRetry = null;
    this.startKeepalive();
  }

  /**
   * The client for a tool call. Reconnects on demand when the session is
   * stored but the client was lost; returns null when a new login is needed
   * or the reconnect did not finish within connectTimeoutMs.
   */
  async getClient(): Promise<C | null> {
    if (this.client) return this.client;
    if (!this.deps.hasStoredSession()) {
      this._state = 'expired';
      return null;
    }
    let timer: (() => void) | null = null;
    const timeout = new Promise<null>((resolve) => {
      timer = (this.deps.setTimer ?? defaultSetTimer)(() => resolve(null), this.opts.connectTimeoutMs);
    });
    try {
      return await Promise.race([this.connect(), timeout]);
    } finally {
      (timer as (() => void) | null)?.();
    }
  }

  /** Single-flight connect; concurrent callers share one attempt. */
  connect(): Promise<C | null> {
    if (this.client) return Promise.resolve(this.client);
    if (this.inflight) return this.inflight;
    this.cancelRetry?.();
    this.cancelRetry = null;
    this._state = 'connecting';
    this.inflight = this.deps
      .init()
      .then((client) => {
        this.setClient(client);
        this.log('Aula session restored');
        return client;
      })
      .catch((err) => {
        this.handleFailure(err, 'connect');
        return null;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  /** One keepalive round. Public so tests can drive it. */
  async keepaliveTick(): Promise<void> {
    const client = this.client;
    if (!client) {
      // Lost for a transient reason: try again (cheap no-op when expired).
      if (this._state !== 'expired' && this._state !== 'connecting' && this.deps.hasStoredSession()) {
        await this.connect();
      }
      return;
    }
    try {
      await this.deps.ping(client);
      this.failures = 0;
      this._lastError = null;
      this.deps.onPinged?.();
    } catch (err) {
      this.handleFailure(err, 'ping');
    }
  }

  /** Delay before retry number n (1-based): base * 2^(n-1), capped. */
  backoffMs(n: number): number {
    return Math.min(this.opts.baseBackoffMs * 2 ** Math.max(0, n - 1), this.opts.maxBackoffMs);
  }

  private handleFailure(err: unknown, during: 'connect' | 'ping'): void {
    this._lastError = err instanceof Error ? err.message : String(err);
    if (this.deps.isSessionInvalid(err)) {
      this.log(`Aula session is no longer valid (${during}); a new MitID login is needed`);
      this.client = null;
      this._state = 'expired';
      this.failures = 0;
      this.deps.markExpired();
      return;
    }
    this.failures++;
    this.log(`Aula ${during} failed (attempt ${this.failures}): ${this._lastError}`);
    if (during === 'ping' && this.failures < 3) {
      // Keep the client; a single failed ping is often just a network blip.
      return;
    }
    this.client = null;
    this._state = 'disconnected';
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.cancelRetry) return;
    const delay = this.backoffMs(this.failures);
    this.log(`Reconnecting to Aula in ${Math.round(delay / 1000)}s`);
    this.cancelRetry = (this.deps.setTimer ?? defaultSetTimer)(() => {
      this.cancelRetry = null;
      void this.connect();
    }, delay);
  }

  private startKeepalive(): void {
    if (this.cancelKeepalive) return;
    this.cancelKeepalive = (this.deps.setRepeating ?? defaultSetRepeating)(() => {
      void this.keepaliveTick();
    }, this.opts.keepaliveMs);
  }

  private log(msg: string): void {
    this.deps.log?.(`[${new Date().toISOString()}] ${msg}`);
  }
}
