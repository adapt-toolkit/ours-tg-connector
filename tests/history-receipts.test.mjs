import assert from 'node:assert/strict';
import { aid } from './fixtures/agents.mjs';

import { reconcileReceiptHistory } from '../src/history-receipts.ts';

console.log('=== receipt catch-up follows newest-first history cursors ===');
{
  const principal = 'A'.repeat(64);
  const address = `${aid('Agent')}@${principal}`;
  const calls = [];
  const client = {
    async listHistory(input) {
      calls.push(input);
      if (calls.length === 1) {
        return {
          items: Array.from({ length: 200 }, (_, i) => ({
            wire_id: `new-${i}`,
            peer: { address },
            direction: 'out',
            delivery_state: 'sent',
          })),
          next_cursor: 50,
        };
      }
      return {
        items: [{
          wire_id: 'different-recipient',
          peer: { address: `${aid('agent')}@${principal}` },
          direction: 'out',
          delivery_state: 'read',
        }, {
          wire_id: 'retained-old',
          peer: { address },
          direction: 'out',
          delivery_state: 'read',
        }],
        next_cursor: null,
      };
    },
  };
  const applied = [];
  const count = await reconcileReceiptHistory(
    client,
    new Map([['retained-old', address], ['different-recipient', address]]),
    async (peer, kind, wires) => { applied.push({ peer, kind, wires }); },
  );
  assert.equal(count, 1);
  assert.deepEqual(calls, [
    { direction: 'out', limit: 200 },
    { direction: 'out', limit: 200, before_seq: 50 },
  ]);
  assert.deepEqual(applied, [{ peer: address, kind: 'read', wires: ['retained-old'] }]);
}

console.log('history receipt reconciliation OK');
