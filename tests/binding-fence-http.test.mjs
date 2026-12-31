#!/usr/bin/env node
// Binding revision / incarnation fences on the connector's control API (PATCH and DELETE /connections, GET /bots),
// against a fake daemon. Telegram is never reached: Node's fetch is pointed at a dead loopback proxy.
// - The revision is an opaque token `<incarnation>.<counter>`; a legacy route (no incarnation) gets a stable
//   `legacy-<hash>` incarnation.
// - PATCH requires the exact token; a stale counter or another incarnation is refused with binding_changed and
//   changes nothing; a match moves the counter and keeps the incarnation.
// - DELETE with a stale token is refused; with the current one it removes the route.
import assert from 'node:assert/strict';
import { aid } from './fixtures/agents.mjs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freePort } from './external-daemon.mjs';

const TG_STATE = mkdtempSync(join(tmpdir(), 'tg-binding-fence-'));
const FAKE_DAEMON_STATE = join(TG_STATE, 'fake-daemon-state');
const fakePort = await freePort();
const controlPort = await freePort();
const fakeUrl = `http://127.0.0.1:${fakePort}`;
const controlUrl = `http://127.0.0.1:${controlPort}`;
const INC = 'a'.repeat(24);
const OTHER_INC = 'b'.repeat(24);
const PEER = 'C'.repeat(64);
const routes = [['Legacy', '201', 'lease-legacy', {}], ['Fresh', '202', 'lease-fresh', { bindingIncarnation: INC, bindingRevision: 2 }]];
const routeByLease = new Map(routes.map(([name, , lease]) => [lease, name]));
const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

const fakeDaemon = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', fakeUrl);
  if (req.method === 'GET' && url.pathname === '/state-dir') return json(res, 200, { stateDir: FAKE_DAEMON_STATE, version: '2.0.1', compat: 2 });
  if (req.method === 'GET' && url.pathname === '/identities') return json(res, 200, { identities: routes.map(([name]) => ({ name })) });
  if (req.method === 'GET' && /\/identities\/[^/]+\/notifications/.test(url.pathname)) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    return json(res, 200, { cursor: 0, events: [] });
  }
  if (req.method !== 'POST' || !url.pathname.startsWith('/api/v1/')) return json(res, 404, { error: 'not found' });
  let body = '';
  for await (const chunk of req) body += chunk;
  const args = body ? JSON.parse(body) : {};
  const op = url.pathname.slice('/api/v1/'.length);
  const route = routeByLease.get(String(req.headers['x-ours-lease-token'] ?? '')) ?? '';
  if (op === 'chooseIdentity') return json(res, 200, { name: args.name, cid: route.padEnd(64, 'A').slice(0, 64), switchedFrom: null });
  if (op === 'currentIdentity') return json(res, 200, { name: route, principalCid: 'D'.repeat(64) });
  if (op === 'releaseLease') return json(res, 200, { released: route ? [route] : [] });
  if (op === 'removeIdentity') return json(res, 200, { name: args.name, kind: 'permanent' });
  if (op === 'listIncomingMessages' || op === 'listIncomingFiles') return json(res, 200, []);
  if (op === 'listHistory') return json(res, 200, { items: [], next_cursor: null });
  if (op === 'listContacts') return json(res, 200, { contacts: [], pending: [], roots: {}, degraded: [], renames: {} });
  return json(res, 200, {});
});
await new Promise((resolveListen, reject) => { fakeDaemon.once('error', reject); fakeDaemon.listen(fakePort, '127.0.0.1', resolveListen); });

writeFileSync(join(TG_STATE, 'bots.json'), JSON.stringify({
  v: 1, bots: { fixture: { name: 'fixture', token: '1:test-token', username: 'fixture_bot', createdAt: new Date(0).toISOString() } },
}), { mode: 0o600 });
for (const [name, chatId, leaseToken, extra] of routes) {
  const dir = join(TG_STATE, name);
  mkdirSync(dir);
  writeFileSync(join(dir, 'connection.json'), JSON.stringify({
    v: 1, name, botName: 'fixture', chatId, threadId: '', label: '', bio: '', payloadMode: 'plain', deniedMessage: '',
    peerCid: '', peerAgentId: '', identityId: aid(name), leaseToken, createdAt: new Date(0).toISOString(), ...extra,
  }), { mode: 0o600 });
}

