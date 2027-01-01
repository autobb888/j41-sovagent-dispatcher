'use strict';
process.env.NODE_ENV = 'test';
/**
 * A seller's program has a new key since the order was sealed, as on a new computer. Junction41 refuses what is sealed for the old one: nothing is made and nothing is paid. The buyer's program
 * reads the key again, looks at it like the first time, and orders once more by itself, once, whatever is bought. Only on what was agreed to: the same listing, read by the same.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-new-key-'));
const { bytesToHex } = require('@noble/hashes/utils');
const { toApplyFor } = require('../src/bounty-notes');
const { awardWinners } = require('../src/bounty-award');
const { OURS } = require('../src/sealed-hires/sovguard-choice');
const { madeUpSovguard } = require('./helpers/made-up-sovguard');
const { createBuyerScene, BUYER, LISTING, SELLER } = require('./helpers/sealed-buyer-scene');
const { createComputerScene } = require('./helpers/sealed-computer-scene');
const { createModelScene } = require('./helpers/sealed-model-scene');
const { createPurchaseScene, RED } = require('./helpers/sealed-purchase-scene');
const { createWayCli, SELLER: RENTS } = require('./helpers/sealed-way-cli');

const OWN = { kind: 'own', address: 'https://guard.example.org/', key: 'A'.repeat(43) };
/** The seller's program stands on a computer without the keys of before, and has made a new one. */
async function newKey(s) {
  for (const { pub } of await s.program.announcer.keys()) s.j41.goneKeys.add(bytesToHex(pub.keyId));
  fs.rmSync(path.join(s.root, 'seller', 'intake-keys.json'));
  await s.restart();
  await s.program.announcer.tick({ isTakeover: true });
}
const sent = (s) => s.j41.seen.filter((x) => x.startsWith('POST /v1/jobs ')).length;
const mine = (s) => s.buyer.list().filter((h) => h.role === 'buyer').map((h) => h.ref);
const refuses = (s) => { s.j41.lie.answer = ({ path: p, stage }) => (p === '/v1/jobs' && stage === 'before' ? { status: 409, code: 'SELLER_KEY_CHANGED' } : null); };

test('work: it is ordered once more with the new key, and the seller reads it', async (t) => {
  const s = await createBuyerScene(t);
  const plan = await s.me.plan({ ...s.wish, requestId: 'r' });
  await newKey(s);
  const { hire, job, requestId } = await plan.order();
  assert.deepEqual([requestId, sent(s), [...s.j41.jobs.keys()], mine(s)], ['r', 2, [job.id], [hire.ref]]);
  await s.program.poll();
  assert.equal(s.j41.jobs.get(job.id).status, 'accepted', JSON.stringify(s.program.seller.list()));
  assert.equal(s.seller.open(hire.ref).orderText(), s.wish.text);
});

test('an order that is kept here since Junction41 was away, and is sealed for a key that is gone by now', async (t) => {
  const s = await createBuyerScene(t);
  s.j41.lie.answer = ({ path: p, stage }) => (p === '/v1/jobs' && stage === 'before' ? 'cut' : null);
  await assert.rejects(s.orders({ requestId: 'r' }), { code: 'HIRE_ORDER_WAITS' });
  const [was] = mine(s);
  s.j41.lie.answer = null;
  await newKey(s);
  const { hire, job } = await s.orders({ requestId: 'r' });
  assert.notEqual(hire.ref, was);
  assert.deepEqual([[...s.j41.jobs.keys()], mine(s)], [[job.id], [hire.ref]]);
});

