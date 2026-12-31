import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TelegramClient, DEFAULT_NET_OPTIONS } from '../src/telegram.ts';
import { MessageMap } from '../src/msgmap.ts';
import { buildEnvelope } from '../src/envelope.ts';
import { sourceEvidence, verifiedSource } from '../src/assistant-source.ts';

const dir = mkdtempSync(join(tmpdir(), 'source-'));
try {
  const original = {
    message_id: 15,
    chat: { id: 42, type: 'private' },
    from: { id: 42, first_name: 'A' },
    text: 'task',
    date: 10,
  };
  const updates = [
    { update_id: 100, message: original },
    { update_id: 101, edited_message: { ...original, text: 'correction' } },
  ];
  const seen = [];
  const client = new TelegramClient(
    '1:fixture',
    1,
    () => {},
    DEFAULT_NET_OPTIONS,
    async (_url, init) => {
      assert.ok(JSON.parse(init.body).allowed_updates.includes('edited_message'));
      return new Response(JSON.stringify({ ok: true, result: updates }), {
        headers: { 'content-type': 'application/json' },
      });
    },
  );
  const timeout = setTimeout(() => client.stop(), 1000);
  await client.poll(async (m) => {
    seen.push(m);
    if (seen.length === 2) client.stop();
  });
  clearTimeout(timeout);
  assert.deepEqual(
    seen.map((m) => [m.update_id, m.message_id, !!m.edited]),
    [
      [100, 15, false],
      [101, 15, true],
    ],
  );
  const edited = JSON.parse(buildEnvelope(seen[1]));
  assert.deepEqual([edited.message_id, edited.update_id, edited.edited], [15, 101, true]);
  const peer = 'Assistant@' + 'a'.repeat(64),
    route = {
      name: 'private',
      botName: 'work',
      payloadMode: 'envelope',
      chatId: '42',
      chatType: 'private',
      threadId: '',
      target: { id: 'Assistant', kind: 'agent' },
      connectedBy: { verified: true, id: '42' },
    };
  const binding = { ...route, revision: 'inc.1', peer };
  const map = new MessageMap(dir);
  const wire = 'A'.repeat(64);
  const evidence = sourceEvidence(binding, seen[0]);
  assert.ok(evidence);
  map.record(wire, {
    direction: 'inbound',
    chatId: '42',
    messageId: 15,
    contactCid: peer,
    evidence,
  });
  const restored = new MessageMap(dir);
  const proof = verifiedSource(binding, restored, wire);
  assert.deepEqual(proof, {
    route: 'private',
    bot: 'work',
    chatId: '42',
    revision: 'inc.1',
    messageId: 15,
    updateId: 100,
    edited: false,
    date: 10,
    peer,
  });
  for (const change of [
    { name: 'other' },
    { chatId: '99' },
    { botName: 'new' },
    { peer: 'other' },
    { revision: 'inc.2' },
    { chatType: 'group' },
    { connectedBy: { id: '42', verified: false } },
    { target: { id: 'Other', kind: 'agent' } },
  ]) {
    assert.equal(verifiedSource({ ...binding, ...change }, restored, wire), undefined);
  }
  for (const change of [
    { from_id: 43 },
    { chat_id: 99 },
    { chat_type: 'group' },
    { message_id: 0 },
    { update_id: -1 },
    { forwarded_from: {} },
  ]) {
    assert.equal(sourceEvidence(binding, { ...seen[0], ...change }), undefined);
  }
  assert.equal(verifiedSource(binding, restored, 'constructor'), undefined);
  assert.ok(!JSON.stringify(proof).includes('task'));
  console.log(
    'PASS private source identity, edit, restart, stale route, wrong peer and unverified sender',
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