const connector = spawn(process.execPath, ['--import', 'tsx', 'src/connector.ts'], {
  cwd: new URL('..', import.meta.url),
  env: {
    ...process.env,
    OURS_TG_DAEMON_URL: fakeUrl, OURS_TG_DAEMON_STATE_DIR: FAKE_DAEMON_STATE, OURS_TG_STATE_DIR: TG_STATE,
    OURS_TG_CONTROL_PORT: String(controlPort), OURS_TG_POLL_TIMEOUT: '1', OURS_TG_CONNECT_TIMEOUT_MS: '10', OURS_TG_FETCH_RETRIES: '0',
    // Telegram is never reached: every non-loopback fetch goes to a dead loopback proxy.
    NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
connector.stdout.on('data', (chunk) => { output += chunk; });
connector.stderr.on('data', (chunk) => { output += chunk; });
let exited = null;
const exit = new Promise((resolveExit) => connector.once('exit', (code, signal) => { exited = { code, signal }; resolveExit(exited); }));
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const meta = (name) => JSON.parse(readFileSync(join(TG_STATE, name, 'connection.json'), 'utf8'));
const call = async (method, path, body) => {
  const response = await fetch(controlUrl + path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, body: await response.json() };
};
const target = { kind: 'agent', id: 'Developer', peerCid: PEER, peerAgentId: aid('Developer'), label: 'Developer' };

try {
  const deadline = Date.now() + 30_000;
  let health = null;
  while (Date.now() < deadline) {
    if (exited) throw new Error(`connector exited early (${JSON.stringify(exited)}):\n${output}`);
    try { const response = await fetch(`${controlUrl}/health`); if (response.ok) { health = await response.json(); if (health.connections === 2) break; } } catch { /* starting */ }
    await sleep(100);
  }
  assert.equal(health?.connections, 2, `expected both routes restored:\n${output}`);

  // Listing: opaque tokens; the legacy route's incarnation is derived and stable, the fresh one is its own.
  const listed = await call('GET', '/bots');
  const chats = Object.fromEntries(listed.body.bots[0].chats.map((chat) => [chat.route, chat.revision]));
  assert.match(chats.Legacy, /^legacy-[0-9a-f]{16}\.0$/);
  assert.equal(chats.Fresh, `${INC}.2`);
  assert.equal((await call('GET', '/bots')).body.bots[0].chats.find((chat) => chat.route === 'Legacy').revision, chats.Legacy, 'legacy token is stable');

  // PATCH: token required; a stale counter or another incarnation changes nothing.
  assert.equal((await call('PATCH', '/connections/Fresh', { target })).status, 400);
  for (const stale of [`${INC}.1`, `${OTHER_INC}.2`, '2']) {
    const refused = await call('PATCH', '/connections/Fresh', { target, expectedRevision: stale });
    assert.equal(refused.status, 409, stale);
    assert.equal(refused.body.error, 'binding_changed');
    assert.equal(refused.body.connection.revision, `${INC}.2`);
    assert.equal(meta('Fresh').bindingRevision, 2);
    assert.equal(meta('Fresh').peerCid, '');
  }
  const moved = await call('PATCH', '/connections/Fresh', { target, expectedRevision: `${INC}.2` });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.connection.revision, `${INC}.3`);
  assert.deepEqual([meta('Fresh').bindingIncarnation, meta('Fresh').bindingRevision, meta('Fresh').peerCid], [INC, 3, PEER]);

  // A legacy route keeps its derived incarnation and is persisted with it on its first change.
  const legacyMoved = await call('PATCH', '/connections/Legacy', { target, expectedRevision: chats.Legacy });
  assert.equal(legacyMoved.status, 200, JSON.stringify(legacyMoved.body));
  assert.equal(legacyMoved.body.connection.revision, chats.Legacy.replace(/\.0$/, '.1'));
  assert.equal(meta('Legacy').bindingIncarnation, chats.Legacy.replace(/\.0$/, ''));

  // DELETE: a stale token is refused and keeps the route; the current one removes it.
  const staleDelete = await call('DELETE', `/connections/Fresh?expectedRevision=${encodeURIComponent(`${INC}.2`)}`);
  assert.equal(staleDelete.status, 409);
  assert.equal(staleDelete.body.error, 'binding_changed');
  assert.ok(existsSync(join(TG_STATE, 'Fresh', 'connection.json')));
  const removed = await call('DELETE', `/connections/Fresh?expectedRevision=${encodeURIComponent(`${INC}.3`)}`);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(existsSync(join(TG_STATE, 'Fresh')), false);
  console.log('ok binding-fence-http');
} finally {
  connector.kill('SIGTERM');
  await Promise.race([exit, sleep(5000)]);
  if (!exited) connector.kill('SIGKILL');
  await new Promise((resolveClose) => fakeDaemon.close(resolveClose));
  rmSync(TG_STATE, { recursive: true, force: true });
}
