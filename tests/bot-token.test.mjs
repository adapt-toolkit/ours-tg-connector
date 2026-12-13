#!/usr/bin/env node
// A bot whose token Telegram rejects reports itself unhealthy, and a replaced token repairs it in place:
// the running poll loop uses the new token on its next request and the bot is healthy again.
import assert from 'node:assert/strict';
import { TelegramClient } from '../src/telegram.ts';

const seen = [];
let accept = 'NEW';
const fetchImpl = async (url, init) => {
  const token = /\/bot([^/]+)\//.exec(String(url))?.[1];
  seen.push(token);
  if (init?.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  if (token !== accept) return new Response(JSON.stringify({ ok: false, description: 'Unauthorized' }), { status: 401 });
  // Like Telegram's long poll, an accepted getUpdates with nothing to deliver holds the request open (briefly here),
  // ending early only when the poll aborts it. An immediate empty answer never yields to timers (the mock does no
  // I/O), so the poll loop spun and starved this test's own timers (V4C: hung at 100% CPU after the token repair).
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 50);
    init?.signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
  if (init?.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
};

const client = new TelegramClient('OLD', 1, () => {}, {}, fetchImpl);
assert.deepEqual(client.health(), { healthy: true });
const polling = client.poll(() => {});
const until = async (check, ms = 8000) => {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 20)); }
};
// The revoked token is rejected: unhealthy, with a reason that names no token.
await until(() => !client.health().healthy);
assert.deepEqual(client.health(), { healthy: false, error: 'token_rejected' });
assert.ok(!JSON.stringify(client.health()).includes('OLD'));
// Replace it: the loop picks up the new token (after its backoff) and is healthy again.
client.replaceToken('NEW');
assert.deepEqual(client.health(), { healthy: true });
await until(() => seen.includes('NEW'));
assert.deepEqual(client.health(), { healthy: true });
client.stop();
await polling;
console.log('ok bot-token');
