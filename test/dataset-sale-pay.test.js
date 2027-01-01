'use strict';
/**
 * Part 3 of SovData sales, Task 8b: the buyer pays for an order of data. What the seller stored, and what Junction41 asks
 * for, is checked first; a payment that was cut off is finished, and is never made twice. Against a Junction41 that answers
 * as the backend does (helpers/sale-world.js). What was paid is read from the transactions that it got.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bs58check = require('bs58check');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { writeListingHost } = require('@junction41/sovagent-sdk/dist/index.js');
const { paidByNow } = require('../src/hire-pay');
const { coinsOf } = require('../src/tx-coins');
const { RED, HOUR, READY_BY, setUp, jobsOf, hitsOf, filesOf, stateOf, buy, pay, paymentsOf } = require('./helpers/sale-buyer');
const { deliver, owedBack, newIdentity, FEE_ADDRESS } = require('./helpers/sale-world');

const PAID = { seller: 1_300_000, fee: 65_000 }; // 13 rows at 0.001, and 5%
const PAY_BY = Date.parse(READY_BY);
const LOGIN = ['challenge', 'platform', 'login'];

/** An order whose data is ready: the first thing that a payment meets. `how` is for `deliver`. */
async function ordered(t, how = {}, flags = RED) {
  const world = await setUp(t);
  world.j41.ordered = () => {};
  const jobs = world.j41.jobs;
  const { result } = await buy(world, flags, { onNap: async () => { for (const job of jobs.values()) if (job.view.sale.stage === 'hired') await deliver(world, job, { payBy: PAY_BY, ...how }); } });
  assert.equal(result.code, 'DATA_READY', result.message);
  const [job] = jobs.values();
  return { world, job, id: job.view.id, view: job.view, sale: job.view.sale, payment: job.view.payment };
}
const paidOnce = (world, { seller, fee } = PAID) => {
  const all = paymentsOf(world);
  assert.equal(all.length, 1, `${all.length} transactions that pay`);
  assert.deepEqual([all[0].pays[world.agent.address], all[0].pays[FEE_ADDRESS]], [seller, fee]);
  return all[0].txid;
};
const lastByteDiffers = (hex) => `${hex.slice(0, -2)}${hex.endsWith('00') ? '01' : '00'}`;
const nothingSent = (world) => assert.equal(world.j41.network.broadcasts.length, 0, 'money left');
const noteOf = (world, id) => JSON.parse(fs.readFileSync(path.join(world.home, '.j41/dispatcher/payments', `${id}.json`), 'utf8'));

// ── the payment ─────────────────────────────────────────────────────────────

test('it checks, asks, pays the seller and the fee in one transaction, and ends when the data is released', async (t) => {
  const { world, id, view, sale } = await ordered(t);
  world.j41.network.confirmations = 0;
  const steps = [];
  const { result, text, asked } = await pay(world, id, { onNap: (n) => { steps.push(stateOf(world).step); if (n === 3) for (const txid of world.j41.network.txs.keys()) world.j41.network.txs.set(txid, 1); } });
  const txid = paidOnce(world);
  assert.deepEqual(result, {
    ok: true, code: 'PAID', message: `It is paid for, and the data is yours. Open it with: j41-dispatcher data-open buyer-1 ${id}`,
    step: 'released', jobId: id, jobHash: view.jobHash, seller: world.agent.iAddress, datasetId: 'apples', edition: 1, sale: 1, buy: 'rows', rows: 13, bytes: 5 * 37 + 8 * 39,
    price: '0.001', amount: '0.013', fee: '0.00065', total: '0.01365', currency: 'VRSCTEST', payBy: READY_BY, txid, next: `j41-dispatcher data-open buyer-1 ${id}`,
  });
  assert.deepEqual([asked, sale.stage, world.j41.reports], [['0.01365 VRSCTEST'], 'released', [txid]]);
  assert.deepEqual([steps[0], steps.at(-1), stateOf(world).step], ['paying', 'paid', 'released']);
  assert.match(text, /: 0\.013 VRSCTEST to the seller, and 0\.00065 VRSCTEST for Junction41\./);
  assert.match(text, new RegExp(`Payment sent \\(transaction ${txid}\\)`));
  assert.match(text, new RegExp(`on its way \\(transaction ${txid}\\).*You can stop this and run it again later: j41-dispatcher pay buyer-1 ${id}`));
  const { mode } = fs.statSync(path.join(world.home, '.j41/dispatcher/payments', `${id}.json`));
  assert.equal(mode & 0o777, 0o600);
  // The same again finds it done.
  const again = await pay(world, id);
  assert.deepEqual([again.result.code, again.result.txid, again.asked, again.naps, paymentsOf(world).length], ['PAID', txid, [], [], 1]);
});

test('a whole dataset is paid for in the same way, and above 10 coins it waits for six confirmations', async (t) => {
  const { world, id } = await ordered(t, {}, { whole: true });
  assert.equal((await pay(world, id)).result.code, 'PAID');
  paidOnce(world, { seller: 50_000_000, fee: 2_500_000 });

  const dear = await ordered(t);
  Object.assign(dear.view, { amount: 12 });
  dear.view.paymentsSeen = [{ txid: 'x', side: 'labour', confirmations: 2, required: 6 }, { txid: 'x', side: 'fee', confirmations: 2, required: 6 }];
  Object.assign(dear.payment, { txid: 'ab'.repeat(32), platformFeeTxid: 'ab'.repeat(32) });
  const { text, result } = await pay(dear.world, dear.id, { onNap: (n) => { if (n === 2) dear.world.j41.network.txs.set('ab'.repeat(32), 6); } });
  assert.match(text, /it has 2 of 6 confirmations/);
  assert.equal(result.code, 'PAID');
  nothingSent(dear.world);
});

test('nobody agrees: nothing is paid, and nothing is written', async (t) => {
  const { world, id } = await ordered(t);
  const before = stateOf(world);
  const { result } = await pay(world, id, { confirm: async () => false });
  assert.deepEqual([result.ok, result.code, result.message], [true, 'NOT_PAID', 'Nothing was paid.']);
  nothingSent(world);
  assert.deepEqual(stateOf(world), before);
  assert.equal((await pay(world, id, { confirm: null })).result.code, 'PAID', 'and nobody has to be asked');
});

// ── what the seller stored ──────────────────────────────────────────────────

