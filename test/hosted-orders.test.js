'use strict';
/** Orders of a sovagent that somebody runs for its owner: the order names the owner as the one who is paid, and its program takes no other. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseHireLine } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { writeListingHost } = require('@junction41/sovagent-sdk/dist/index.js');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHireChecks } = require('../src/hire-signature');
const { createPublished } = require('../src/sealed-hires/published');
const { lookAtPayment } = require('../src/work-payment-check');
const { createBuyerScene, SELLER, LISTING } = require('./helpers/sealed-buyer-scene');
const { identityOf } = require('./helpers/sealed-seller-scene');
const { HOST_AT } = require('./helpers/hosted-chain');
const { newBuyer, newJob, shopOn, chainOf, PAY_TO, BUYER, SELLER: SHOP } = require('./helpers/signed-hire');

const [HOST, OWNER, OTHER] = ['Hostx', 'Owner', 'Other'].map((n) => n.replace(/[0OIl]/g, 'x')).map((n) => `i${n.padEnd(33, 'A')}`);
const folder = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-hosted-orders-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
/** The same identity, run by a host for its owner. */
const run = (identity, { owner = OWNER, host = HOST } = {}) => ({
  ...identity, revocationauthority: owner, recoveryauthority: owner, contentmultimap: { ...identity.contentmultimap, [HOST_AT]: [writeListingHost(host)] },
});

const publishedOf = (identity, me = {}, theirs = identity) => createPublished({
  me: { iAddress: SELLER, ...me }, network: 'verustest', node: () => ({ describe: () => ({ state: 'configured' }), getIdentityNow: async () => ({ identity }) }),
  client: () => ({ getIdentityRaw: async () => ({ data: { identity: theirs } }) }),
});

test('whom an order of a sovagent has to pay, as its identity says it and as it was agreed here', async () => {
  const own = identityOf([LISTING]);
  const [key] = own.primaryaddresses;
  const run1 = run(own);
  const cases = [
    ['somebody else\'s, that nobody hosts', own, undefined, [SELLER, key]],
    ['somebody else\'s, hosted', run1, undefined, [OWNER]],
    ['somebody else\'s, with an owner who can\'t be told', { ...run1, recoveryauthority: OTHER }, undefined, []],
    ['one\'s own', own, null, [SELLER, key]],
    ['one\'s own by our folder, and hosted by the chain', run1, null, []],
    ['a guest, as agreed', run1, OWNER, [OWNER]],
    ['a guest whose owner is another one by now', run(own, { owner: OTHER }), OWNER, []],
    ['a guest whose host was taken out', { ...run1, contentmultimap: own.contentmultimap }, OWNER, []],
  ];
  for (const [what, identity, owner, payTo] of cases) {
    const published = publishedOf(identity, owner === undefined ? {} : { owner });
    assert.deepEqual([await published.payTo(), (await published.listing('translate')).payTo], [payTo, payTo], what);
  }
  await assert.rejects(publishedOf(run1, {}, own).payTo(), { code: 'HIRE_LISTING_UNSURE' }, 'the node and Junction41 don\'t say the same');
});

test('a sealed order names the owner, is noted for the owner, and is taken only like that', async (t) => {
  const notes = [];
  const s = await createBuyerScene(t);
  const host = (is) => { for (const to of [s.chain, { set [SELLER](v) { s.j41.identities.set(SELLER, v); } }]) to[SELLER] = is; };
  host(run(s.chain[SELLER]));
  s.program.published.forget();
  s.me = s.makeBuyer({ noteSeller: (jobId, o) => { notes.push(o); return true; } });
  const { hire, job } = await s.orders();
  assert.equal(parseHireLine(hire.line).payTo, OWNER);
  assert.deepEqual(notes, [{ who: SELLER, amount: 1, payTo: OWNER }]);
  await s.program.poll();
  assert.equal(s.j41.jobs.get(job.id).status, 'accepted', 'its program takes it');
  const wrong = await s.buy('Another one.', { payTo: SELLER });
  await s.program.poll();
  assert.equal(s.j41.jobs.get(wrong.job.id).status, 'requested', 'and not one that pays the sovagent itself');
  assert.equal(s.program.seller.list().find((h) => h.jobId === wrong.job.id).code, 'HIRE_ORDER_PAYTO');
});

