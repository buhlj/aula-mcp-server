import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConnectionManager, type ConnectionDeps } from '../src/lib/connection.js';
import { errorMessage, isLoginRequiredError, isSessionInvalidError } from '../src/lib/errors.js';

class InvalidSession extends Error {
  httpStatus = 403;
  constructor() {
    super('session invalid');
    this.name = 'AulaInvalidSessionError';
  }
}

class LoginRequired extends Error {
  override name = 'LoginRequiredError';
}

/** Fake timers: nothing runs until the test fires it. */
function harness(overrides: Partial<ConnectionDeps<string>> = {}) {
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const state = { stored: true, expiredMarks: 0, pings: 0, inits: 0, now: 1_000_000 };
  const deps: ConnectionDeps<string> = {
    init: async () => {
      state.inits++;
      return 'client';
    },
    ping: async () => {
      state.pings++;
    },
    hasStoredSession: () => state.stored,
    markExpired: () => {
      state.expiredMarks++;
      state.stored = false;
    },
    isSessionInvalid: isSessionInvalidError,
    isLoginRequired: isLoginRequiredError,
    now: () => state.now,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return () => {
        t.cancelled = true;
      };
    },
    setRepeating: () => () => {},
    ...overrides,
  };
  const conn = new ConnectionManager(deps, { keepaliveMs: 1000, baseBackoffMs: 100, maxBackoffMs: 1000, connectTimeoutMs: 50, verifyAfterMs: 500 });
  const pending = () => timers.filter((t) => !t.cancelled);
  return { conn, state, timers, pending };
}

test('start restores a stored session', async () => {
  const { conn, state } = harness();
  assert.equal(await conn.start(), 'client');
  assert.equal(conn.state, 'connected');
  assert.equal(state.inits, 1);
});

test('start without a stored session is expired and does not call init', async () => {
  const { conn, state } = harness();
  state.stored = false;
  assert.equal(await conn.start(), null);
  assert.equal(conn.state, 'expired');
  assert.equal(state.inits, 0);
});

test('network error at startup keeps the session and schedules a retry', async () => {
  let fail = true;
  const { conn, state, pending } = harness({
    init: async () => {
      if (fail) throw new TypeError("Cannot read properties of undefined (reading 'status')");
      return 'client';
    },
  });
  assert.equal(await conn.start(), null);
  assert.equal(conn.state, 'disconnected');
  assert.equal(state.expiredMarks, 0, 'session must not be marked expired on a network error');
  const retries = pending().filter((t) => t.ms === 100);
  assert.equal(retries.length, 1);

  fail = false;
  retries[0].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(conn.state, 'connected');
});

test('a refused refresh token marks the login expired and stops retrying', async () => {
  const { conn, state, pending } = harness({
    init: async () => {
      throw new LoginRequired();
    },
  });
  assert.equal(await conn.start(), null);
  assert.equal(conn.state, 'expired');
  assert.equal(state.expiredMarks, 1);
  assert.equal(pending().length, 0);
});

test('backoff doubles and is capped', () => {
  const { conn } = harness();
  assert.deepEqual([1, 2, 3, 4, 5, 10].map((n) => conn.backoffMs(n)), [100, 200, 400, 800, 1000, 1000]);
});

test('one failed ping keeps the client; three drop it and schedule a reconnect', async () => {
  let pingFails = false;
  const { conn, pending } = harness({
    ping: async () => {
      if (pingFails) throw new Error('ETIMEDOUT');
    },
  });
  await conn.start();
  pingFails = true;
  await conn.keepaliveTick();
  assert.equal(conn.current, 'client');
  await conn.keepaliveTick();
  await conn.keepaliveTick();
  assert.equal(conn.current, null);
  assert.equal(conn.state, 'disconnected');
  assert.equal(pending().length, 1);
});

test('a dead session is replaced at the next ping without a new login', async () => {
  const { conn, state } = harness({
    ping: async () => {
      throw new InvalidSession();
    },
  });
  await conn.start();
  await conn.keepaliveTick();
  assert.equal(conn.state, 'connected');
  assert.equal(state.inits, 2);
  assert.equal(state.expiredMarks, 0);
});

test('a tool call after idle time gets a new session when the old one died', async () => {
  const { conn, state } = harness({
    init: async () => `client${++state.inits}`,
    ping: async () => {
      throw new InvalidSession();
    },
  });
  await conn.start();
  assert.equal(await conn.getClient(), 'client1', 'recently proven: no check');
  state.now += 501;
  assert.equal(await conn.getClient(), 'client2');
});

test('reconnect replaces a working client', async () => {
  const { conn, state } = harness();
  await conn.start();
  assert.equal(await conn.reconnect(), 'client');
  assert.equal(state.inits, 2);
});

test('error messages do not contain the session id', () => {
  assert.equal(errorMessage(new Error('Invalid session. [SessionId: secret123]')), 'Invalid session.');
});

test('getClient reconnects on demand and concurrent callers share one attempt', async () => {
  let fail = true;
  const { conn, state } = harness({
    init: async () => {
      state.inits++;
      if (fail) throw new Error('ENOTFOUND www.aula.dk');
      return 'client';
    },
  });
  await conn.start();
  fail = false;
  const [a, b] = await Promise.all([conn.getClient(), conn.getClient()]);
  assert.equal(a, 'client');
  assert.equal(b, 'client');
  assert.equal(state.inits, 2, 'one failed start + one shared reconnect');
});

test('getClient gives up after connectTimeoutMs', async () => {
  const { conn, timers } = harness({
    init: () => new Promise(() => {}), // hangs
  });
  void conn.start();
  const p = conn.getClient();
  const timeout = timers.find((t) => t.ms === 50)!;
  timeout.fn();
  assert.equal(await p, null);
});

test('getClient returns null when a new login is needed', async () => {
  const { conn, state } = harness();
  state.stored = false;
  assert.equal(await conn.getClient(), null);
});

test('setClient after a MitID login resets the state', async () => {
  const { conn } = harness({
    init: async () => {
      throw new LoginRequired();
    },
  });
  await conn.start();
  conn.setClient('fresh');
  assert.equal(conn.state, 'connected');
  assert.equal(await conn.getClient(), 'fresh');
});

test('isSessionInvalidError only matches 401/403 session errors', () => {
  assert.equal(isSessionInvalidError(new InvalidSession()), true);
  const serverError = Object.assign(new Error('x'), { name: 'AulaInvalidSessionError', httpStatus: 502 });
  assert.equal(isSessionInvalidError(serverError), false);
  assert.equal(isSessionInvalidError(new Error('API connection failed')), false);
  assert.equal(isSessionInvalidError(undefined), false);
});