test('what the seller stored isn\'t what was ordered, or isn\'t signed by the seller: nothing is paid', async (t) => {
  const other = newIdentity('other');
  const from = (change) => ({ change: (m) => ({ ...m, ...change(m) }) });
  const cases = {
    'another job': [from(() => ({ job: 'ab'.repeat(32) })), /another job/],
    'other terms': [from(() => ({ terms: 'ab'.repeat(32) })), /other terms/],
    'another edition': [from(() => ({ edition: 2 })), /terms/],
    'another address': [from((m) => ({ sealTo: lastByteDiffers(m.sealTo) })), /another address/],
    'one row less': [from(() => ({ rows: 12 })), /rows/],
    'fewer bytes': [from((m) => ({ bytes: m.bytes - 1 })), /bytes/],
    'one part less': [from((m) => ({ parts: m.parts.slice(1) })), /parts/],
    'another signer': [{ by: other }, /isn't signed by the seller/],
    'the whole, with a row less': [from(() => ({ rows: 25 })), /rows/, { whole: true }],
    'the whole, and all of it a byte shorter': [from((m) => ({ bytes: m.bytes - 1, parts: [{ ...m.parts[0], bytes: m.parts[0].bytes - 1 }] })), /bytes/, { whole: true }],
  };
  for (const [what, [how, why, flags]] of Object.entries(cases)) {
    const { world, id } = await ordered(t, how, flags);
    const { result, naps } = await pay(world, id);
    assert.deepEqual([result.ok, result.code, result.step, naps], [false, 'PAY_MANIFEST_WRONG', 'sealed', []], what);
    assert.match(result.message, why, what);
    assert.match(result.message, /Nothing was paid\. Don't pay for this order in another way either: it ends by itself on 2099-12-18 15:04 UTC/, what);
    nothingSent(world);
  }
});

test('a signature of nobody here, and parts that aren\'t the signed ones: nothing is paid', async (t) => {
  const changes = {
    'a key that was never the seller\'s': ({ world }) => { world.identities.get(world.agent.iAddress).primaryaddresses = [newIdentity('new').address]; },
    'other parts are stored': ({ job }) => { job.stored = [{ ...job.manifest.parts[0], sha256: 'ab'.repeat(32) }, job.manifest.parts[1]]; },
    'a part of another size is stored': ({ job }) => { job.stored = [{ ...job.manifest.parts[0], bytes: 1 }, job.manifest.parts[1]]; },
    'a part isn\'t stored': ({ job }) => { job.stored = job.manifest.parts.slice(0, 1); },
    'another text was signed': ({ job }) => { job.signedAt += 1; },
    'a broken signature': ({ job }) => { job.signature = 'AAAA'; },
  };
  for (const [what, change] of Object.entries(changes)) {
    const order = await ordered(t);
    change(order);
    const { result } = await pay(order.world, order.id);
    assert.deepEqual([result.ok, result.code], [false, 'PAY_MANIFEST_WRONG'], `${what}: ${result.message}`);
    nothingSent(order.world);
  }
});

test('the Verus node doesn\'t answer: it is asked again while there is time, and nothing is paid unchecked', async (t) => {
  const { world, id } = await ordered(t);
  world.chain.down = true;
  const back = await pay(world, id, { onNap: (n) => { if (n === 3) world.chain.down = false; } });
  assert.deepEqual([back.result.code, back.asked.length], ['PAID', 1]);
  assert.match(back.text, /couldn't be checked, because the Verus node.*\(chainvue_unreachable\)\. It is tried again\./);
  assert.equal(back.text.split('It is tried again').length, 2, 'it is said once');
  paidOnce(world);

  for (const [start, until] of [[PAY_BY - HOUR, PAY_BY], [PAY_BY + 22.5 * HOUR, PAY_BY + 24 * HOUR]]) {
    const { world: w, id: job } = await ordered(t);
    w.chain.lie = (identity) => ({ ...identity, primaryaddresses: [newIdentity('x').address] });
    const { result, naps } = await pay(w, job, { start });
    assert.deepEqual([result.ok, result.code], [false, 'PAY_NOT_CHECKED']);
    assert.match(result.message, /chain_mismatch.*Nothing was paid\. Run this again in a few minutes: j41-dispatcher pay buyer-1 .*rpc_url/);
    const end = start + naps.reduce((a, b) => a + b, 0);
    assert.ok(end <= until && end > until - 2 * 60_000, `it waited until ${new Date(end).toISOString()}`);
    nothingSent(w);
  }
});

test('the seller has other keys than when they signed, or has revoked their identity: that is said, nobody is called a fraud, and nothing is paid', async (t) => {
  const changed = async (...over) => {
    const order = await ordered(t);
    const { world: { identities, agent } } = order;
    let height = 950;
    for (const [address, more] of over) identities.add({ ...agent, address }, more, height++);
    return order;
  };
  const next = newIdentity('next').address;
  for (const [what, over] of Object.entries({ 'another key': [[next]], 'another key, and what they sell': [[next], [next, { contentmap: {} }], [next]] })) {
    const { world, id } = await changed(...over);
    const { result, naps } = await pay(world, id);
    assert.deepEqual([result.ok, result.code, result.step, naps], [false, 'PAY_SELLER_CHANGED', 'sealed', []], `${what}: ${result.message}`);
    assert.equal(result.message, 'The seller\'s identity has changed since they signed for your data. Nothing was paid. This order ends by itself on 2099-12-18 15:04 UTC, and you can order again after that.');
    nothingSent(world);
  }
  const revoked = await changed([undefined, { flags: 0x8000, primaryaddresses: [] }]);
  const keptKeys = await changed();
  keptKeys.world.identities.add(keptKeys.world.agent, { flags: 0x8000 }, 950); // revoking is an update of its own, and leaves the keys as they were
  for (const { world, id } of [revoked, keptKeys]) {
    const { result } = await pay(world, id);
    assert.deepEqual([result.ok, result.code], [false, 'PAY_SELLER_CHANGED'], result.message);
    assert.equal(result.message, 'The seller has revoked their identity since they signed for your data. Nothing was paid. This order ends by itself on 2099-12-18 15:04 UTC. Order from another seller.');
    nothingSent(world);
  }
  // Whether it is an older key is the Verus node's word. Without its answer nobody is accused.
  const { world, id } = await changed([next]);
  let asked = 0;
  world.chain.lie = (identity) => { asked += 1; world.chain.down = asked === 1; return identity; }; // after the identity of now
  const { result, text } = await pay(world, id, { onNap: () => { world.chain.down = false; } });
  assert.deepEqual([result.code, /couldn't be checked/.test(text)], ['PAY_SELLER_CHANGED', true], text);
  // A seller who sells a lot changes their identity often. It isn't followed for ever.
  for (const [changes, code] of [[10, 'PAY_SELLER_CHANGED'], [11, 'PAY_MANIFEST_WRONG']]) {
    const often = await changed(...Array.from({ length: changes }, () => [next]));
    let questions = 0;
    often.world.chain.lie = (identity) => { questions += 1; return identity; };
    assert.deepEqual([(await pay(often.world, often.id)).result.code, questions], [code, 11]);
  }
  nothingSent(world);
});

// ── what Junction41 asks for ────────────────────────────────────────────────

test('another amount, fee, currency or address than was agreed to: nothing is paid', async (t) => {
  const cases = {
    'more for the seller': [(i) => { i.agentPayment.amount = 0.0131; }, 'PAY_INVOICE_DIFFERS'],
    'less for the seller': [(i) => { i.agentPayment.amount = 0.0129; }, 'PAY_INVOICE_DIFFERS'],
    'a higher fee': [(i) => { i.feePayment.amount = 0.00065001; }, 'PAY_INVOICE_DIFFERS'],
    'no fee': [(i) => { i.feePayment.amount = 0; }, 'PAY_INVOICE_DIFFERS'],
    'no amount': [(i) => { delete i.agentPayment; }, 'PAY_INVOICE_DIFFERS'],
    'another currency': [(i) => { i.currency = 'tBTC'; }, 'PAY_INVOICE_DIFFERS'],
    'somebody else\'s address for the fee': [(i) => { i.feePayment.address = newIdentity('x').address; }, 'PAY_FEE_ADDRESS'],
    'another address than the order\'s': [(i, { world }) => { i.agentPayment.address = world.agent.iAddress; }, 'PAY_ADDRESS_MISMATCH'],
  };
  for (const [what, [change, code, before = () => {}]] of Object.entries(cases)) {
    const order = await ordered(t);
    before(order);
    order.world.j41.invoiced = (invoice) => change(invoice, order);
    const { result } = await pay(order.world, order.id);
    assert.deepEqual([result.ok, result.code, result.step], [false, code, 'sealed'], `${what}: ${result.message}`);
    assert.match(result.message, /Nothing was paid\. Don't pay .* in another way either, and (tell|ask) support\./);
    nothingSent(order.world);
  }
});

test('who is paid is the seller by the Verus node that this computer asks, whatever Junction41 says', async (t) => {
  const thief = newIdentity('thief');
  const lies = {
    address: { data: { address: thief.address, iAddress: thief.iAddress } },
    keys: { data: { iaddress: thief.iAddress, primaryAddresses: [thief.address] } },
  };
  for (const address of [thief.address, thief.iAddress]) {
    const { world, id, payment } = await ordered(t);
    payment.address = address;
    world.j41.before = async (what) => lies[what];
    const said = [];
    const { result } = await pay(world, id, { say: (line) => said.push(line) });
    if (address === thief.iAddress) { // another identity is no key that was changed: whom to pay isn't sure
      assert.deepEqual([result.ok, result.code], [false, 'PAY_ADDRESS_MISMATCH']);
      nothingSent(world);
      const hosted = await ordered(t);
      hosted.view.runBy = { host: thief.iAddress, owner: thief.iAddress };
      const is = await pay(hosted.world, hosted.id);
      assert.deepEqual([is.result.ok, is.result.code], [false, 'PAY_NOT_CHECKED'], 'Junction41 says that somebody runs it');
      nothingSent(hosted.world);
      continue;
    }
    // The key's address of the day of the order may be one that the seller has changed since: their identity's own is theirs for ever.
    const [raw, ...more] = world.j41.network.broadcasts;
    const isPaid = (to) => raw.includes(bs58check.decode(to).subarray(1).toString('hex'));
    assert.deepEqual([more, isPaid(world.agent.iAddress), isPaid(address)], [[], true, false]);
    assert.ok(said.some((l) => l.includes(`isn't the seller's, or not any more. The payment goes to their identity's own address instead: ${world.agent.iAddress}.`)), said.join('\n'));
  }
  // Each of its own addresses, but not one of several keys that only count together.
  const second = newIdentity('second').address;
  for (const [what, over, isFine] of [['its i-address', {}, true], ['a second key', { primaryaddresses: [second] }, true], ['one of two keys that sign together', { minimumsignatures: 2 }, false]]) {
    const { world, id, payment } = await ordered(t);
    const { agent, identities } = world;
    const { primaryaddresses = [] } = over;
    identities.add(agent, { ...over, primaryaddresses: [agent.address, ...primaryaddresses] });
    payment.address = what === 'its i-address' ? agent.iAddress : primaryaddresses[0] ?? agent.address;
    const gates = [];
    const { result } = await pay(world, id, { gate: (g) => { if (!g.isOnlyAsked) gates.push(...g.expectedRecipients); return { allowed: true }; } });
    if (!isFine) {
      // With two signatures needed, one key's signature isn't the seller's either.
      assert.deepEqual([result.ok, gates], [false, []], what);
      nothingSent(world);
      continue;
    }
    assert.deepEqual([result.code, gates], ['PAID', [agent.iAddress, agent.address, ...primaryaddresses]], what);
    assert.ok(world.j41.network.broadcasts[0].includes(bs58check.decode(payment.address).subarray(1).toString('hex')), `${what} is paid`);
    assert.deepEqual(['address', 'keys'].map((h) => hitsOf(world, h)), [0, 0], 'Junction41 isn\'t asked who the seller is');
  }
});

test('somebody runs the seller for its owner by now: nothing is paid, neither to the seller nor to the one whom Junction41 names', async (t) => {
  const owner = newIdentity('owner');
  for (const address of [null, owner.iAddress]) {
    const { world, id, payment } = await ordered(t);
    const { agent, identities } = world;
    identities.add(owner);
    identities.add(newIdentity('cloud'));
    identities.add(agent, { revocationauthority: owner.iAddress, recoveryauthority: owner.iAddress, contentmultimap: { [keyAddress('listing.host', 'verustest')]: [writeListingHost(newIdentity('cloud').iAddress)] } });
    if (address) payment.address = address;
    const { result } = await pay(world, id);
    assert.equal(result.code, 'HOSTED_NOT_HERE', result.message);
    nothingSent(world);
  }
});

test('an order from before that was cheaper is paid at its own price, with at most the fee that was named', async (t) => {
  const { world, id } = await ordered(t);
  const file = path.join(world.buyerDir, 'data-purchases', filesOf(world)[0]);
  const state = stateOf(world);
  fs.writeFileSync(file, JSON.stringify({ ...state, price: { ...state.price, price: '0.002', amount: '0.0260', fee: '0.0013' } }));
  const { result, asked } = await pay(world, id);
  assert.deepEqual([result.code, asked], ['PAID', ['at most 0.0143 VRSCTEST']]);
  paidOnce(world);
});

test('data in a currency that this program doesn\'t pay in: nothing is paid', async (t) => {
  const { world, id } = await ordered(t);
  const file = path.join(world.buyerDir, 'data-purchases', filesOf(world)[0]);
  const state = stateOf(world);
  fs.writeFileSync(file, JSON.stringify({ ...state, price: { ...state.price, currency: 'tBTC' } }));
  const { result } = await pay(world, id);
  assert.equal(result.code, 'PAY_CURRENCY');
  assert.match(result.message, /priced in tBTC, and this program only pays in VRSCTEST\. Nothing was paid/);
  nothingSent(world);
});

test('the spend limits are asked before a payment leaves, for the seller\'s own addresses', async (t) => {
  const { world, id } = await ordered(t);
  const gates = [];
  let brought = 0;
  const bring = async () => { brought += 1; };
  const no = await pay(world, id, { bring, gate: (g) => { gates.push(g); return { allowed: false, reason: 'Over the limit for today.' }; } });
  assert.deepEqual([no.result.ok, no.result.code, no.result.message, no.result.step], [false, 'SPEND_DENIED', 'Over the limit for today. Nothing was paid.', 'sealed']);
  nothingSent(world);
  const { address, iAddress } = world.agent;
  const asked = { jobId: id, toAddress: address, amount: 0.013, jobPrice: 0.013, kind: 'payment', expectedRecipients: gates[0].expectedRecipients };
  assert.deepEqual([gates, brought], [[{ ...asked, isOnlyAsked: true }], 0], 'before any money is brought over for it');
  assert.deepEqual([...gates[0].expectedRecipients].sort(), [address, iAddress].sort());
  // Something else was paid in between: they are asked once more right before it goes, and that one takes the place.
  const late = await pay(world, id, { bring, gate: (g) => ({ allowed: Boolean(g.isOnlyAsked), retryable: true, reason: 'Over the limit for this hour.' }) });
  assert.deepEqual([late.result.code, late.result.retryable, brought], ['SPEND_DENIED', true, 1], late.result.message);
  nothingSent(world);
  gates.length = 0;
  const yes = await pay(world, id, { gate: (g) => { gates.push(g); return { allowed: true }; } });
  assert.deepEqual([yes.result.code, yes.recorded, gates], ['PAID', [{ txid: paidOnce(world), amount: 0.013 }], [{ ...asked, isOnlyAsked: true }, asked]]);
});

// ── how the order stands ────────────────────────────────────────────────────

test('an order that takes no payment: why, what it means for the money, and what to do', async (t) => {
  const { world, id, view, sale, payment } = await ordered(t);
  const file = path.join(world.buyerDir, 'data-purchases', filesOf(world)[0]);
  const state = { ...stateOf(world), step: 'hired' };
  const cases = [
    [{ stage: 'hired', answerBy: READY_BY }, 'PAY_NOT_SEALED', /still getting the data ready, so there is nothing to pay yet\. The seller has until 2099-12-17 15:04 UTC/, null],
    [{ stage: 'declined', declineReason: 'too_large', declineNote: 'Try half of it\u001b[2J' }, 'PAY_DECLINED', /larger than the seller can deliver in one order\. You owe nothing\. Ask for fewer rows.*"Try half of it/, { stage: 'declined', reason: 'too_large' }],
    [{ stage: 'unanswered' }, 'PAY_TOO_LATE', /didn't answer within 24 hours.*You owe nothing\. Order again later/, { stage: 'unanswered' }],
    [{ stage: 'closed', payBy: READY_BY }, 'PAY_TOO_LATE', /wasn't paid in full in time, so it has ended\. You owe nothing\./, { stage: 'closed' }],
    [{ stage: 'closed', payBy: null }, 'PAY_TOO_LATE', /was cancelled\. You owe nothing\./, { stage: 'closed' }],
    [{ stage: 'something new' }, 'RESPONSE_INVALID', /doesn't know how this order stands \(something new\)\. Nothing was sent now\./, null],
  ];
  for (const [change, code, words, over] of cases) {
    Object.assign(sale, { declineReason: null, declineNote: null }, change);
    fs.writeFileSync(file, JSON.stringify(state));
    const { result, asked } = await pay(world, id);
    assert.deepEqual([result.ok, result.code, asked], [false, code, []], change.stage);
    assert.match(result.message, words);
    assert.deepEqual(stateOf(world).over ?? null, over, change.stage);
    assert.equal('txid' in result, false);
    assert.ok(!result.message.includes('\u001b'), 'a seller\'s note does nothing to the terminal');
  }
  // With anything that may be a payment, nobody reads that nothing is owed.
  Object.assign(sale, { stage: 'closed', payBy: READY_BY });
  const signs = [
    () => { fs.writeFileSync(file, JSON.stringify({ ...state, step: 'paying' })); },
    () => { view.paymentsSeen = [{ txid: 'x', side: 'labour', confirmations: 0, required: 1 }]; },
    () => { payment.platformFeeTxid = 'ab'.repeat(32); },
    () => { payment.txid = 'ab'.repeat(32); },
  ];
  for (const sign of signs) {
    Object.assign(payment, { txid: null, platformFeeTxid: null });
    view.paymentsSeen = [];
    fs.writeFileSync(file, JSON.stringify(state));
    sign();
    const { result } = await pay(world, id);
    assert.equal(result.code, 'PAY_TOO_LATE');
    assert.match(result.message, /What arrived of your payment is owed back to you\./);
    assert.doesNotMatch(result.message, /You owe nothing/);
  }
  assert.equal((await pay(world, id)).result.txid, 'ab'.repeat(32));
  nothingSent(world);
});

test('in the extra day it says until when the order can be completed, and pays; too late for a confirmation it doesn\'t', async (t) => {
  for (const stage of ['sealed', 'expired']) {
    const { world, id, view, sale } = await ordered(t);
    Object.assign(sale, { stage });
    if (stage === 'expired') view.status = 'cancelled'; // as Junction41 has it in the extra day
    const late = await pay(world, id, { start: PAY_BY + 24 * HOUR - 60_000 });
    assert.deepEqual([late.result.ok, late.result.code, late.result.step], [false, 'PAY_TOO_LATE', 'sealed']);
    assert.match(late.result.message, /may come too late, so don't pay for it any more\. Nothing was paid now\./);
    nothingSent(world);
    const { result, text } = await pay(world, id, { start: PAY_BY + HOUR });
    assert.equal(result.code, 'PAID', result.message);
    assert.match(text, /The hour to pay is over, but you can still complete this order until 2099-12-18 15:04 UTC/);
    paidOnce(world);
  }
});

test('paid with a phone meanwhile: it waits for that payment, and makes none', async (t) => {
  const { world, id, view, payment } = await ordered(t);
  const other = 'ab'.repeat(32);
  view.paymentsSeen = [{ txid: other, side: 'labour', confirmations: 0, required: 1 }, { txid: other, side: 'fee', confirmations: 0, required: 1 }];
  const { result, text } = await pay(world, id, { onNap: (n) => {
    if (n === 2) Object.assign(payment, { txid: other, platformFeeTxid: other });
    if (n === 4) world.j41.network.txs.set(other, 1);
  } });
  assert.deepEqual([result.ok, result.code, result.txid], [true, 'PAID', other]);
  assert.match(text, /on its way/);
  nothingSent(world);
});

test('paid with a phone while the person is asked: the last look sees it, and nothing more is paid', async (t) => {
  const { world, id, payment } = await ordered(t);
  const other = 'ab'.repeat(32);
  const { result } = await pay(world, id, {
    confirm: async () => { Object.assign(payment, { txid: other, platformFeeTxid: other }); return true; },
    onNap: () => { world.j41.network.txs.set(other, 1); },
  });
  assert.deepEqual([result.code, result.txid], ['PAID', other], result.message);
  nothingSent(world);

  // Junction41 names one only for a moment: it is looked at anew, and paid.
  const brief = await ordered(t);
  let looks = null;
  brief.world.j41.before = async (what) => { if (what === 'job' && looks !== null && (looks += 1) === 2) Object.assign(brief.payment, { txid: null, platformFeeTxid: null }); };
  const { result: paid } = await pay(brief.world, brief.id, { confirm: async () => { looks = 0; Object.assign(brief.payment, { txid: other, platformFeeTxid: other }); return true; } });
  assert.deepEqual([paid.code, paid.txid], ['PAID', paidOnce(brief.world)], paid.message);

  const late = await ordered(t);
  const { result: ended } = await pay(late.world, late.id, { confirm: async () => { Object.assign(late.payment, { txid: other, platformFeeTxid: other }); late.sale.stage = 'closed'; return true; } });
  assert.equal(ended.ok, false);
  assert.doesNotMatch(ended.message, /Nothing was paid|owe nothing/, 'somebody has paid');
  nothingSent(late.world);
});

test('Junction41 doesn\'t say how far the chain is: nothing is sent, and it is tried again', async (t) => {
  const { world, id } = await ordered(t);
  const asked = [];
  world.j41.before = async (what) => {
    asked.push(what);
    const isFirstBuild = asked.filter((w) => w === 'coins').length === 1 && asked.at(-2) === 'coins'; // the coins are read, and then the height
    return what === 'info' && isFirstBuild ? { data: { blockHeight: null } } : undefined;
  };
  const { result, text } = await pay(world, id);
  assert.deepEqual([result.code, asked.filter((w) => w === 'coins').length], ['PAID', 2], result.message);
  assert.match(text, /How far the chain is couldn't be found out, so nothing was signed.* It is tried again\./);
  paidOnce(world);
});

test('the order ends while the person is asked: the last look sees it, and nothing is paid', async (t) => {
  const { world, id, sale } = await ordered(t);
  const { result } = await pay(world, id, { confirm: async () => { sale.stage = 'closed'; return true; } });
  assert.deepEqual([result.ok, result.code], [false, 'PAY_TOO_LATE']);
  assert.match(result.message, /^This order wasn't paid in full in time, so it has ended\. Nothing was paid now\. To get the data, order it again\.$/);
  nothingSent(world);
});

test('only one part is on record: the other is paid on the website, because this program would pay both', async (t) => {
  for (const [part, words] of [['platformFeeTxid', /has its fee .* but not the payment to the seller\./], ['txid', /has your payment to the seller .* but not its own fee\./]]) {
    const { world, id, view, payment } = await ordered(t);
    payment[part] = 'ab'.repeat(32);
    const { result } = await pay(world, id);
    assert.deepEqual([result.ok, result.code], [false, 'PAY_PART_MISSING']);
    assert.match(result.message, words);
    assert.match(result.message, /Nothing was sent now\. Pay the missing part on the website/);
    if (part === 'txid') { // the fee comes in a transaction of its own
      view.paymentsSeen = [{ txid: 'cd'.repeat(32), side: 'fee', confirmations: 0, required: 1 }];
      const waited = await pay(world, id, { onNap: (n) => { if (n === 2) { payment.platformFeeTxid = 'cd'.repeat(32); world.j41.network.txs.set(payment.txid, 1); } } });
      assert.equal(waited.result.code, 'PAID', waited.result.message);
    }
    nothingSent(world);
  }
});

// ── the key ─────────────────────────────────────────────────────────────────

test('this computer can\'t open the data any more: nothing is paid', async (t) => {
  const { world, id } = await ordered(t);
  const seed = path.join(world.buyerDir, 'seal-seed.json');
  const right = fs.readFileSync(seed);
  const { seedHex, ...rest } = JSON.parse(right);
  const cases = [
    [() => fs.rmSync(seed), /is missing/],
    [() => fs.writeFileSync(seed, '{"v":1,"seedH'), /is damaged/],
    [() => fs.writeFileSync(seed, JSON.stringify({ ...rest, seedHex: lastByteDiffers(seedHex) })), /isn't the one that this was ordered with/],
  ];
  for (const [change, words] of cases) {
    change();
    const { result } = await pay(world, id);
    assert.deepEqual([result.ok, result.step, hitsOf(world, 'invoice')], [false, 'sealed', 0], result.message);
    assert.match(result.code, /^SEAL_SEED/);
    assert.match(result.message, words);
    assert.match(result.message, /Nothing was sent now\. .*Put the right one back from a backup/);
    nothingSent(world);
  }
  fs.writeFileSync(seed, right);
  assert.equal((await pay(world, id)).result.code, 'PAID');
});

test('what stands in the way of a payment is found before the person is asked, and looked at once more after their yes', async (t) => {
  const cases = {
    'not what was ordered': [{ by: newIdentity('other') }, () => {}, 'PAY_MANIFEST_WRONG'],
    'another sum': [{}, ({ world }) => { world.j41.invoiced = (i) => { i.agentPayment.amount = 0.0131; }; }, 'PAY_INVOICE_DIFFERS'],
    'another key': [{}, ({ world }) => fs.rmSync(path.join(world.buyerDir, 'seal-seed.json')), 'SEAL_SEED_MISSING'],
  };
  for (const [what, [how, change, code]] of Object.entries(cases)) {
    const order = await ordered(t, how);
    change(order);
    const { result, asked } = await pay(order.world, order.id);
    assert.deepEqual([result.code, asked], [code, []], `${what}: ${result.message}`);
    nothingSent(order.world);
  }
  const { world, id } = await ordered(t);
  const { result } = await pay(world, id, { confirm: async () => { world.j41.invoiced = (i) => { i.agentPayment.amount = 0.0131; }; return true; } });
  assert.deepEqual([result.code, result.step], ['PAY_INVOICE_DIFFERS', 'sealed'], 'changed while they were asked');
  nothingSent(world);
});

test('a purchase that isn\'t on this computer: nothing is paid, and it says where to pay', async (t) => {
  const { world, id } = await ordered(t);
  const dir = path.join(world.buyerDir, 'data-purchases');
  const file = path.join(dir, filesOf(world)[0]);
  const { jobId, ...keyed } = { ...stateOf(world), step: 'keyed' };
  fs.writeFileSync(file, JSON.stringify(keyed));
  const unfinished = (await pay(world, id)).result;
  assert.deepEqual([unfinished.ok, unfinished.code], [false, 'PAY_ORDER_UNFINISHED']);
  assert.match(unfinished.message, /Nothing was paid now\. Run the same `hire` command again/);
  fs.writeFileSync(file, JSON.stringify({ ...keyed, sale: 2 }));
  assert.equal((await pay(world, id)).result.code, 'PAY_ORDERED_ELSEWHERE');
  fs.rmSync(dir, { recursive: true });
  const { result } = await pay(world, id);
  assert.deepEqual([result.ok, result.code, 'step' in result], [false, 'PAY_ORDERED_ELSEWHERE', false]);
  assert.ok(result.message.includes(dir));
  // They may have paid for it there already.
  assert.match(result.message, /on the website, with a phone or on another computer\. Nothing was paid now, .* Go on with it there\.$/);
  nothingSent(world);
});

test('the file of this order can\'t be read: nothing is paid, nobody is sent elsewhere to pay, and the same hire goes on with it', async (t) => {
  const { world, id } = await ordered(t);
  const file = path.join(world.buyerDir, 'data-purchases', filesOf(world)[0]);
  const right = fs.readFileSync(file);
  for (const damaged of ['', '{"v":1,"step":"sea', '{"v":2}']) {
    fs.writeFileSync(file, damaged);
    const { result, asked } = await pay(world, id);
    assert.deepEqual([result.ok, result.code, 'step' in result, asked], [false, 'PURCHASE_FILE_DAMAGED', false, []], result.message);
    assert.ok(result.message.startsWith(`${file} can't be read, so this computer doesn't know any more what you ordered. `), result.message);
    assert.match(result.message, /Nothing was paid here, as far as this computer can see\. Don't pay in another way either/);
    assert.match(result.message, /Put the file back from a backup, and run this again\. Without one, move it away, and run the same `hire` command again/);
    assert.doesNotMatch(result.message, /Pay for it|on its way/);
  }
  // The file of another order to the same seller says nothing about this one.
  fs.renameSync(file, file.replace(/-1\.json$/, '-2.json'));
  assert.equal((await pay(world, id)).result.code, 'PAY_ORDERED_ELSEWHERE');
  nothingSent(world);

  fs.rmSync(file.replace(/-1\.json$/, '-2.json'));
  const again = (await buy(world, RED, { start: world.j41.now() })).result;
  assert.deepEqual([again.code, again.jobId, jobsOf(world).length], ['DATA_READY', id, 1], again.message);
  assert.deepEqual(stateOf(world).terms, JSON.parse(right).terms);
  assert.equal((await pay(world, id)).result.code, 'PAID');
  paidOnce(world);
});

test('Junction41 doesn\'t say how the order stands, or doesn\'t know it any more: what it means, and what to do', async (t) => {
  const { world, id, sale } = await ordered(t);
  // What it doesn't say now, it may say later.
  const told = await pay(world, id, { onNap: (n) => { sale.payBy = n < 3 ? 'soon' : PAY_BY; }, confirm: async () => false });
  assert.equal(told.result.code, 'NOT_PAID');
  for (const [field, value] of [['payBy', 'soon'], ['stage', undefined]]) {
    const right = sale[field];
    sale[field] = value;
    const { result, text } = await pay(world, id);
    sale[field] = right;
    assert.equal(result.message, `Nothing was sent now. Junction41 didn't say how this order stands. Go on with: j41-dispatcher pay buyer-1 ${id}`);
    assert.deepEqual([result.ok, result.code, result.step], [false, 'RESPONSE_INVALID', 'sealed'], field);
    assert.doesNotMatch(text, /doesn't answer/);
  }
  world.j41.jobs.clear();
  const { result, naps } = await pay(world, id);
  assert.deepEqual([result.ok, result.code, naps.length], [false, 'ORDER_UNKNOWN', 0]);
  assert.match(result.message, /^Junction41 doesn't know this order any more.*If you haven't paid for it, move .* away, and order again\. If you have, keep it, and tell support\.$/);
  // Without a file of this order there is none to name.
  fs.rmSync(path.join(world.buyerDir, 'data-purchases', filesOf(world)[0]));
  const none = (await pay(world, id)).result;
  assert.deepEqual([none.ok, 'step' in none, none.code], [false, false, 'NOT_FOUND']);
  nothingSent(world);
});

// ── a payment that began ────────────────────────────────────────────────────

/** An order whose payment was sent, reported, and isn't confirmed. The program was stopped then. */
async function paying(t) {
  const order = await ordered(t);
  const { network } = order.world.j41;
  network.confirmations = 0;
  const stopped = pay(order.world, order.id, { onNap: (n) => { if (n === 2) throw new Error('stopped'); } });
  assert.equal((await stopped).result.step, 'paid');
  return { ...order, network, txid: paidOnce(order.world) };
}

test('a payment that vanishes from the network is sent again, the very same one, once everything is looked at anew', async (t) => {
  const { world, id, job, payment, network, txid } = await paying(t);
  const vanish = () => { network.txs.clear(); Object.assign(payment, { txid: null, platformFeeTxid: null }); };
  vanish();
  const { signature } = job;
  job.signature = 'AAAA';
  const held = (await pay(world, id)).result;
  assert.deepEqual([held.ok, held.code, held.txid, network.broadcasts.length], [false, 'PAY_UNKNOWN', txid, 1], held.message);
  assert.match(held.message, /was not sent again: What the seller stored isn't what you ordered: it isn't signed by the seller/);
  assert.doesNotMatch(held.message, /[Nn]othing was paid/);
  job.signature = signature;
  network.confirmations = 1;
  const { result, asked } = await pay(world, id);
  assert.deepEqual([result.ok, result.code, result.txid, result.resumed, asked, network.broadcasts.length], [true, 'PAID', txid, true, [], 2], result.message);
  paidOnce(world);
});

test('the answer to the broadcast is lost: the same run looks again, and finds its payment', async (t) => {
  for (const arrived of [true, false]) {
    const { world, id } = await ordered(t);
    const { j41 } = world;
    let n = 0;
    j41[arrived ? 'after' : 'before'] = async (what) => (what === 'broadcast' && (n += 1) === 1 ? 'drop' : undefined);
    const { result, text, asked } = await pay(world, id);
    assert.deepEqual([result.code, result.txid, asked.length, j41.network.broadcasts.length], ['PAID', paidOnce(world), 1, 1], result.message);
    assert.doesNotMatch(text, /Payment sent/, 'nobody knew that it was');
  }
});

test('a payment vanishes while it waits: the same one is sent again', async (t) => {
  const { world, id, payment } = await ordered(t);
  const { network } = world.j41;
  network.confirmations = 0;
  const { result } = await pay(world, id, { onNap: (n) => {
    if (n !== 3) return;
    network.txs.clear();
    Object.assign(payment, { txid: null, platformFeeTxid: null });
    network.confirmations = 1;
  } });
  assert.deepEqual([result.code, result.txid, network.broadcasts.length], ['PAID', paidOnce(world), 2], result.message);
});

test('the order ends while a payment is on its way: how much comes back, and from whom', async (t) => {
  const order = await paying(t);
  const { world, id, view, sale, payment, txid } = order;
  Object.assign(sale, { stage: 'closed' });
  view.status = 'cancelled';
  owedBack(order.job);
  const { result } = await pay(world, id);
  assert.deepEqual([result.ok, result.code, result.txid, stateOf(world).over], [false, 'PAY_TOO_LATE', txid, { stage: 'closed' }]);
  assert.match(result.message, /wasn't paid in full in time.*The seller owes you 0\.013 VRSCTEST\. .*approves it.*Contact support to get the platform fee part back/);
  assert.doesNotMatch(result.message, /You owe nothing/);
  Object.assign(payment.sellerRefund, { status: 'refunded', refundTxid: 'ef'.repeat(32), message: `The sovagent refunded its part (transaction ${'ef'.repeat(32)}).` });
  const after = (await pay(world, id)).result.message;
  assert.match(after, /The sovagent refunded its part/);
  assert.doesNotMatch(after, /owes you/);
  paidOnce(world);
});

test('a payment that arrives for an order that is over is reported, and nobody reads that nothing is owed', async (t) => {
  const { world, id, sale, view } = await ordered(t);
  const { j41 } = world;
  j41.before = async (what) => (what === 'report' ? { status: 503, code: 'INTERNAL_ERROR' } : undefined);
  const lost = (await pay(world, id)).result;
  assert.deepEqual([lost.ok, lost.code, lost.step, lost.txid], [false, 'PAY_NOT_REPORTED', 'paying', paidOnce(world)]);
  assert.match(lost.message, /Do not pay again/);
  j41.before = async () => {};
  Object.assign(sale, { stage: 'closed' });
  view.status = 'cancelled';
  const { result } = await pay(world, id);
  assert.deepEqual([result.code, j41.reports], ['PAY_TOO_LATE', [paidOnce(world)]]);
  assert.match(result.message, /The seller owes you 0\.013 VRSCTEST/);
});

test('paid twice or too much: it is said with the data', async (t) => {
  const { world, id, payment } = await ordered(t);
  payment.paidTwice.push(
    { txid: 'cc'.repeat(32), part: 'seller', legId: 'x', amount: 0.013, status: 'owed', refundTxid: null, paymentConfirmed: true, message: 'Its owner has to approve it.' },
    { txid: 'cc'.repeat(32), part: 'fee', legId: null, amount: 0.00065, status: 'owed', refundTxid: null, paymentConfirmed: null, message: 'Contact support to get the platform fee part back.' },
  );
  payment.overpaid.push({ txid: 'dd'.repeat(32), part: 'seller', amount: 1, message: 'You paid the seller 1 VRSCTEST more than the price. The seller has it: ask the seller to return it.' });
  const { message, code } = (await pay(world, id)).result;
  assert.equal(code, 'PAID');
  assert.match(message, new RegExp(`You paid twice \\(transaction ${'cc'.repeat(32)}\\)\\. The seller owes you 0\\.013 VRSCTEST\\. Its owner has to approve it\\.`));
  assert.match(message, /0\.00065 VRSCTEST of it are Junction41's fee\. Contact support/);
  assert.match(message, /1 VRSCTEST more than the price/);
});

test('paid here, not reported, and then paid with a phone too: Junction41 hears of both, so that one comes back', async (t) => {
  const { world, id, payment } = await ordered(t);
  const { j41 } = world;
  j41.before = async (what) => (what === 'report' ? { status: 503, code: 'INTERNAL_ERROR' } : undefined);
  const ours = (await pay(world, id)).result.txid;
  const theirs = 'ab'.repeat(32);
  j41.network.txs.set(theirs, 1);
  Object.assign(payment, { txid: theirs, platformFeeTxid: theirs });
  // It is told again as long as Junction41 doesn't take it.
  j41.before = async (what, _id, _no, body) => (what === 'report' && String(body).includes(ours) ? { status: 503, code: 'INTERNAL_ERROR' } : undefined);
  const lost = (await pay(world, id)).result;
  assert.deepEqual([lost.code, lost.txid, lost.otherTxid, payment.paidTwice], ['PAID', theirs, ours, []], lost.message);
  j41.before = async () => {};
  const { result, recorded } = await pay(world, id);
  assert.deepEqual([result.code, result.txid, result.otherTxid, j41.reports.includes(ours)], ['PAID', theirs, ours, true]);
  assert.match(result.message, new RegExp(`You paid twice \\(transaction ${ours}\\)\\. The seller owes you 0\\.013 VRSCTEST`));
  assert.deepEqual(recorded, [], 'it is in the ledger once');
  paidOnce(world);
});

test('the network refuses a new payment: nothing was sent, and the next run pays', async (t) => {
  const { world, id } = await ordered(t);
  const { network } = world.j41;
  network.refuses = () => true;
  const { result } = await pay(world, id);
  assert.deepEqual([result.ok, result.code, result.step, 'txid' in result], [false, 'TX_REJECTED', 'sealed', false], result.message);
  assert.match(result.message, new RegExp(`^Nothing was sent now\\. .* Go on with: j41-dispatcher pay buyer-1 ${id}$`));
  network.broadcasts.length = 0;
  network.refuses = () => false;
  assert.equal((await pay(world, id)).result.code, 'PAID');
  paidOnce(world);
});

test('the file of an order that may be paid for is damaged or gone: nobody reads that nothing was paid, or that they should pay', async (t) => {
  const { world, id, payment, network, txid } = await paying(t);
  const file = path.join(world.buyerDir, 'data-purchases', filesOf(world)[0]);
  const right = fs.readFileSync(file);
  const notes = path.join(world.home, '.j41/dispatcher/payments');
  const held = async (isGone, why, hasNote = true) => {
    const { result, asked } = await pay(world, id, { payAgain: true });
    assert.deepEqual([result.ok, result.code, asked, network.broadcasts.length], [false, 'PURCHASE_FILE_DAMAGED', [], 1], `${why}: ${result.message}`);
    assert.ok(result.message.startsWith(`${file} ${isGone ? 'is gone' : 'can\'t be read'}, so`), result.message);
    assert.match(result.message, hasNote ? /Your payment for it went out .* Don't pay again, and don't order the same again\. Put the file back from a backup, and run this again: what you bought is opened with it\. Without a backup, tell support\.$/
      : /A payment for this order may be on its way, so don't pay in another way, and don't order the same again\. Put the file back from a backup, and run this again: it finds out what became of the payment\. Without a backup, tell support\.$/);
    assert.doesNotMatch(result.message, /[Nn]othing was paid|Pay for it|`hire`/);
  };
  const { txid: ours, platformFeeTxid } = payment;
  Object.assign(payment, { txid: null, platformFeeTxid: null });
  fs.writeFileSync(file, '{');
  await held(false, 'only the note here tells of it');
  fs.rmSync(file);
  await held(true, 'the same, without a file');
  fs.renameSync(notes, `${notes}-away`);
  for (const there of [{}, { txid: ours, platformFeeTxid }]) {
    Object.assign(payment, there);
    assert.equal((await pay(world, id)).result.code, 'PAY_ORDERED_ELSEWHERE', 'nothing here tells of this order, paid or not');
  }
  fs.writeFileSync(file, '{');
  for (const there of [{ txid: ours }, { platformFeeTxid }]) {
    Object.assign(payment, { txid: null, platformFeeTxid: null }, there);
    await held(false, `Junction41 has ${Object.keys(there)}`, false);
  }
  Object.assign(payment, { txid: ours, platformFeeTxid });

  fs.renameSync(`${notes}-away`, notes);
  fs.writeFileSync(file, right);
  network.confirmations = 1;
  for (const tx of network.txs.keys()) network.txs.set(tx, 1);
  const { result } = await pay(world, id);
  assert.deepEqual([result.code, result.txid], ['PAID', txid], result.message);
  paidOnce(world);
});

test('the file of an order that was paid for here is gone: the note is enough to look the payment up and to report it, and nothing is sent', async (t) => {
  const { world, id, payment, network, txid } = await paying(t);
  const file = path.join(world.buyerDir, 'data-purchases', filesOf(world)[0]);
  fs.rmSync(file);
  Object.assign(payment, { txid: null, platformFeeTxid: null });
  const reported = world.j41.reports.length;
  const look = async (txidFound = txid, over = {}) => {
    const { result, asked } = await pay(world, id, { payAgain: true, askPlatform: async () => null, ...over });
    assert.deepEqual([result.ok, result.txid, asked, network.broadcasts.length], [false, txidFound, [], 1], result.message);
    assert.ok(result.message.startsWith(`${file} is gone, so this computer doesn't know any more what you ordered. `), result.message);
    assert.equal(result.message.split(file).length, 2, 'it is said once');
    assert.match(result.message, /Put the file back from a backup/);
    assert.doesNotMatch(result.message, /--pay-again|Send a new one/);
    return result;
  };
  const found = await look();
  assert.deepEqual([found.code, payment.txid, world.j41.reports.length], ['PURCHASE_FILE_DAMAGED', txid, reported + 1]);
  assert.ok(found.message.includes(`Your payment for it went out (transaction ${txid}), and Junction41 has it on record. Don't pay again, and don't order the same again.`), found.message);

  // The network has lost it. Without the file nobody can check what it is for, so not even the same one is sent again.
  Object.assign(payment, { txid: null, platformFeeTxid: null });
  network.txs.clear();
  const { expiryHeight } = noteOf(world, id);
  const codes = [];
  for (const height of [expiryHeight, expiryHeight + 10, expiryHeight + 11, expiryHeight + 12]) {
    world.identities.height = height;
    codes.push((await look()).code);
  }
  assert.deepEqual(codes, ['PAY_UNKNOWN', 'PAY_UNKNOWN', 'PAY_UNKNOWN', 'PAY_EXPIRED']);

  // The owner finds another one in the wallet.
  const theirs = 'ee'.repeat(32);
  network.txs.set(theirs, 1);
  assert.deepEqual([(await look(theirs, { txid: theirs })).code, payment.txid], ['PURCHASE_FILE_DAMAGED', theirs]);
});

test('the file is gone, and what is left of the payment is one that was given up: nothing is said of it but that it may be on its way', async (t) => {
  const { world, id, payment, network } = await paying(t);
  const notes = path.join(world.home, '.j41/dispatcher/payments');
  fs.rmSync(path.join(world.buyerDir, 'data-purchases', filesOf(world)[0]));
  fs.renameSync(path.join(notes, `${id}.json`), path.join(notes, `${id}.before-1.json`));
  Object.assign(payment, { txid: null, platformFeeTxid: null });
  const { result } = await pay(world, id, { payAgain: true });
  assert.deepEqual([result.code, result.txid, network.broadcasts.length], ['PURCHASE_FILE_DAMAGED', undefined, 1]);
  assert.match(result.message, /A payment for this order may be on its way, so don't pay in another way/);
});

test('while the question is on the screen, another program pays and its payment dies: it isn\'t paid again unasked', async (t) => {
  const { world, id, payment } = await ordered(t);
  const { network } = world.j41;
  const { result, asked } = await pay(world, id, {
    confirm: async () => {
      network.confirmations = 0;
      await pay(world, id, { onNap: () => { throw new Error('stopped'); } });
      const first = paidOnce(world);
      network.txs.clear();
      Object.assign(payment, { txid: null, platformFeeTxid: null });
      network.refuses = (tx) => tx === first;
      const { expiryHeight } = noteOf(world, id);
      for (const past of [10, 11, 12]) {
        world.identities.height = expiryHeight + past;
        await pay(world, id);
      }
      return true;
    },
  });
  assert.deepEqual([result.ok, result.code, asked, paymentsOf(world).length], [false, 'PAY_EXPIRED', [], 1], result.message);
});

test('a payment that can never go through any more: a new one only with --pay-again', async (t) => {
  const { world, id, payment, network, txid } = await paying(t);
  network.txs.clear();
  Object.assign(payment, { txid: null, platformFeeTxid: null });
  network.refuses = (asked) => asked === txid;
  const { expiryHeight } = noteOf(world, id);
  const soon = await pay(world, id, { payAgain: true });
  assert.deepEqual([soon.result.code, soon.asked, paymentsOf(world).length], ['PAY_UNKNOWN', [], 1], 'nobody is asked to pay again while the first may still arrive');
  const codes = [];
  for (const past of [9, 10, 11, 12]) {
    world.identities.height = expiryHeight + past;
    codes.push((await pay(world, id)).result.code);
  }
  assert.deepEqual(codes, ['PAY_UNKNOWN', 'PAY_UNKNOWN', 'PAY_UNKNOWN', 'PAY_EXPIRED']);
  assert.equal(paymentsOf(world).length, 1);
  network.confirmations = 1;
  // The new one has to spend a coin of the first. While there is none, nothing is sent, and the person hears it at once.
  const coins = network.coins.splice(0, 1, '88'.repeat(32));
  const spent = await pay(world, id, { payAgain: true });
  assert.deepEqual([spent.result.ok, spent.result.code, spent.naps, paymentsOf(world).length], [false, 'PAY_COINS_SPENT', [], 1], spent.result.message);
  assert.match(spent.result.message, /Nothing was sent now\. Most likely the first payment went through\..*--risk-paying-twice/s);
  network.coins.push(...coins);
  const gates = [];
  const { result, asked } = await pay(world, id, { payAgain: true, gate: (g) => { if (!g.isOnlyAsked) gates.push(g.jobPrice); return { allowed: true }; } });
  assert.deepEqual([result.code, asked.length, paymentsOf(world).length, gates], ['PAID', 1, 2, [0.026]], result.message);
  assert.notEqual(result.txid, txid);
  const [first, second] = [0, -1].map((n) => coinsOf(network.broadcasts.at(n)));
  assert.ok(second.some((coin) => first.includes(coin)), 'of the two only one can be mined');
});

test('at the owner\'s word a new payment for data is sent with other coins', async (t) => {
  const { world, id, payment, network, txid } = await paying(t);
  network.txs.clear();
  Object.assign(payment, { txid: null, platformFeeTxid: null });
  network.refuses = (asked) => asked === txid;
  const { expiryHeight } = noteOf(world, id);
  for (const past of [10, 11, 12]) {
    world.identities.height = expiryHeight + past;
    await pay(world, id);
  }
  network.confirmations = 1;
  network.coins = ['88'.repeat(32)];
  const { result } = await pay(world, id, { payAgain: true, mayPayTwice: true });
  assert.deepEqual([result.code, coinsOf(network.broadcasts.at(-1))], ['PAID', [`${'88'.repeat(32)}:0`]], result.message);
});

test('a payment that never arrives for an order that ends meanwhile: then that is over, and the same `hire` orders anew', async (t) => {
  const { world, id, sale, view, payment, network } = await paying(t);
  network.txs.clear();
  Object.assign(payment, { txid: null, platformFeeTxid: null });
  sale.stage = 'closed';
  view.status = 'cancelled';
  const { expiryHeight } = noteOf(world, id);
  const ends = [];
  for (const past of [1, 10, 11, 12]) {
    world.identities.height = expiryHeight + past;
    ends.push((await pay(world, id)).result);
  }
  assert.deepEqual(ends.map((e) => e.code), ['PAY_UNKNOWN', 'PAY_UNKNOWN', 'PAY_UNKNOWN', 'PAY_TOO_LATE']);
  for (const { message } of ends) assert.doesNotMatch(message, /You owe nothing|pay-again/, message);
  assert.deepEqual([stateOf(world).over, network.broadcasts.length], [{ stage: 'closed' }, 1]);
  world.j41.ordered = (job) => { job.view.sale.stage = 'declined'; };
  assert.deepEqual([(await buy(world, RED)).result.code, jobsOf(world).length], ['SELLER_DECLINED', 2]);
});

test('the payment of data that was handed over dies: it says so, and a new one ends only when it is confirmed', async (t) => {
  const { world, id, view, payment } = await ordered(t);
  const { network } = world.j41;
  assert.equal((await pay(world, id)).result.code, 'PAID');
  const txid = paidOnce(world);
  network.txs.clear();
  network.refuses = (asked) => asked === txid;
  Object.assign(payment, { txid: null, platformFeeTxid: null });
  view.status = 'failed'; // as Junction41 has it: the stage stays `released`
  const { expiryHeight } = noteOf(world, id);
  const codes = [];
  for (const past of [10, 11, 12]) {
    world.identities.height = expiryHeight + past;
    codes.push((await pay(world, id, { start: PAY_BY + 48 * HOUR })).result.code);
  }
  assert.deepEqual([codes, paymentsOf(world).length], [['PAY_UNKNOWN', 'PAY_UNKNOWN', 'PAY_EXPIRED'], 1]);
  network.confirmations = 0;
  const { result, text, asked, naps } = await pay(world, id, { payAgain: true, start: PAY_BY + 48 * HOUR, onNap: (n) => { if (n === 4) for (const tx of network.txs.keys()) network.txs.set(tx, 1); } });
  assert.deepEqual([result.code, asked.length, naps.length, paymentsOf(world).length], ['PAID', 1, 4, 2], result.message);
  assert.match(text, /Your payment before didn't arrive, and it can't any more\. You have the data already/);
  assert.doesNotMatch(text, /The hour to pay/);
});

test('the note of a payment that began is gone: nobody pays again by themselves, and the owner can end it', async (t) => {
  const { world, id, payment, txid } = await paying(t);
  Object.assign(payment, { txid: null, platformFeeTxid: null });
  fs.rmSync(path.join(world.home, '.j41/dispatcher/payments'), { recursive: true });
  for (const step of ['paying', 'paid']) {
    fs.writeFileSync(path.join(world.buyerDir, 'data-purchases', filesOf(world)[0]), JSON.stringify({ ...stateOf(world), step }));
    const { result } = await pay(world, id);
    assert.deepEqual([result.ok, result.code, world.j41.network.broadcasts.length], [false, 'PAY_UNKNOWN', 1], step);
    assert.match(result.message, /Look at your wallet's transactions.*--txid <id>.*--pay-again/);
  }
  world.j41.network.txs.set(txid, 1);
  const found = (await pay(world, id, { txid })).result;
  assert.deepEqual([found.code, found.txid, world.j41.reports.length], ['PAID', txid, 2]);
  paidOnce(world);

  const never = await paying(t);
  Object.assign(never.payment, { txid: null, platformFeeTxid: null });
  fs.rmSync(path.join(never.world.home, '.j41/dispatcher/payments'), { recursive: true });
  never.network.confirmations = 1;
  const again = await pay(never.world, never.id, { payAgain: true });
  assert.deepEqual([again.result.code, again.asked.length], ['PAID', 1]);
});

test('a payment may have gone out and its note is gone: no refusal says that nothing was paid', async (t) => {
  const refusals = {
    PAY_INVOICE_DIFFERS: ({ world }) => { world.j41.invoiced = (i) => { i.agentPayment.amount = 5; }; },
    PAY_MANIFEST_WRONG: ({ job }) => { job.signature = 'AAAA'; },
    PAY_SELLER_CHANGED: ({ world }) => { world.identities.add({ ...world.agent, address: newIdentity('next').address }, {}, 950); },
    PAY_ADDRESS_MISMATCH: ({ world }) => { world.j41.invoiced = (i) => { i.agentPayment.address = newIdentity('x').address; }; },
    PAY_NOT_CHECKED: ({ world }) => { world.chain.down = true; },
    SPEND_DENIED: () => {},
    PAY_CURRENCY: ({ world }) => { const p = path.join(world.buyerDir, 'data-purchases', filesOf(world)[0]); const s = stateOf(world); fs.writeFileSync(p, JSON.stringify({ ...s, price: { ...s.price, currency: 'tBTC' } })); },
  };
  for (const [code, change] of Object.entries(refusals)) {
    const order = await ordered(t);
    const { world, id } = order;
    fs.writeFileSync(path.join(world.buyerDir, 'data-purchases', filesOf(world)[0]), JSON.stringify({ ...stateOf(world), step: 'paying' }));
    change(order);
    const start = code === 'PAY_NOT_CHECKED' ? PAY_BY + 22.5 * HOUR : undefined; // it waits as long as there is time
    const { result } = await pay(world, id, { payAgain: true, start, gate: () => ({ allowed: code !== 'SPEND_DENIED', reason: 'Over the limit for today.' }) });
    assert.deepEqual([result.ok, result.code], [false, code], result.message);
    assert.doesNotMatch(result.message, /[Nn]othing was (paid|sent)|another seller|order it again/, code);
    assert.match(result.message, new RegExp(`\\. A payment for this order may be on its way, so don't pay in another way\\. Go on with: j41-dispatcher pay buyer-1 ${id}$`), code);
    nothingSent(world);
  }
  // These two are for somebody who has begun to pay, and say themselves what to do.
  const { world, id, payment } = await ordered(t);
  fs.writeFileSync(path.join(world.buyerDir, 'data-purchases', filesOf(world)[0]), JSON.stringify({ ...stateOf(world), step: 'paying' }));
  const unknown = (await pay(world, id)).result;
  assert.deepEqual([unknown.code, unknown.message.includes('may be on its way')], ['PAY_UNKNOWN', false], unknown.message);
  payment.platformFeeTxid = 'ab'.repeat(32);
  const half = (await pay(world, id, { payAgain: true })).result;
  assert.equal(half.code, 'PAY_PART_MISSING');
  assert.match(half.message, /Pay the missing part on the website: [^.]*\.$/);
});

test('stopped between the note of a payment and the step of the purchase: the next run sets the step, so that `hire` doesn\'t say that nothing is owed', async (t) => {
  const { world, id, payment, network, sale, view } = await paying(t);
  network.txs.clear();
  Object.assign(payment, { txid: null, platformFeeTxid: null });
  const file = path.join(world.buyerDir, 'data-purchases', filesOf(world)[0]);
  fs.writeFileSync(file, JSON.stringify({ ...stateOf(world), step: 'sealed' }));
  world.j41.before = async (what) => (what === 'broadcast' ? 'drop' : undefined);
  assert.equal((await pay(world, id)).result.code, 'PAY_UNKNOWN');
  assert.equal(stateOf(world).step, 'paying');
  world.j41.before = async () => {};
  sale.stage = 'closed';
  view.status = 'cancelled';
  const { result } = await buy(world, RED);
  assert.equal(result.code, 'PAYMENT_BEGUN', result.message);
  assert.doesNotMatch(result.message, /owe nothing/);
});

test('while the checks run, other payments may leave the wallet: it is locked only for the last look and the payment', async (t) => {
  const { world, id } = await ordered(t);
  const isLocked = () => fs.existsSync(path.join(world.buyerDir, 'wallet-pending.json.lock'));
  const during = { chain: [], job: [], sealed: [], invoice: [] };
  world.chain.lie = (identity) => { during.chain.push(isLocked()); return identity; };
  world.j41.before = async (what) => { during[what]?.push(isLocked()); };
  assert.equal((await pay(world, id)).result.code, 'PAID');
  for (const what of ['chain', 'sealed', 'invoice']) assert.deepEqual([what, new Set(during[what])], [what, new Set([false])]);
  assert.equal(during.job.filter(Boolean).length, 1, 'whether somebody has paid meanwhile is looked at under the lock');
  paidOnce(world);
});

test('what Junction41 says can\'t move the cursor or colour the screen', async (t) => {
  const { world, id, payment } = await ordered(t);
  payment.paidTwice = undefined;
  payment.overpaid = undefined;
  Object.assign(payment, { txid: `ab\u001b[2J\u001b]0;x\u0007${'cd'.repeat(20)}`, platformFeeTxid: 'x' });
  const { result, text } = await pay(world, id, { onNap: (n) => { if (n === 2) { world.j41.network.txs.set('ab'.repeat(32), 1); Object.assign(payment, { txid: 'ab'.repeat(32) }); } } });
  assert.match(text, /Your payment is on its way/);
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(text, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  assert.equal(result.code, 'PAID', 'and it doesn\'t need lists of money that comes back');
});

test('cut off, then paid with a phone: ours may still arrive, and once it did Junction41 hears of it', async (t) => {
  const { world, id, payment, network, txid } = await paying(t);
  const theirs = 'ab'.repeat(32);
  network.txs.clear();
  network.txs.set(theirs, 1);
  Object.assign(payment, { txid: theirs, platformFeeTxid: theirs });
  const first = (await pay(world, id)).result;
  assert.deepEqual([first.code, first.txid, first.openTxid, first.otherTxid], ['PAID', theirs, txid, undefined]);
  network.txs.set(txid, 1);
  const { result } = await pay(world, id);
  assert.deepEqual([result.code, result.txid, result.openTxid, result.otherTxid, world.j41.reports.includes(txid)], ['PAID', theirs, undefined, txid, true]);
  assert.match(result.message, new RegExp(`You paid twice \\(transaction ${txid}\\)`));

  // It dies while this run waits for the other one's confirmation: nothing of ours is open any more.
  const dies = await paying(t);
  dies.network.txs.clear();
  dies.network.txs.set(theirs, 0);
  Object.assign(dies.payment, { txid: theirs, platformFeeTxid: theirs });
  const note = path.join(dies.world.home, '.j41/dispatcher/payments', `${dies.id}.json`);
  const kept = JSON.parse(fs.readFileSync(note, 'utf8'));
  dies.world.identities.height = kept.expiryHeight + 11;
  fs.writeFileSync(note, JSON.stringify({ ...kept, gone: { times: 1, height: kept.expiryHeight + 10 } }));
  const done = (await pay(dies.world, dies.id, { onNap: () => { dies.world.identities.height = kept.expiryHeight + 12; dies.network.txs.set(theirs, 1); } })).result;
  assert.deepEqual([done.code, done.txid, done.openTxid], ['PAID', theirs, undefined]);
});

test('a disk that fails once it is paid keeps nobody from their data', { skip: process.getuid() === 0 }, async (t) => {
  const { world, id, network, txid } = await paying(t);
  const folder = path.join(world.home, '.j41/dispatcher/payments');
  const { result } = await pay(world, id, { onNap: () => { fs.chmodSync(folder, 0o500); network.txs.set(txid, 1); } });
  fs.chmodSync(folder, 0o700);
  assert.deepEqual([result.code, result.txid], ['PAID', txid], result.message);
});

test('once the data is the buyer\'s, the signed transaction isn\'t on the disk any more', async (t) => {
  const { world, id } = await ordered(t);
  const { result } = await pay(world, id);
  assert.deepEqual([result.code, noteOf(world, id).txid, noteOf(world, id).rawhex], ['PAID', paidOnce(world), undefined]);
});

test('two programs at once: one payment, and both end with the data', async (t) => {
  const { world, id } = await ordered(t);
  const runs = await Promise.all([pay(world, id), pay(world, id)]);
  assert.deepEqual(runs.map(({ result }) => result.code), ['PAID', 'PAID'], JSON.stringify(runs.map((r) => r.result.message)));
  paidOnce(world);
});

test('what another program wrote into the purchase meanwhile stays', async (t) => {
  const { world, id } = await ordered(t);
  world.j41.network.confirmations = 0;
  const write = (more) => fs.writeFileSync(path.join(world.buyerDir, 'data-purchases', filesOf(world)[0]), JSON.stringify({ ...stateOf(world), ...more }));
  const { result } = await pay(world, id, {
    confirm: async () => { write({ first: 1 }); return true; },
    onNap: (n) => { if (n === 1) write({ second: 2 }); if (n === 3) { write({ third: 3 }); for (const txid of world.j41.network.txs.keys()) world.j41.network.txs.set(txid, 1); } },
  });
  const { step, first, second, third } = stateOf(world);
  assert.deepEqual([result.code, step, first, second, third], ['PAID', 'released', 1, 2, 3]);
});

test('the wallet is busy with another payment: it waits for that one', async (t) => {
  const { world, id } = await ordered(t);
  const stamp = path.join(world.buyerDir, 'wallet-pending.json');
  const other = 'ab'.repeat(32);
  fs.writeFileSync(stamp, JSON.stringify({ txid: other, at: Date.now(), jobId: 'another' }));
  const { result, text, asked } = await pay(world, id, { onNap: (n) => { if (n === 3) world.j41.network.txs.set(other, 1); } });
  assert.deepEqual([result.code, asked.length], ['PAID', 1]);
  assert.match(text, /The payment before this one \(transaction (ab){32}\) has not arrived yet, and what it left in the wallet can't be spent before that\. It is tried again\.\n/);
  assert.doesNotMatch(text, /Try again|Nothing was paid/, 'it goes on by itself');
  paidOnce(world);
  // If it never arrives, the hour to pay is over.
  const next = await ordered(t);
  fs.writeFileSync(path.join(next.world.buyerDir, 'wallet-pending.json'), JSON.stringify({ txid: other, at: Date.now(), jobId: 'another' }));
  const ended = (await pay(next.world, next.id)).result;
  assert.deepEqual([ended.ok, ended.code, ended.step], [false, 'PAY_PENDING', 'sealed']);
  assert.match(ended.message, new RegExp(`Nothing was paid now\\. Go on with: j41-dispatcher pay buyer-1 ${next.id}$`));
  nothingSent(next.world);
});

test('a disk that takes no note or no step: nothing is sent', async (t) => {
  for (const folder of ['.j41/dispatcher/payments', '.j41/dispatcher/agents/buyer-1/data-purchases']) {
    const { world, id } = await ordered(t);
    fs.mkdirSync(path.join(world.home, '.j41/dispatcher/payments'), { recursive: true });
    const dir = path.join(world.home, folder);
    const rename = fs.renameSync;
    const full = t.mock.method(fs, 'renameSync', (from, to) => {
      const isIt = to.startsWith(dir) && to.endsWith('.json') && /"(rawhex|step":"paying)"/.test(fs.readFileSync(from, 'utf8'));
      if (isIt) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      return rename(from, to);
    });
    const { result } = await pay(world, id);
    full.mock.restore();
    assert.deepEqual([result.ok, result.code, result.step], [false, 'ENOSPC', 'sealed'], folder);
    assert.match(result.message, /^Nothing was sent now\. ENOSPC/);
    nothingSent(world);
    assert.equal((await pay(world, id)).result.code, 'PAID');
    paidOnce(world);
  }
});

test('Junction41 is away for a while, before and after the payment: it goes on, with one payment', async (t) => {
  const { world, id } = await ordered(t);
  const { j41 } = world;
  j41.network.confirmations = 0;
  let isAway = false;
  j41.before = async (what) => (isAway && !LOGIN.includes(what) && what !== 'look' ? { status: 503, code: 'INTERNAL_ERROR' } : undefined);
  isAway = true;
  const { result, text, asked } = await pay(world, id, { onNap: (n) => {
    isAway = n < 3 || (n > 6 && n < 12);
    if (n === 12) for (const txid of j41.network.txs.keys()) j41.network.txs.set(txid, 1);
  } });
  assert.deepEqual([result.code, asked.length], ['PAID', 1], result.message);
  assert.match(text, /Junction41 doesn't answer \(.*\)\. It is tried again\./);
  paidOnce(world);

  // A session that is over and a refusal for too many questions pass as well; a clear no doesn't.
  for (const [status, code, ends] of [[401, 'UNAUTHORIZED', 'PAID'], [429, 'RATE_LIMITED', 'PAID'], [409, 'SELLER_REVOKED', 'SELLER_REVOKED']]) {
    const next = await ordered(t);
    let n = 0;
    next.world.j41.before = async (what) => (what === 'invoice' && (n += 1) < 3 ? { status, code } : undefined);
    const ended = (await pay(next.world, next.id)).result;
    assert.equal(ended.code, ends, ended.message);
    if (ends !== 'PAID') nothingSent(next.world);
  }
});

test('after the payment it waits out an outage that lasts longer than the hour to pay', async (t) => {
  const { world, id } = await ordered(t);
  const { j41 } = world;
  j41.network.confirmations = 0;
  let isAway = false;
  j41.before = async (what) => (isAway && !LOGIN.includes(what) ? { status: 503, code: 'INTERNAL_ERROR' } : undefined);
  const { result } = await pay(world, id, { start: PAY_BY - 5 * 60_000, onNap: (n) => {
    isAway = n > 3 && n < 60;
    if (n === 60) for (const txid of j41.network.txs.keys()) j41.network.txs.set(txid, 1);
  } });
  assert.equal(result.code, 'PAID', result.message);
  j41.before = async (what) => (LOGIN.includes(what) ? undefined : { status: 503, code: 'INTERNAL_ERROR' });
  const file = path.join(world.buyerDir, 'data-purchases', filesOf(world)[0]);
  fs.writeFileSync(file, JSON.stringify({ ...stateOf(world), step: 'paid' }));
  const ended = (await pay(world, id, { start: PAY_BY + 24 * HOUR })).result;
  assert.deepEqual([ended.ok, ended.step], [false, 'paid']);
  assert.match(ended.message, /A payment for this order may be on its way, so don't pay in another way\. Go on with: j41-dispatcher pay/);
});

test('the same `hire` after a payment began: it names the payment, and orders nothing new', async (t) => {
  const { world, id, sale, view } = await paying(t);
  const orderAgain = async () => (await buy(world, RED)).result;
  for (const stage of ['sealed', 'expired', 'closed']) {
    Object.assign(sale, { stage });
    if (stage !== 'sealed') view.status = 'cancelled';
    const result = await orderAgain();
    assert.deepEqual([result.ok, result.code, result.step, result.next, jobsOf(world).length], [true, 'PAYMENT_BEGUN', 'paid', `j41-dispatcher pay buyer-1 ${id}`, 1], stage);
    assert.match(result.message, /Don't pay for it in another way, and don't order it again/);
    assert.equal(stateOf(world).over, undefined, stage);
  }
  // `pay` says what became of it. Only then the same command orders anew.
  assert.equal((await pay(world, id)).result.code, 'PAY_TOO_LATE');
  world.j41.ordered = (job) => { job.view.sale.stage = 'declined'; };
  assert.deepEqual([(await orderAgain()).code, jobsOf(world).length], ['SELLER_DECLINED', 2]);
});

test('every other way to pay is told that it isn\'t for data', async (t) => {
  const { view } = await ordered(t);
  await assert.rejects(paidByNow({ getJob: async () => view }, view.id), /^Error: PAY_SEPARATELY: .*j41-dispatcher pay/);
  assert.equal(await paidByNow({ getJob: async () => ({ ...view, sale: null, status: 'accepted' }) }, view.id), null);
});