test('nobody to pay: nothing is signed and nothing is ordered', async (t) => {
  const s = await createBuyerScene(t);
  const is = { ...run(s.chain[SELLER]), recoveryauthority: OTHER };
  s.chain[SELLER] = is;
  s.j41.identities.set(SELLER, is);
  let signed = 0;
  s.me = s.makeBuyer({ sign: async () => { signed += 1; return 'x'; } });
  await assert.rejects(s.orders(), { code: 'PAY_NOBODY' });
  assert.deepEqual([signed, s.j41.jobs.size], [0, 0]);
});

test('a seller that nobody hosts is ordered from as ever', async (t) => {
  const notes = [];
  const s = await createBuyerScene(t);
  s.me = s.makeBuyer({ noteSeller: (jobId, o) => { notes.push(o); return true; } });
  const { hire } = await s.orders();
  assert.equal(parseHireLine(hire.line).payTo, SELLER);
  assert.deepEqual(notes, [{ who: SELLER, amount: 1 }]);
});

test('an order that Junction41 can read is held against the same: a guest\'s pays its owner, and nobody else', async (t) => {
  const buyer = newBuyer();
  const check = (services, over, owner, order) => {
    const chain = chainOf(buyer);
    const shop = shopOn(chain, services);
    shop.is = { ...shop.is, ...over(shop.is) };
    const checks = createHireChecks({ dir: folder(t), network: 'verustest', chain: () => chain.node, client: () => chain.client, log: () => {}, ownerOf: () => owner });
    return checks.atAccept({ id: 'agent-1', iAddress: SHOP }, newJob({ buyer, order })).then((is) => is.code ?? 'taken');
  };
  const [as, own] = [run, (is) => is];
  assert.equal(await check(undefined, as, OWNER, { payTo: OWNER }), 'taken');
  for (const [what, over, owner, payTo] of [
    ['the sovagent itself', as, OWNER, SHOP], ['its key', as, OWNER, PAY_TO], ['the host', as, OWNER, HOST], ['another owner by now', (is) => run(is, { owner: OTHER }), OWNER, OTHER],
    ['the owner of before', (is) => run(is, { owner: OTHER }), OWNER, OWNER], ['itself, after the host was taken out', own, OWNER, SHOP], ['an owner without an agreement here', as, null, OWNER],
  ]) assert.equal(await check(undefined, over, owner, { payTo }), 'HIRE_ORDER_PAYTO', what);
  for (const payTo of [SHOP, PAY_TO]) assert.equal(await check(undefined, own, null, { payTo }), 'taken', 'one\'s own, as ever');
});

test('a hire of a guest is paid when its owner has the money, and also when it landed at the guest', async () => {
  const [TX, WHEN] = ['11'.repeat(32), 1_765_929_600];
  const pays = (to, sats) => ({ valueSat: sats, scriptPubKey: { addresses: [to], hex: `76a914${'0'.repeat(40)}88ac` } });
  const look = async (seller, ...vout) => (await lookAtPayment({
    job: { id: 'job-1', payment: { txid: TX, kind: 'transparent' } }, seller: { id: 'agent-1', address: 'RHelper', iAddress: SHOP, ...seller }, buyer: BUYER, price: 5, orderedAt: WHEN,
    source: {
      describe: () => ({ state: 'configured' }), getHeight: async () => 5000, getIdentityAt: async () => ({ primaryaddresses: ['RBuyer'], minimumsignatures: 1, revoked: false }),
      getIdentityNow: async (who) => ({ iAddress: who, state: { primaryaddresses: ['RHelper'], minimumsignatures: 1, revoked: false } }),
      getTransaction: async () => ({ txid: TX, confirmations: 9, blockhash: 'ab', blocktime: WHEN + 60, vin: [{ addresses: ['RBuyer'] }], vout }),
    },
  })).is;
  assert.equal(await look({ owner: OWNER }, pays(OWNER, 5e8)), 'fits');
  assert.equal(await look({ owner: OWNER }, pays(SHOP, 5e8)), 'fits', 'Junction41 counts it, and the host passes it on');
  assert.equal(await look({ owner: OWNER }, pays(OWNER, 4e8)), 'doesnt');
  assert.equal(await look({ owner: OWNER }, pays(HOST, 5e8)), 'doesnt');
  assert.equal(await look({}, pays(OWNER, 5e8)), 'doesnt', 'nobody owns one that is one\'s own');
});
