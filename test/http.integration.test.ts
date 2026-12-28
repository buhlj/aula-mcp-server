/**
 * Starts the built server (dist/index.js) in HTTP mode without an Aula
 * session and talks MCP to it over HTTP. Needs `npm run build` first; skipped
 * when dist/ is missing.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname ?? path.dirname(new URL(import.meta.url).pathname), '..');
const entry = path.join(root, 'dist', 'index.js');
const built = fs.existsSync(entry);
const token = 'test-token-0123456789abcdefghij';
const port = 17878 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
let proc: ChildProcess | null = null;
let dataDir = '';

async function waitForHealth(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}

/** Streamable HTTP may answer as JSON or as an SSE stream; return the JSON-RPC message. */
async function rpc(method: string, params: unknown = {}, id = 1, auth = `Bearer ${token}`) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: auth },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const body = await res.text();
  const json = body.trimStart().startsWith('{')
    ? body
    : body.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('');
  return { status: res.status, message: json ? JSON.parse(json) : null };
}

const initParams = { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } };

before(async () => {
  if (!built) return;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aula-mcp-test-'));
  proc = spawn(process.execPath, [entry, '--http'], {
    env: { ...process.env, AULA_MCP_TOKEN: token, AULA_MCP_PORT: String(port), AULA_DATA_DIR: dataDir },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  await waitForHealth();
});

after(() => {
  proc?.kill();
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

test('health endpoint answers', { skip: !built && 'run npm run build first' }, async () => {
  const r = await fetch(`${base}/health`);
  assert.equal(await r.text(), 'ok');
});

test('requests without the token are refused', { skip: !built && 'run npm run build first' }, async () => {
  const { status } = await rpc('initialize', initParams, 1, 'Bearer wrong');
  assert.equal(status, 401);
});

test('the token also works as the last path segment', { skip: !built && 'run npm run build first' }, async () => {
  const res = await fetch(`${base}/mcp/${token}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: initParams }),
  });
  assert.equal(res.status, 200);
});

test('lists all tools, including the new group tools', { skip: !built && 'run npm run build first' }, async () => {
  const { message } = await rpc('tools/list', {}, 2);
  const names: string[] = message.result.tools.map((t: { name: string }) => t.name);
  for (const name of [
    'aula_login',
    'aula_complete_login',
    'aula_session_status',
    'aula_list_children',
    'aula_get_posts',
    'aula_list_groups',
    'aula_get_class_members',
  ]) {
    assert.ok(names.includes(name), `missing ${name}`);
  }
});

test('without a session, data tools ask for login instead of crashing', { skip: !built && 'run npm run build first' }, async () => {
  const { message } = await rpc('tools/call', { name: 'aula_get_class_members', arguments: {} }, 3);
  assert.equal(message.result.isError, true);
  assert.match(message.result.content[0].text, /aula_login/);
});

test('session status reports no session', { skip: !built && 'run npm run build first' }, async () => {
  const { message } = await rpc('tools/call', { name: 'aula_session_status', arguments: {} }, 4);
  assert.match(message.result.content[0].text, /"authenticated":false/);
});

test('login gives a link, and a callback from another login is refused', { skip: !built && 'run npm run build first' }, async () => {
  const login = await rpc('tools/call', { name: 'aula_login', arguments: {} }, 5);
  assert.match(login.message.result.content[0].text, /https:\/\/login\.aula\.dk\/\S+code_challenge=/);
  const done = await rpc(
    'tools/call',
    { name: 'aula_complete_login', arguments: { callback_url: 'https://app-private.aula.dk/?code=x&state=unknown' } },
    6
  );
  assert.equal(done.message.result.isError, true);
  assert.match(done.message.result.content[0].text, /aula_login/);
});
