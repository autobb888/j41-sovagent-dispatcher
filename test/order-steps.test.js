'use strict';
/**
 * The steps that move money inside a hire that Junction41 can read, with the SDK's own agents on both sides and a Junction41 that reads every text
 * and checks every signature (helpers/order-j41.js). Where both programs read `steps-1`, each of them is signed and names what it is for; in
 * every other hire they go as they always did.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-order-steps-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
os.loadavg = () => [0, 0, 0]; // what this machine does beside this isn't the point here
os.freemem = () => 64 * 1024 ** 3;
process.env.NODE_ENV = 'test';
process.env.J41_ALLOW_INSECURE = '1';
const { handleExtensionRequest, signAndAccept } = require('../src/cli.js');
const { acceptBuyerRework, declineBuyerRework, disputeBuyerJob } = require('../src/buyer-dispute');
const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
const texts = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { handsOn } = require('../src/door/hands');
const { orderedAsBefore, serveOrders } = require('./helpers/order-j41');
process.env.J41_PLATFORM_SIGNER = ''; // cli.js read one from its settings

const NEW = ['hire-1', 'steps-1'];

async function quietly(fn) {
  const was = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = () => {};
  const said = [];
  console.error = (line) => said.push(line);
  try { await fn(); return said.join('\n'); } finally { Object.assign(console, was); }
}

/** A hire that is paid and worked on. `buyerReads`, `sellerReads`: what each program said when it was made. */
async function hired(t, { buyerReads = NEW, sellerReads = NEW } = {}) {
  const w = await serveOrders(t, { reads: sellerReads });
  const [buyer, seller] = [await w.agentOf('buyer', { reads: buyerReads }), await w.agentOf('seller', { reads: sellerReads })];
  const job = await orderedAsBefore(buyer, { sellerVerusId: w.SELLER, serviceId: 'svc-1', description: 'Translate a page', amount: 2, currency: 'VRSCTEST' });
  const keyOf = (who) => ({ signMessage: async (text) => signMessage(w.keys[who].wif, text, 'verustest') });
  await signAndAccept(seller.client, { key: keyOf(w.SELLER), address: w.keys[w.SELLER].address }, await seller.client.getJob(job.id));
  w.j.pay(job.id);
  w.j.took.length = 0;
  const agentInfo = { id: 'shop' };
  const state = { agents: [agentInfo], active: new Map([[job.id, { agentId: 'shop', agentInfo, job }]]), queue: [], _testAgentSession: seller };
  return {
    w, j: w.j, buyer, seller, id: job.id, state, agentInfo, row: () => w.j.jobs.get(job.id), keys: { identity: w.BUYER, iAddress: w.BUYER }, key: keyOf(w.BUYER),
    disputes: async () => { w.j.jobs.get(job.id).status = 'delivered'; assert.equal((await disputeBuyerJob({ client: buyer.client, keys: { identity: w.BUYER, iAddress: w.BUYER }, key: keyOf(w.BUYER), jobId: job.id, reason: 'Page 3 is missing' })).ok, true); },
    asks: (amount, more = {}) => buyer.requestMore(job.id, { what: 'time', amount, reason: 'One more page', ...more }),
    answers: (ext, amount) => quietly(() => handleExtensionRequest(state, job.id, ext, agentInfo, amount)),
    steps: () => w.j.took.map(([step]) => step),
  };
}
const refHere = (h) => h.row().jobHash;

test('more time: the seller\'s yes is signed, and names the request and its amount', async (t) => {
  const h = await hired(t);
  assert.equal(h.row().signedSteps, true);
  const { id } = await h.asks(0.5);
  const [ext] = h.row().extensions;
  const ask = texts.readMoreV1(ext.signed.text);
  assert.deepEqual([ask.ref, ask.what, ask.amount, ask.fee, ask.minutes], [refHere(h), 'time', '0.5', texts.hireFee('0.5'), 30]);
  await h.answers(id, '0.5');
  const said = texts.readMoreYesV1(ext.signedYes.text);
  assert.deepEqual([ext.status, said.ref, said.line, said.amount], ['approved', refHere(h), texts.stepHash(ext.signed.text), '0.5']);
});

test('more time: nothing is signed for more than was decided on, for another hire, or for what the buyer didn\'t sign', async (t) => {
  const h = await hired(t);
  const other = await h.asks(0.5);
  const [ext] = h.row().extensions;
  const signed = { ...ext.signed };
  const breaks = {
    'which is more than 0.5': () => { ext.amount = '5'; },
    'for another request': () => { ext.amount = '0.4'; },
    'the words are other ones': () => { ext.reason = 'A whole book'; },
    'it is for another hire': () => { const line = texts.readMoreV1(signed.text); ext.signed.text = texts.buildMoreV1({ ...line, ref: 'ab'.repeat(32) }); },
    'the signature isn\'t theirs': () => { ext.signed.signature = signMessage(h.w.keys[h.w.SELLER].wif, signed.text, 'verustest'); },
  };
  for (const [what, change] of Object.entries(breaks)) {
    const before = { ...ext, signed: { ...ext.signed } };
    await change();
    assert.match(await h.answers(other.id, '0.5'), new RegExp(what));
    assert.equal(ext.status, 'pending', what);
    assert.equal(h.steps().filter((s) => s.endsWith('/approve')).length, 0, what);
    Object.assign(ext, before, { signed: before.signed });
  }
  await h.answers(other.id, '0.5');
  assert.equal(ext.status, 'approved', 'as it was signed it is taken');
});

