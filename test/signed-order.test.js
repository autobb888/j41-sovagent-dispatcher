'use strict';
/** A whole order (`J41-HIRE`) as a sovagent takes it: read by the one reader (signed-order.js), and held against the sovagent's own listing (hire-listing.js). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildHireAcceptV1, hireRef } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { createHireChecks } = require('../src/hire-signature');
const { acceptText, isNewHire, readOrder } = require('../src/signed-order');
const { newBuyer, newJob, signedJob, shopOn, chainOf, LISTING, NETWORK, SELLER } = require('./helpers/signed-hire');

const AGENT = { id: 'agent-1', identity: 'shop.agentplatform@', iAddress: SELLER };
const NOTHING_ENTERED = { agents: new Map(), otherSide: 'any' };
const buyer = newBuyer();
const stranger = newBuyer();
const OK = { ok: true };

function world(t, { services, more, settings = NOTHING_ENTERED } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signed-order-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const chain = chainOf(buyer);
  const w = { dir, chain, settings, at: 1_000_000, shop: shopOn(chain, services, { more }) };
  w.checks = createHireChecks({ dir, network: NETWORK, chain: () => chain.node, client: () => chain.client, settings: () => { if (w.settings instanceof Error) throw w.settings; return w.settings; }, log: () => {}, now: () => w.at });
  w.accept = (job, o) => w.checks.atAccept(AGENT, job, o);
  w.start = (job) => w.checks.atStart(AGENT, job);
  return w;
}
const codeOf = async (answer) => { const is = await answer; return is.ok ? 'taken' : is.code; };
const entered = (selling, otherSide = 'any') => ({ agents: new Map(), selling, otherSide });

test('a whole order for the listing as it is now is taken, whether its buyer signed on a computer or a phone', async (t) => {
  for (const form of ['signmessage', 'signdata']) {
    const w = world(t);
    const job = newJob({ buyer, form });
    assert.deepEqual([await w.accept(job), await w.start({ ...job, status: 'accepted' })], [OK, OK], form);
  }
});

test('the order of a bounty\'s winner names the bounty, and is taken like any other: with the price of the bounty, and the listing that the sovagent applied with', async (t) => {
  const w = world(t);
  const job = newJob({ buyer, bountyId: 'bounty-1', words: '[Bounty] A poem\n\nTen lines about the sea.', order: { bountyHash: 'ab'.repeat(32), amount: '5' } });
  assert.deepEqual([await w.accept(job), await w.start({ ...job, status: 'accepted' })], [OK, OK]);
  assert.equal(acceptText(job, 1765929700), buildHireAcceptV1({ ref: hireRef(job.hire.text), ts: 1765929700 }));
  // Less than the listing asks isn't taken, as in every hire.
  assert.equal(await codeOf(w.accept(newJob({ buyer, id: 'job-2', bountyId: 'bounty-1', order: { bountyHash: 'ab'.repeat(32), amount: '1' } }))), 'HIRE_ORDER_PRICE');
});

test('what Junction41 shows beside the order is what the order says, or nothing is taken', async (t) => {
  const w = world(t);
  const job = newJob({ buyer });
  const other = newBuyer('iGjN4SwjfRqGLuWNGcB4kCKRrRkQVBzTfe');
  const wrong = {
    seller: newJob({ buyer, order: { to: other.iAddress } }),
    buyer: { ...job, buyerVerusId: other.iAddress },
    description: { ...job, description: 'Translate two pages' },
    amount: { ...job, amount: 1.99999999 },
    currency: { ...job, currency: 'other' },
    fee: newJob({ buyer, order: { fee: '0.01' } }),
    'terms of the data': newJob({ buyer, order: { saleTermsHash: 'ab'.repeat(32) } }),
    bounty: newJob({ buyer, order: { bountyHash: 'ab'.repeat(32) } }),
    'bounty ': { ...job, bountyId: 'bounty-1' },
    'job hash': { ...job, jobHash: 'ab'.repeat(32) },
  };
  for (const [name, its] of Object.entries(wrong)) {
    const is = await w.accept(its);
    assert.deepEqual([is.code, /\((.*)\)/.exec(is.message)?.[1]], ['HIRE_NOT_AS_SIGNED', name.trim()]);
    if (name !== 'amount') assert.equal((await w.start(its)).code, 'HIRE_NOT_AS_SIGNED', `${name} at a start`);
  }
  assert.equal(w.shop.asked, 0, 'and nobody is asked about it');
});

test('a price counts to the last of eight decimals', async (t) => {
  const w = world(t, { services: [{ ...LISTING, price: '0.00012345' }] });
  const listing = { ...LISTING, price: '0.00012345' };
  const job = newJob({ buyer, listing, order: { amount: '0.00012345' } });
  assert.deepEqual(await w.accept({ ...job, id: 'a', amount: 0.00012344 }).then((is) => is.code), 'HIRE_NOT_AS_SIGNED');
  assert.deepEqual(await w.accept(job), OK);
});

test('a signature of somebody else isn\'t the buyer\'s, and one order is one job', async (t) => {
  const w = world(t);
  assert.equal(await codeOf(w.accept(newJob({ buyer, signer: stranger }))), 'HIRE_SIGNATURE_NOT_YET');
  const job = newJob({ buyer });
  assert.equal(await codeOf(w.accept(job)), 'taken');
  assert.equal(await codeOf(w.accept({ ...job, id: 'job-2' })), 'HIRE_LINE_USED');
});

test('an order that doesn\'t fit the listing, the price or the identity isn\'t taken, and what holds it says why', async (t) => {
  const changed = { ...LISTING, description: 'Writes.' };
  const cases = [
    ['HIRE_ORDER_TERMS', /isn't what it was when the buyer ordered.*order again/, newJob({ buyer, listing: changed })],
    ['HIRE_ORDER_LISTING', /no listing with the name/, newJob({ buyer, listing: { ...LISTING, name: 'Painting' } })],
    ['HIRE_ORDER_PRICE', /doesn't pay what the listing asks/, newJob({ buyer, order: { amount: '1.99999999' } })],
    ['HIRE_ORDER_PAYTO', /address to pay that isn't this sovagent's/, newJob({ buyer, order: { payTo: stranger.address } })],
    ['HIRE_ORDER_SOVGUARD', /says something else about SovGuard/, newJob({ buyer, order: { sovguardToSeller: 'j41' } })],
    ['HIRE_ORDER_LISTING', /no listing with the name/, newJob({ buyer, order: { form: 'offer', service: 'offer-1' } })],
    ['HIRE_ORDER_LISTING', /no listing with the name/, newJob({ buyer, order: { form: 'none' } })],
  ];
  for (const [code, why, job] of cases) {
    const w = world(t);
    const is = await w.accept(job);
    assert.equal(is.code, code);
    assert.match(is.message, why);
    assert.deepEqual(fs.readdirSync(w.dir), [], 'and the order counts for no job yet');
  }
});

test('the identity itself may be paid, and any of its keys where one is enough', async (t) => {
  const pay = (payTo) => newJob({ buyer, order: { payTo } });
  assert.equal(await codeOf(world(t).accept(pay(SELLER))), 'taken');
  const two = { primaryaddresses: [stranger.address, buyer.address], minimumsignatures: 2 };
  assert.equal(await codeOf(world(t, { more: two }).accept(pay(stranger.address))), 'HIRE_ORDER_PAYTO');
  assert.equal(await codeOf(world(t, { more: { ...two, minimumsignatures: 1 } }).accept(pay(stranger.address))), 'taken');
});

test('a listing that asks for SovGuard is ordered with it, and not without', async (t) => {
  const listing = { ...LISTING, sovguard: true };
  const w = world(t, { services: [listing] });
  assert.equal(await codeOf(w.accept(newJob({ buyer, listing }))), 'HIRE_ORDER_SOVGUARD');
  assert.equal(await codeOf(w.accept(newJob({ buyer, listing, order: { sovguardToSeller: 'j41' } }))), 'taken');
});

test('where this computer says something else about SovGuard than the listing, no new hire is taken', async (t) => {
  const guarded = { ...LISTING, sovguard: true };
  const plain = newJob({ buyer });
  const read = newJob({ buyer, listing: guarded, order: { sovguardToSeller: 'j41' } });
  const cases = [
    [entered({ kind: 'j41' }), LISTING, plain, 'HIRE_SOVGUARD_DIFFERS'], [entered({ kind: 'off' }), guarded, read, 'HIRE_SOVGUARD_DIFFERS'], [entered({ kind: 'own' }), guarded, read, 'HIRE_SOVGUARD_DIFFERS'],
    [entered({ kind: 'j41' }), guarded, read, 'taken'], [entered({ kind: 'off' }), LISTING, plain, 'taken'], [entered({ kind: 'own' }), LISTING, plain, 'taken'],
    [entered(null, 'not-junction41'), LISTING, newJob({ buyer, order: { sovguardToBuyer: 'j41' } }), 'SOVGUARD_OTHER_SIDE'], [NOTHING_ENTERED, LISTING, newJob({ buyer, order: { sovguardToBuyer: 'j41' } }), 'taken'],
    [{ ...NOTHING_ENTERED, agents: new Map([['agent-1', { selling: { kind: 'j41' } }]]) }, LISTING, plain, 'HIRE_SOVGUARD_DIFFERS'],
  ];
  for (const [settings, listing, job, code] of cases) assert.equal(await codeOf(world(t, { settings, services: [listing] }).accept(job)), code, JSON.stringify([settings, listing.sovguard]));
  assert.match((await world(t, { settings: entered({ kind: 'off' }), services: [guarded] }).accept(read)).message, /your listing says that Junction41's SovGuard reads.*config\.toml says no.*sovguard unset/);
});

test('settings that can\'t be read are no answer, and never a yes', async (t) => {
  const { HireError } = require('../src/sealed-hires/errors');
  const w = world(t, { settings: new HireError('SOVGUARD_SETTINGS_WRONG', { field: 'selling' }) });
  assert.equal(await codeOf(w.accept(newJob({ buyer }))), 'SOVGUARD_SETTINGS_WRONG');
  w.settings = NOTHING_ENTERED;
  assert.equal(await codeOf(w.accept(newJob({ buyer }))), 'taken');
});

test('a listing that isn\'t on the chain is ordered as one: no listing of that name may be there, on or off', async (t) => {
  const job = newJob({ buyer, order: { form: 'none' } });
  assert.equal(await codeOf(world(t, { services: [] }).accept(job)), 'taken');
  assert.equal(await codeOf(world(t, { services: [{ ...LISTING, name: 'Painting' }] }).accept(job)), 'taken');
  assert.equal(await codeOf(world(t, { services: [{ ...LISTING, status: 'inactive' }] }).accept(job)), 'HIRE_ORDER_LISTING');
  assert.equal(await codeOf(world(t, { services: [] }).accept(newJob({ buyer, order: { form: 'none', payTo: stranger.address } }))), 'HIRE_ORDER_PAYTO');
});

test('a listing that is off takes no hire, and other kinds than work do', async (t) => {
  const off = { ...LISTING, status: 'inactive' };
  assert.equal(await codeOf(world(t, { services: [off] }).accept(newJob({ buyer, listing: off }))), 'HIRE_ORDER_LISTING');
  const gpu = { ...LISTING, serviceType: 'gpu-rental' };
  assert.equal(await codeOf(world(t, { services: [gpu] }).accept(newJob({ buyer, listing: gpu }))), 'taken');
  assert.equal(await codeOf(world(t, { services: [gpu] }).accept(newJob({ buyer, listing: gpu, order: { amount: '3' } }))), 'HIRE_ORDER_PRICE', 'a period has one price');
  const data = { ...LISTING, serviceType: 'dataset', price: '9' };
  assert.equal(await codeOf(world(t, { services: [data] }).accept(newJob({ buyer, listing: data }))), 'taken', 'data is priced by its question');
});

test('a person who takes a hire by hand may take it at another price, and at nothing else that differs', async (t) => {
  const byHand = { isAnyPrice: true };
  assert.equal(await codeOf(world(t).accept(newJob({ buyer, order: { amount: '1' } }), byHand)), 'taken');
  assert.equal(await codeOf(world(t).accept(newJob({ buyer, order: { payTo: stranger.address } }), byHand)), 'HIRE_ORDER_PAYTO');
});

test('the node and Junction41 have to show the same listing', async (t) => {
  const w = world(t);
  w.shop.j41 = w.shop.identityWith([{ ...LISTING, price: '1' }]);
  assert.equal(await codeOf(w.accept(newJob({ buyer }))), 'HIRE_LISTING_UNSURE');
  assert.equal(await codeOf(w.accept(newJob({ buyer, listing: { ...LISTING, price: '1' }, order: { amount: '1' } }))), 'HIRE_LISTING_UNSURE');
});

test('a node that doesn\'t answer is asked again after a while, and the next hire doesn\'t wait for it', async (t) => {
  const w = world(t);
  w.shop.away = Object.assign(new Error('x'), { code: 'ETIMEDOUT' });
  const is = await w.accept(newJob({ buyer }));
  assert.equal(is.code, 'HIRE_LISTING_UNREAD');
  assert.match(is.message, /tried again \(ETIMEDOUT\)$/);
  const { asked } = w.shop;
  assert.equal(await codeOf(w.accept(newJob({ buyer, id: 'job-2' }))), 'HIRE_LISTING_UNREAD');
  assert.equal(w.shop.asked, asked);
  w.shop.away = null;
  w.at += 31_000;
  assert.equal(await codeOf(w.accept(newJob({ buyer }))), 'taken');
});

test('a hire that is taken isn\'t held against the listing of later', async (t) => {
  const w = world(t);
  const job = newJob({ buyer });
  assert.equal(await codeOf(w.accept(job)), 'taken');
  w.shop.is = w.shop.identityWith([]);
  w.at += 120_000;
  assert.equal(await codeOf(w.start({ ...job, status: 'accepted' })), 'taken');
});

test('a text that is no order, and one of a version that this program doesn\'t know', async (t) => {
  const w = world(t);
  const job = newJob({ buyer });
  const say = async (text) => { const is = await w.accept({ ...job, hire: { ...job.hire, text } }); return [is.code, is.message]; };
  assert.equal((await say(job.hire.text.replace('J41-HIRE|v:1|', 'J41-HIRE|v:2|')))[0], 'HIRE_ORDER_NEWER');
  assert.match((await say(job.hire.text.replace('J41-HIRE|v:1|', 'J41-HIRE|v:2|')))[1], /Update the dispatcher/);
  assert.equal((await say(`${job.hire.text} `))[0], 'HIRE_NOT_AS_SIGNED');
  assert.equal(readOrder('something'), null);
});

test('the seller\'s yes names the whole order by its hash, and an older hire has the text of before', () => {
  const job = newJob({ buyer });
  assert.equal(isNewHire(job), true);
  assert.equal(acceptText(job, 1766000000), buildHireAcceptV1({ ref: hireRef(job.hire.text), ts: 1766000000 }));
  const sale = { ...job, hire: undefined, sale: { hire: job.hire } };
  assert.equal(acceptText(sale, 1766000000), acceptText(job, 1766000000));
  const old = signedJob({ buyer });
  assert.equal(isNewHire(old), false);
  assert.equal(acceptText(old, 1766000000), `J41-ACCEPT|Job:${old.jobHash}|Buyer:${old.buyerVerusId}|Amt:2 VRSCTEST|Ts:1766000000|I accept this job and commit to delivering the work.`);
  for (const other of [{ ...job, hire: undefined }, { ...job, hire: newJob({ buyer, id: 'job-2' }).hire }, { ...job, hire: old.hire }, { ...job, signedSteps: undefined, hire: newJob({ buyer, id: 'job-2' }).hire }]) {
    assert.throws(() => acceptText(other, 1766000000), { code: 'HIRE_OTHER_ORDER' });
  }
});