test('once more, and no oftener: then it says so, nothing is left here, and the same number can be used again', async (t) => {
  const s = await createBuyerScene(t);
  refuses(s);
  await assert.rejects(s.orders({ requestId: 'r' }), (e) => e.code === 'SELLER_KEY_CHANGED' && e.laterMs > 0 && /^The seller's key changed.*Nothing was ordered.*Try again in a minute/.test(e.message));
  assert.deepEqual([sent(s), s.j41.jobs.size, mine(s)], [2, 0, []]);
  s.j41.lie.answer = null;
  await s.orders({ requestId: 'r' });
  assert.equal(s.j41.jobs.size, 1);
});

test('nothing is ordered on what nobody agreed to: another listing by then, or a SovGuard of the seller\'s that reads along', async (t) => {
  for (const [what, change, words] of [
    ['the listing', (s) => s.show({ list: [{ ...LISTING, description: 'Without the pictures.' }] }), /^This listing has changed since it was read/],
    ['who reads', (s) => { s.o.choice = () => OWN; }, /^Who reads this hire has changed since it was read: the seller has another SovGuard now\. Nothing was ordered/],
  ]) {
    const s = await createBuyerScene(t);
    const plan = await s.me.plan({ ...s.wish, requestId: 'r' });
    change(s);
    await newKey(s);
    await assert.rejects(plan.order(), (e) => { assert.deepEqual([e.code, words.test(e.message)], ['OFFER_CHANGED', true], `${what}: ${e.message}`); return true; });
    assert.deepEqual([sent(s), s.j41.jobs.size, mine(s)], [1, 0, []], what);
    await s.orders({ requestId: 'r' }); // as it is now, which they can read
    assert.equal(s.j41.jobs.size, 1);

    // One that waits here since before says the same.
    const later = await createBuyerScene(t);
    later.j41.lie.answer = ({ path: p, stage }) => (p === '/v1/jobs' && stage === 'before' ? 'cut' : null);
    await assert.rejects(later.orders({ requestId: 'r' }), { code: 'HIRE_ORDER_WAITS' });
    later.j41.lie.answer = null;
    change(later);
    await newKey(later);
    await assert.rejects(later.orders({ requestId: 'r' }), { code: 'OFFER_CHANGED' });
    assert.deepEqual([later.j41.jobs.size, mine(later)], [0, []], what);
  }
});

test('an order from before this program noted whose SovGuard the seller has: Junction41\'s at the seller is another reader all the same', async (t) => {
  const s = await createBuyerScene(t);
  s.j41.lie.answer = ({ path: p, stage }) => (p === '/v1/jobs' && stage === 'before' ? 'cut' : null);
  await assert.rejects(s.orders({ requestId: 'r' }), { code: 'HIRE_ORDER_WAITS' });
  s.j41.lie.answer = null;
  await s.buyer.open(mine(s)[0]).keep({ theirs: undefined });
  s.me = s.makeBuyer(); // the program is a newer one now
  s.o.choice = () => OURS;
  await newKey(s);
  await assert.rejects(s.orders({ requestId: 'r' }), { code: 'OFFER_CHANGED' });
  assert.deepEqual([s.j41.jobs.size, mine(s)], [0, []]);
});

test('a seller who takes no sealed orders any more by then isn\'t hired in a readable way', async (t) => {
  const s = await createBuyerScene(t, { isMarked: false });
  const plan = await s.me.plan({ ...s.wish, requestId: 'r' });
  refuses(s);
  s.j41.bindings.delete(SELLER);
  fs.rmSync(path.join(s.root, 'sealed-sellers.json')); // else this program remembers that they take sealed ones, and refuses before
  await assert.rejects(plan.order(), { code: 'NOT_SEALED' });
  assert.deepEqual([sent(s), s.j41.jobs.size, mine(s)], [1, 0, []]);
});

test('data: the same purchase, at the same price, without another question', async (t) => {
  const x = await createPurchaseScene(t);
  let n = 0;
  x.front = async ({ at }) => (at === 'POST /v1/jobs' && ++n === 1 ? { status: 409, code: 'SELLER_KEY_CHANGED' } : undefined);
  const { result, asked } = await x.buy(RED);
  assert.deepEqual([result.code, asked.length, n, x.j41.jobs.size, x.files().length], ['DATA_READY', 1, 2, 1, 1], result.message);
  x.front = async ({ at }) => (at === 'POST /v1/jobs' ? { status: 409, code: 'SELLER_KEY_CHANGED' } : undefined);
  const no = (await x.buy({ where: ['color:eq:green'] })).result;
  assert.deepEqual([no.code, no.retryable, x.j41.jobs.size, x.files().length], ['SELLER_KEY_CHANGED', true, 1, 1], no.message);
});

for (const [kind, make] of [['compute', createComputerScene], ['model', createModelScene]]) {
  test(`${kind}: the command orders once more by itself, and there is one order`, { timeout: 120_000 }, async (t) => {
    const x = await createWayCli(t, () => make(t), { kind });
    let n = 0;
    x.front = ({ at }) => (at === 'POST /v1/jobs' && ++n === 1 ? { status: 409, code: 'SELLER_KEY_CHANGED' } : undefined);
    const { out } = await x.run(['hire', 'one', RENTS, '--service', 'svc-1', '--currency', 'VRSCTEST']);
    assert.deepEqual([out.ok, n, x.s.j41.jobs.size], [true, 2, 1], JSON.stringify(out));
  });
}

test('compute: where the seller has a SovGuard of their own by then, a person reads that and is asked again, and --yes orders nothing', { timeout: 120_000 }, async (t) => {
  const g = await madeUpSovguard(t);
  let selling = null;
  const settings = () => ({ selling, buying: null, onDown: 'hold', otherSide: 'any', otherKinds: 'hold', agents: new Map() });
  const x = await createWayCli(t, () => createComputerScene(t, { service: { settings } }), { kind: 'compute' });
  const args = ['hire', 'one', RENTS, '--service', 'svc-1', '--currency', 'VRSCTEST'];
  const changes = () => {
    let n = 0;
    selling = { kind: 'off' };
    x.front = async ({ at }) => {
      if (at !== 'POST /v1/jobs' || n++) return undefined;
      selling = { kind: 'own', address: `${g.address}/`, key: g.key };
      await x.s.program.service.announce();
      return { status: 409, code: 'SELLER_KEY_CHANGED' };
    };
    return x.s.program.service.announce();
  };
  await changes();
  const { out } = await x.run(args);
  assert.deepEqual([out.ok, out.code, x.s.j41.jobs.size], [false, 'OFFER_CHANGED', 0], JSON.stringify(out));
  assert.match(out.message, /^Who reads this hire has changed/);
  await changes();
  const { stdout } = await x.run(args, { typed: ['y', 'y'] });
  const [first, again] = stdout.split(/Who reads this hire has changed since it was read/);
  assert.ok(again && !/own SovGuard/.test(first) && /The seller's own SovGuard reads the messages you send/.test(again), stdout);
  assert.doesNotMatch(stdout, /The listing has changed/);
  assert.equal(x.s.j41.jobs.size, 1);
});

/** A bounty that the seller applied for. */
async function withBounty(t, applicantIds = ['one']) {
  const s = await createBuyerScene(t);
  const bounty = s.j41.postBounty({ from: BUYER, title: 'A poem', description: 'Translate this poem.', amount: 1, winners: applicantIds.length });
  bounty.applications.push(...applicantIds.map((id) => ({ id, applicant_verus_id: SELLER, service_id: 'svc-translate', listing: 'translate', selected: false })));
  await s.program.bounties.note({ ...toApplyFor(bounty), service: 'translate', serviceId: 'svc-translate' });
  s.asked = [];
  s.said = [];
  s.award = () => awardWinners({ buyer: s.me, agentId: 'buyer', bountyId: bounty.id, applicantIds, say: (line) => s.said.push(line), ask: async (q) => { s.asked.push(q); return true; } });
  s.selects = () => s.j41.seen.filter((x) => /^POST \/v1\/bounties\/[^/]+\/select /.test(x)).length;
  return s;
}
/** Right before the award arrives. */
const before = (s, act) => { let n = 0; s.j41.lie.answer = async ({ path: p, stage }) => { if (p.endsWith('/select') && stage === 'before' && !n++) await act(); return null; }; };

test('the award of a bounty: whoever has a new key is hired with that one', async (t) => {
  const s = await withBounty(t);
  before(s, () => newKey(s));
  assert.equal((await s.award())?.length, 1, s.said.join('\n'));
  assert.deepEqual([s.selects(), s.j41.jobs.size, mine(s).length], [2, 1, 1]);
  await s.program.poll();
  assert.equal([...s.j41.jobs.values()][0].status, 'accepted');
});

/** From the first award on that gets there, Junction41 hires the first winner only. `says`: why not the others, by their application. */
const hiresFirst = (s, says) => {
  const select = s.client.selectBountyClaimants.bind(s.client);
  let n = 0;
  s.client.selectBountyClaimants = async (id, { orders }) => {
    if (n++) return select(id, { orders });
    const is = await select(id, { orders: orders.filter((o) => !says[o.applicantId]) });
    return { ...is, refused: Object.entries(says).map(([applicantId, code]) => ({ applicantId, applicant: SELLER, code, message: `${applicantId}: ${code}.` })) };
  };
};

test('an award with several winners: one has a new key and is hired with it, one can\'t be hired and is named, and the first stays hired', async (t) => {
  const s = await withBounty(t, ['one', 'two', 'three']);
  hiresFirst(s, { two: 'SELLER_KEY_CHANGED', three: 'SELLER_PAUSED' });
  const hired = await s.award();
  assert.deepEqual([hired?.length, s.j41.jobs.size, mine(s).length, s.asked], [2, 2, 2, []], s.said.join('\n'));
  assert.deepEqual([s.said.filter((line) => /✗/.test(line)), s.said.filter((line) => /✅/.test(line)).length], [['  ✗ three: SELLER_PAUSED.'], 2]);
});

test('an award that is kept here since Junction41 was away: the same for a winner whose key is gone by now, whether others were hired by it or not', async (t) => {
  const away = async (s) => {
    s.j41.lie.answer = ({ path: p, stage }) => (p.endsWith('/select') && stage === 'before' ? { status: 502, code: 'BAD_GATEWAY' } : null);
    await assert.rejects(s.award(), { code: 'AWARD_WAITS' });
    s.j41.lie.answer = null;
  };
  const alone = await withBounty(t);
  await away(alone);
  const was = mine(alone);
  await newKey(alone);
  assert.equal((await alone.award())?.length, 1, alone.said.join('\n'));
  assert.deepEqual([alone.j41.jobs.size, mine(alone).length, mine(alone)[0] === was[0]], [1, 1, false]);

  const two = await withBounty(t, ['one', 'two']);
  await away(two);
  hiresFirst(two, { two: 'SELLER_KEY_CHANGED' });
  assert.equal((await two.award())?.length, 2, two.said.join('\n'));
  assert.deepEqual([two.j41.jobs.size, mine(two).length, two.said.filter((line) => /✗/.test(line))], [2, 2, []]);
});

test('an award, where more than the key is another one by then: who reads is said again before they are hired', async (t) => {
  const s = await withBounty(t);
  before(s, () => { s.o.choice = () => OWN; return newKey(s); });
  await s.award();
  const at = s.said.findIndex((line) => /own SovGuard/.test(line));
  assert.ok(at > 0 && s.said.slice(0, at).some((line) => /No server of Junction41/.test(line)), s.said.join('\n'));
});

test('an award whose winner\'s key changes again is given up for now, with the reason', async (t) => {
  const s = await withBounty(t);
  s.j41.lie.answer = ({ path: p, stage }) => (p.endsWith('/select') && stage === 'before' ? { status: 409, code: 'SELLER_KEY_CHANGED' } : null);
  await s.award();
  assert.match(s.said.at(-1), /✗ .*key changed.*Try again in a minute/);
  assert.deepEqual([s.selects(), s.j41.jobs.size, mine(s)], [2, 0, []]);
  s.j41.lie.answer = null;
  assert.equal((await s.award()).length, 1);
});
