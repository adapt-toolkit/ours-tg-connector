#!/usr/bin/env node
// Unit tests for src/pairing.ts — one-time chat pairing.
//
// What must hold:
//   • A code is single use, bound to one bot, and expires; a Telegram message only OBSERVES (no route, no authority).
//   • Commands addressed to another bot, malformed codes and extra words are ignored.
//   • A chat that sends too many wrong codes is ignored for a while.
//   • /id_json is versioned and parsed strictly; a pasted result is observed as unverified.
import assert from 'node:assert/strict';
import { aid } from './fixtures/agents.mjs';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PairingStore, PAIRING_CODE_RE, PAIRING_TTL_MS, MAX_FAILED_ATTEMPTS,
  isIdJsonCommand, newPairingCode, pairingCodeIn, pairingInstructions, parseIdJson,
} from '../src/pairing.ts';

const dir = mkdtempSync(join(tmpdir(), 'tg-pairing-'));
let now = 1_000_000;
const clock = () => now;
const target = { kind: 'agent', id: 'Assistant', peerCid: 'A'.repeat(64), peerAgentId: aid('Assistant'), label: 'Assistant' };
const chat = { chatId: '42', threadId: '', chatType: 'private', chatTitle: 'Vit', sender: { id: '42', label: 'Vit' } };

try {
  // Codes: 16 characters from an unambiguous alphabet; different each time.
  const a = newPairingCode(), b = newPairingCode();
  assert.match(a, PAIRING_CODE_RE);
  assert.notEqual(a, b);

  // Commands: /start and /connect, own bot only, exactly one argument.
  assert.equal(pairingCodeIn(`/start ${a}`, 'OursBot'), a);
  assert.equal(pairingCodeIn(`/connect@OursBot ${a.toLowerCase()}`, 'oursbot'), a);
  assert.equal(pairingCodeIn(`/connect@OtherBot ${a}`, 'OursBot'), undefined);
  assert.equal(pairingCodeIn(`/connect ${a} extra`, 'OursBot'), undefined);
  assert.equal(pairingCodeIn('/start', 'OursBot'), undefined);
  assert.equal(pairingCodeIn('/start hello', 'OursBot'), undefined);
  assert.equal(pairingCodeIn(`hello ${a}`, 'OursBot'), undefined);
  assert.deepEqual(pairingInstructions(a, 'OursBot'), {
    deepLink: `https://t.me/OursBot?start=${a}`, privateCommand: `/start ${a}`, groupCommand: `/connect@OursBot ${a}`,
  });

  // A code observed once is used up; another bot's code or an unknown code is refused.
  const store = PairingStore.at(dir, clock);
  const row = store.create('ours', target);
  assert.equal(row.state, 'pending');
  assert.equal(statSync(join(dir, 'pairings.json')).mode & 0o777, 0o600);
  assert.equal(store.observe('other', row.code, chat).ok, false);
  const seen = store.observe('ours', row.code, chat);
  assert.equal(seen.ok, true);
  assert.match(seen.reply, /confirm/);
  assert.equal(store.get(row.code).state, 'observed');
  assert.deepEqual(store.get(row.code).observed, { ...chat, verified: true });
  assert.equal(store.observe('ours', row.code, { ...chat, chatId: '43' }).ok, false, 'single use');
  // Persisted: a restarted connector sees the same pairing.
  assert.equal(PairingStore.at(dir, clock).get(row.code).state, 'observed');

  // Only an observed pairing can be connected; a pending one can be cancelled; finished ones stay finished.
  const pending = store.create('ours', target);
  assert.throws(() => store.finish(pending.code, 'connected'));
  assert.equal(store.finish(pending.code, 'cancelled').state, 'cancelled');
  assert.throws(() => store.finish(pending.code, 'cancelled'));
  assert.equal(store.finish(row.code, 'connected', 'tg-route').route, 'tg-route');

  // The host may finish creating the connection after the deadline, even as the app polls.
  const slow = store.observeManual(store.create('ours', target), chat);
  const completed = await store.confirm(slow, async () => {
    now += PAIRING_TTL_MS;
    assert.equal(store.get(slow.code).state, 'observed');
    assert.throws(() => store.finish(slow.code, 'cancelled'));
    await assert.rejects(store.confirm(slow, async () => 'duplicate'));
    return 'slow-route';
  });
  assert.equal(completed.state, 'connected');
  assert.equal(PairingStore.at(dir, clock).get(slow.code).route, 'slow-route');
  const failed = store.observeManual(store.create('ours', target), chat);
  await assert.rejects(store.confirm(failed, async () => {
    now += PAIRING_TTL_MS;
    throw Error('write failed');
  }), /write failed/);
  assert.equal(store.get(failed.code).state, 'expired');
  await assert.rejects(store.confirm(failed, async () => 'too-late'));

  // Expiry.
  const late = store.create('ours', target);
  now += PAIRING_TTL_MS;
  assert.equal(store.get(late.code).state, 'expired');
  assert.match(store.observe('ours', late.code, { ...chat, chatId: '77' }).reply, /expired/);

  // Wrong codes from one chat: after the limit, that chat is ignored (no reply at all).
  for (let i = 1; i < MAX_FAILED_ATTEMPTS; i++) assert.notEqual(store.observe('ours', newPairingCode(), { ...chat, chatId: '99' }).reply, '');
  const fresh = store.create('ours', target);
  assert.deepEqual(store.observe('ours', newPairingCode(), { ...chat, chatId: '99' }).ok, false);
  assert.deepEqual(store.observe('ours', fresh.code, { ...chat, chatId: '99' }), { ok: false, reply: '' }, 'blocked chat');
  assert.equal(store.observe('ours', fresh.code, chat).ok, true, 'other chats unaffected');

  // /id_json: own bot only; strict, versioned parse.
  assert.equal(isIdJsonCommand('/id_json', 'OursBot'), true);
  assert.equal(isIdJsonCommand('/id_json@OursBot', 'OursBot'), true);
  assert.equal(isIdJsonCommand('/id_json@Other', 'OursBot'), false);
  assert.equal(isIdJsonCommand('/id', 'OursBot'), false);
  const parsed = parseIdJson(JSON.stringify({ v: 1, bot: { username: 'OursBot' }, chat: { id: -1001, type: 'supergroup', title: 'Team' }, topic: { id: '7' }, sender: { id: 5, label: 'X' } }));
  assert.deepEqual(parsed, { v: 1, bot: { username: 'OursBot' }, chat: { id: '-1001', type: 'supergroup', title: 'Team' }, topic: { id: '7' }, sender: { id: '5', label: 'X' } });
  assert.equal(parseIdJson('{"v":2,"bot":{"username":"x"},"chat":{"id":1}}'), undefined);
  assert.equal(parseIdJson('{"v":1,"bot":{"username":"x"},"chat":{"id":"abc"}}'), undefined);
  assert.equal(parseIdJson('not json'), undefined);

  // A pasted result is observed unverified, through the same confirmation.
  const manual = store.observeManual(store.create('ours', target), { ...chat, chatId: '-1001', chatType: 'supergroup' });
  assert.equal(manual.observed.verified, false);
  console.log('ok pairing');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
