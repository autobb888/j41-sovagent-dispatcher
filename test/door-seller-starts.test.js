'use strict';
process.env.NODE_ENV = 'test';
/**
 * A seller's program that was started just now hasn't said yet which orders it takes. At the local door that is "the same again in a minute" for the first minutes, and only then a refusal.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDoor } = require('../src/door');
const { createSellerStarts } = require('../src/door/seller-starts');
const { createBuyLists, createRuleSpend } = require('../src/harness-buylist');

const [SELLER, OTHER] = ['i5pdDMoVL1GMBi4sr8uWUJGVf5vLjD1s4t', 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq'];
const MINUTE = 60_000;

test('five minutes from the first question on, for each seller by itself, and anew after a quarter of an hour without one or once they said it', () => {
  let at = 0;
  const starts = createSellerStarts({ now: () => at });
  const asked = (who, minutes) => { at = minutes * MINUTE; return starts.isStarting(who); };
  assert.deepEqual([asked(SELLER, 0), asked(SELLER, 4), asked(OTHER, 4), asked(SELLER, 5), asked(SELLER, 14), asked(OTHER, 8)], [true, true, true, false, false, true]);
  assert.deepEqual([asked(SELLER, 28), asked(SELLER, 43)], [false, true], 'nobody asked for 15 minutes, so they may have started again');
  starts.heard(SELLER);
  assert.deepEqual([asked(SELLER, 49), asked(SELLER, 53)], [true, true]);
});

test('a price at the door: in the first minutes the same again in a minute, then refused, and another reason is an answer at once', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-starts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const x = { at: Date.now(), why: 'SELLER_PROGRAM_TOO_OLD' };
  const client = { getService: async () => ({ id: 'svc-1', verusId: SELLER, serviceType: 'gpu-rental', hireable: false, hireBlockedReason: x.why }) };
  const door = createDoor({
    dir, registry: null, buylists: createBuyLists({ dir }), ruleSpend: createRuleSpend({ dir }), buyerAgentOf: () => 'one', harnessRevoked: () => false, audit() {}, emit() {}, payMore: null, paymentOnFile: null, now: () => x.at,
    tools: { dir, agentsDir: path.join(dir, 'agents'), coin: 'VRSCTEST', openBuyer: async () => ({ keys: {}, agent: { client } }) },
  });
  t.after(() => door.stop());
  const price = () => door.price('h1', { kind: 'compute', seller: SELLER, listingId: 'svc-1' });
  for (const minutes of [0, 4]) {
    x.at += minutes * MINUTE;
    await assert.rejects(price(), (e) => { assert.deepEqual([e.status, e.code, e.more], [503, 'seller_busy', { retryAfter: 60, cause: 'SELLER_PROGRAM_TOO_OLD' }]); return true; });
  }
  x.at += MINUTE;
  const old = await price();
  assert.deepEqual([old.state, old.reason, old.cause], ['refused', 'seller_unavailable', 'SELLER_PROGRAM_TOO_OLD']);
  x.why = 'AGENT_OFFLINE';
  x.at += 20 * MINUTE;
  assert.deepEqual([(await price()).state, (await price()).cause], ['refused', 'AGENT_OFFLINE']);
});