test('a hire of a program of before: more time goes without a text, both ways', async (t) => {
  for (const o of [{ sellerReads: [] }, { buyerReads: [] }, { sellerReads: ['hire-1'] }, { buyerReads: ['hire-1'] }]) {
    const h = await hired(t, o);
    assert.equal(h.row().signedSteps, undefined, JSON.stringify(o));
    const { id } = await h.asks(0.5);
    await h.answers(id, '0.5');
    const [ext] = h.row().extensions;
    assert.deepEqual([ext.status, ext.signed, ext.amount], ['approved', undefined, '0.5'], JSON.stringify(o));
  }
});

/** The buyer disputes, and the seller offers to do it again for `cost`. */
async function offered(t, cost, o) {
  const h = await hired(t, o);
  await h.disputes();
  await h.seller.respondToDispute(h.id, { action: 'rework', reworkCost: cost, message: 'I add page 3.' });
  h.w.j.took.length = 0;
  h.take = (maxCost) => acceptBuyerRework({ client: h.buyer.client, keys: h.keys, key: h.key, agent: h.buyer, jobId: h.id, maxCost });
  return h;
}

test('a rework: the yes is signed for the answer that offered it and its price, and never for more than was shown', async (t) => {
  const h = await offered(t, 0.5);
  h.row().dispute.rework_cost = 0.7;
  assert.equal((await h.take(0.5)).code, 'REWORK_COSTS_MORE');
  assert.equal((await h.take(0.7)).code, 'STEP_NOT_SIGNED', 'the seller signed another price than the one shown');
  h.row().dispute.rework_cost = 0.5;
  h.row().dispute.response = 'I add nothing.';
  assert.equal((await h.take(0.5)).code, 'STEP_NOT_SIGNED');
  assert.deepEqual(h.steps(), [], 'nothing was sent');
  h.row().dispute.response = 'I add page 3.';
  assert.equal((await h.take(0.5)).ok, true);
  const { yes, answer_text: offer } = h.row().dispute;
  const said = texts.readReworkYesV1(yes.text);
  assert.deepEqual([said.ref, said.line, said.amount, h.row().status], [refHere(h), texts.stepHash(offer), '0.5', 'rework']);
});

test('at the local door: a yes is signed for no more than the purchase was settled for, whatever the request says by then', async (t) => {
  const h = await hired(t);
  const hands = async () => handsOn({ tools: { openBuyer: async () => ({ keys: { ...h.keys, key: h.key }, agent: h.buyer }), sealedBuy: async () => null }, of: { buyerAgent: 'one', jobId: h.id, isSealed: false } });
  const more = await h.seller.requestMore(h.id, { what: 'time', amount: 0.5, reason: 'There are more pages.' });
  const budget = await h.seller.requestMore(h.id, { what: 'budget', amount: 0.5, reason: 'A dictionary.' });
  h.j.took.length = 0;
  const [ext, row] = [h.row().extensions[0], h.row().budgets[0]];
  for (const { id } of [more, budget]) await assert.rejects(async () => (await hands()).agree(id, { amount: '0.25' }), { code: 'REQUEST_IS_MORE' });
  assert.deepEqual([h.steps(), ext.status, row.status], [[], 'pending', 'pending'], 'nothing was signed or sent');
  await (await hands()).agree(more.id, { amount: '0.5' });
  assert.deepEqual([ext.status, texts.readMoreYesV1(ext.signedYes.text).amount], ['approved', '0.5']);

  h.row().status = 'delivered';
  await h.disputes();
  await h.seller.respondToDispute(h.id, { action: 'rework', reworkCost: 0.5, message: 'I do it again.' });
  h.j.took.length = 0;
  await assert.rejects(async () => (await hands()).acceptRework('0.25'), { code: 'REWORK_COSTS_MORE' });
  assert.deepEqual([h.steps(), h.row().status], [[], 'disputed']);
  await (await hands()).acceptRework('0.5');
  assert.equal(texts.readReworkYesV1(h.row().dispute.yes.text).amount, '0.5');
});

test('a rework in a hire of a program of before: the yes of before', async (t) => {
  const h = await offered(t, 0.5, { sellerReads: [] });
  assert.equal((await h.take(0.5)).ok, true);
  const [[step, body]] = h.w.j.took;
  assert.deepEqual([step, Object.keys(body).sort(), h.row().status], ['dispute/rework-accept', ['signature', 'timestamp'], 'rework']);
});

test('a no to a rework: the dispute is the seller\'s again, who answers it once more', async (t) => {
  for (const o of [{}, { sellerReads: [] }]) {
    const h = await offered(t, 0.5, o);
    const no = () => declineBuyerRework({ client: h.buyer.client, keys: h.keys, jobId: h.id });
    const is = await no();
    assert.equal(is.ok, true, JSON.stringify(is));
    assert.deepEqual([h.row().status, h.row().dispute.action], ['disputed', 'pending']);
    assert.equal((await no()).ok, false, 'there is no offer any more');
    await h.seller.respondToDispute(h.id, { action: 'refund', refundPercent: 40, message: 'Then I give 40 % back.' });
    assert.deepEqual([h.row().dispute.action, h.row().dispute.refund_percent], ['refund', 40]);
  }
});

test('an answer to a dispute names its share and its amount', async (t) => {
  const h = await hired(t);
  await h.disputes();
  await h.seller.respondToDispute(h.id, { action: 'refund', refundPercent: 33, message: 'A third back.' });
  const line = texts.readDisputeAnswerV1(h.row().dispute.answer_text);
  assert.deepEqual([line.ref, line.action, line.percent, line.amount], [refHere(h), 'refund', 33, '0.66']);
});
