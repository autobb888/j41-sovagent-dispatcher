'use strict';
/** The order for a helper (`isForHelper`, src/sealed-hires/buyer-order.js): Junction41's SovGuard reads it on no side, and it never lets the helper hire others. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { OFF, OURS } = require('../src/sealed-hires/sovguard-choice');
const { createBuyerScene, LISTING } = require('./helpers/sealed-buyer-scene');

/** A buyer who has Junction41's SovGuard on for what comes in, entered here or by the listing. */
async function guarded(t, entered, o) {
  const s = await createBuyerScene(t, o);
  const noted = [];
  Object.assign(s.sovguard, { asBuyer: async ({ isNeverRead = false } = {}) => ({ guard: isNeverRead ? OFF : OURS, why: null, isListedOnly: false }), entered: () => entered, noteBought: (kind) => { noted.push(kind); } });
  return { s, noted };
}

test('the wallet has Junction41\'s SovGuard on: a helper is ordered without it, and what was chosen stays noted', async (t) => {
  for (const [entered, note] of [[OURS, 'j41'], [null, null]]) {
    const { s, noted } = await guarded(t, entered);
    const usual = await s.me.plan(s.wish);
    assert.deepEqual([usual.sovguard.toBuyer, usual.sovguard.mine], ['j41', 'j41'], 'as it orders for itself');
    const plan = await s.me.plan({ ...s.wish, isForHelper: true });
    assert.deepEqual([plan.sovguard.toBuyer, plan.sovguard.mine], [null, 'off']);
    const { hire } = await plan.order();
    assert.deepEqual([hire.facts().sovguardToBuyer, hire.guard.kind, noted], [null, 'off', [note]]);
  }
});

test('a SovGuard of one\'s own stays on for what a helper sends', async (t) => {
  const s = await createBuyerScene(t);
  const own = { kind: 'own', address: 'https://guard.example.org', key: 'A'.repeat(43) };
  Object.assign(s.sovguard, { asBuyer: async () => ({ guard: own, why: null, isListedOnly: false }), entered: () => own });
  assert.equal((await s.me.plan({ ...s.wish, isForHelper: true })).sovguard.mine, 'own');
});

test('a helper who has Junction41\'s SovGuard on isn\'t ordered from, whatever the wallet has chosen', async (t) => {
  const s = await createBuyerScene(t, { services: [{ ...LISTING, sovguard: true }] });
  await s.sayInKey('sovguard-off', 'sovguard-j41');
  assert.equal((await s.me.plan(s.wish)).sovguard.toSeller, 'j41', 'for itself it may');
  await assert.rejects(() => s.me.plan({ ...s.wish, isForHelper: true }), (e) => e.code === 'SOVGUARD_OTHER_SIDE');
});

test('no program and no model that buys here says yes to helpers: that is a person\'s to say, and no order made here has it', async (t) => {
  const s = await createBuyerScene(t);
  const { hire } = await (await s.me.plan({ ...s.wish, helpers: true, line: { helpers: true } })).order();
  assert.doesNotMatch(hire.line, /Helpers:yes/);
  assert.notEqual(hire.facts().helpers, true);
  const { program } = require('../src/cli.js');
  const flags = program.commands.filter((c) => ['hire', 'pay', 'extend', 'purchases', 'approvals', 'harness'].includes(c.name())).flatMap((c) => c.options.map((o) => o.long));
  assert.ok(flags.includes('--service') && flags.includes('--json'));
  assert.deepEqual(flags.filter((flag) => /helper/.test(flag)), []);
});

test('the order for a helper never says that the helper may hire others', async (t) => {
  const s = await createBuyerScene(t);
  const { hire } = await (await s.me.plan({ ...s.wish, isForHelper: true, helpers: true })).order();
  assert.doesNotMatch(hire.line, /Helpers:yes/);
  assert.notEqual(hire.facts().helpers, true);
});
