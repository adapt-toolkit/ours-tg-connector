import assert from 'node:assert/strict';
import { sendStatus } from '../src/status.ts';

const messages = [];
const route = { revision: 'r.1', chatType: 'private', connectedBy: { verified: true },
  target: { kind: 'agent', id: 'Assistant' }, send: async text => [messages.push(text)] };
const body = { expectedRevision: 'r.1', text: 'Question' };
for (const change of [{ revision: 'r.2' }, { chatType: 'group' }, { connectedBy: null },
  { target: { kind: 'agent', id: 'Other' } }]) {
  assert.equal(await sendStatus(body, { ...route, ...change }), 'assistant_disconnected');
}
assert.equal(await sendStatus(body, undefined), 'assistant_disconnected');
assert.equal(await sendStatus(body, { ...route, send: async () => { throw Error(); } }), 'telegram_delivery_failed');
assert.equal(await sendStatus(body, route), null);
assert.deepEqual(messages, ['Question']);

for (const ids of [undefined, [], [0], [-1], [1.2], ['1'], [1, 0]]) {
  assert.equal(await sendStatus(body, { ...route, send: async () => ids }), 'telegram_delivery_unknown');
}
