'use strict';
/**
 * A sealed hire where both programs read steps-1: what costs something goes with a signed text that names its amount and its words. Junction41 can say
 * other numbers than were signed, hold a text back or give one of another hire. Then nothing is signed.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { buildDisputeAnswerV1, buildMoreV1, buildReworkYesV1, readDisputeAnswerV1, readMoreV1, readMoreYesV1, readReworkYesV1, stepHash } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { answerDispute, refundOwed } = require('../src/sealed-hires/disputes');
const { createBuyerScene, BUYER, SELLER } = require('./helpers/sealed-buyer-scene');
const { signedBy } = require('./helpers/sealed-scene');

const MIN = 60_000;
/** Paid and worked on. `steps`: what of it was taken with a signed text. */
async function hired(t, o = {}) {
  const s = await createBuyerScene(t, o);
  s.j41.signedSteps = true;
  const h = await s.hires();
  return { s, ...h, asks: async () => { await s.me.catchUp(h.hire, await s.me.view(h.hire)); return s.me.asks(h.hire); } };
}
/** As `hired`, and the buyer disputes what was delivered. */
async function disputed(t, o) {
  const h = await hired(t, o);
  await h.s.worker.desk.deliver({ text: 'Here it is.' });
  await h.s.me.openDispute(h.hire, 'It is in German.');
  await h.s.program.poll();
  h.answer = async (a) => answerDispute({ seller: h.s.program.seller, job: await h.s.program.core.junction41().job(h.job.id), words: 'I looked at it again.', ...a });
  h.now = async () => { await h.s.me.catchUp(h.hire, await h.s.me.view(h.hire)); return h.s.me.dispute(h.hire); };
  h.events = (event) => h.job.entries.filter((e) => e.event === event);
  return h;
}
const commitOf = (job, kind) => job.entries.findLast((e) => e.header?.kind === kind).header.commit;

test('the buyer asks for more: one signed text that names its words; the seller\'s yes names that text', async (t) => {
  const { s, hire, job } = await hired(t);
  await s.me.paying(hire, { text: 'Also the last chapter.' }).requestExtension(job.id, 0.5);
  const [row] = job.extensions;
  const { ts, ...said } = readMoreV1(row.signed.text);
  assert.deepEqual(said, { ref: hire.ref, what: 'time', amount: '0.5', fee: '0.025', currency: 'VRSCTEST', minutes: 30, wordsHash: commitOf(job, 'extension_reason') });
  await s.program.poll();
  const yes = readMoreYesV1(row.signedYes.text);
  assert.deepEqual([row.status, yes.ref, yes.line, yes.amount], ['approved', hire.ref, stepHash(row.signed.text), '0.5']);
});

test('the seller asks for more time and for more budget: the buyer\'s yes names each, with its amount', async (t) => {
  const h = await hired(t);
  const { s, hire, job } = h;
  await s.worker.desk.askMore({ id: '1', amount: '0.5', why: 'There are more pages.' });
  await s.worker.desk.askBudget({ id: '2', amount: '0.25', why: 'And a dictionary.' });
  const [more, budget] = await h.asks();
  assert.deepEqual([more.code, budget.code, readMoreV1(job.budgets[0].signed.text).what], [null, null, 'budget']);
  await s.me.agree(hire, more.rowId);
  const paid = await s.me.agree(hire, budget.rowId);
  assert.deepEqual([paid.amount, job.extensions[1].id], ['0.25', paid.extensionId]);
  for (const row of [job.extensions[0], job.budgets[0]]) assert.equal(readMoreYesV1(row.signedYes.text).line, stepHash(row.signed.text));
});

test('a request is said yes to only as it was signed: its amount, hire, words, kind and signature', async (t) => {
  const h = await hired(t);
  const { s, hire, job } = h;
  await s.worker.desk.askMore({ id: '1', amount: '0.5', why: 'There are more pages.' });
  const [{ rowId }] = await h.asks();
  const [row] = job.extensions;
  const was = structuredClone(row);
  const signs = (by, change) => { const text = buildMoreV1({ ...readMoreV1(was.signed.text), ...change }); return { text, signature: signedBy(by, text) }; };
  const breaks = [
    ['HIRE_AMOUNT_DIFFERS', 'Junction41 shows more', { amount: '5' }],
    ['HIRE_AMOUNT_DIFFERS', 'the text has another amount than the words', { signed: signs(SELLER, { amount: '5', fee: '0.25' }) }],
    ['HIRE_AMOUNT_DIFFERS', 'the same, with the fee of the amount in the words', { signed: signs(SELLER, { amount: '0.4' }) }],
    ['HIRE_AMOUNT_DIFFERS', 'another hire', { signed: signs(SELLER, { ref: 'ab'.repeat(32) }) }],
    ['HIRE_AMOUNT_DIFFERS', 'a budget', { signed: signs(SELLER, { what: 'budget' }) }],
    ['HIRE_AMOUNT_DIFFERS', 'another fee', { signed: signs(SELLER, { fee: '0.5' }) }],
    ['HIRE_AMOUNT_DIFFERS', 'another coin', { signed: signs(SELLER, { currency: 'VRSC' }) }],
    ['HIRE_ASK_NONE', 'words that never came', { signed: signs(SELLER, { wordsHash: 'cd'.repeat(32) }) }],
    ['HIRE_ASK_NONE', 'a text that can\'t be read', { signed: { text: 'J41-MORE|v:1|', signature: 'x' } }],
    ['HIRE_ASK_UNPROVEN', 'signed by somebody else', { signed: signs(BUYER, {}) }],
  ];
  for (const [code, why, change] of breaks) {
    Object.assign(row, structuredClone(was), change);
    await assert.rejects(s.me.agree(hire, rowId), { code }, why);
    assert.equal(row.status, 'pending', why);
  }
  Object.assign(row, structuredClone(was));
  assert.equal((await s.me.agree(hire, rowId)).amount, '0.5');
});

test('two requests for the same amount: each is known by the words that it names, and the one before is over', async (t) => {
  const h = await hired(t);
  const { s, hire, job } = h;
  await s.worker.desk.askMore({ id: '1', amount: '0.5', why: 'There are more pages.' });
  await h.asks();
  s.pass(MIN);
  await s.worker.desk.askMore({ id: '2', amount: '0.5', why: 'And more still.' });
  assert.deepEqual(job.extensions.map((r) => r.status), ['expired', 'pending']);
  const open = await h.asks();
  assert.deepEqual(open.map((a) => [a.rowId, a.code]), [[job.extensions[1].id, null]]);
  await s.me.agree(hire, open[0].rowId);
  assert.equal(readMoreV1(job.extensions[1].signed.text).wordsHash, commitOf(job, 'extension_reason'));
  assert.equal(readMoreYesV1(job.extensions[1].signedYes.text).line, stepHash(job.extensions[1].signed.text));
});

test('the seller\'s program says no yes by itself to a request that its buyer didn\'t sign so, and tells a person', async (t) => {
  const { s, hire, job } = await hired(t);
  s.program.seller.look = ((look) => (j, o) => look(j, { ...o, isAsked: true }))(s.program.seller.look);
  s.j41.lie.answer = ({ path: p, stage }) => { if (stage === 'after' && p.endsWith('/extensions') && job.extensions[0]) job.extensions[0].signed.signature = signedBy(SELLER, job.extensions[0].signed.text); return null; };
  await s.me.paying(hire, { text: 'Also the last chapter.' }).requestExtension(job.id, 0.5);
  s.j41.lie.answer = null;
  await s.program.poll();
  assert.equal(job.extensions[0].status, 'pending');
  assert.deepEqual(s.program.seller.list()[0].asks.map((a) => a.code), ['HIRE_ASK_UNPROVEN']);
});

test('an answer to a dispute: the share, what it comes to, and its words are signed; the refund is that amount', async (t) => {
  const h = await disputed(t);
  assert.equal((await h.answer({ action: 'refund', refundPercent: 33 })).isDone, true);
  const [{ text }] = h.events('dispute_answered');
  const { ts, ...said } = readDisputeAnswerV1(text);
  assert.deepEqual(said, { ref: h.hire.ref, action: 'refund', percent: 33, amount: '0.33', currency: 'VRSCTEST', wordsHash: commitOf(h.job, 'dispute_response') });
  const { action, refundPercent, code } = await h.now();
  assert.deepEqual([action, refundPercent, code], ['refund', 33, null]);
  const job = await h.s.program.client.getJob(h.job.id);
  assert.equal(refundOwed({ seller: h.s.program.seller, job, dispute: h.job.dispute }).amount, '0.33');
  h.job.dispute.refund_percent = 20;
  assert.equal((await h.now()).code, 'HIRE_ANSWER_DIFFERS');
});

test('a refund of a hire that was extended counts what was agreed to here; what Junction41 adds to it isn\'t promised', async (t) => {
  const h = await hired(t);
  const { s, hire, job } = h;
  await s.me.paying(hire, { text: 'Also the last chapter.' }).requestExtension(job.id, 0.5);
  await s.program.poll();
  s.j41.pay(job.id, job.extensions[0]);
  await s.program.poll();
  s.pass(31 * MIN);
  await s.program.poll();
  await s.worker.desk.deliver({ text: 'Here it is.' });
  await s.me.openDispute(hire, 'It is in German.');
  await s.program.poll();
  const answer = async () => answerDispute({ seller: s.program.seller, job: await s.program.core.junction41().job(job.id), words: 'Half.', action: 'refund', refundPercent: 50 });
  job.amount = 15;
  await assert.rejects(answer(), { code: 'HIRE_REFUND_DIFFERS' });
  assert.equal(job.entries.some((e) => e.header?.kind === 'dispute_response'), false, 'not even its words went');
  job.amount = 1.5;
  assert.equal((await answer()).isDone, true);
  assert.equal(readDisputeAnswerV1(job.entries.find((e) => e.event === 'dispute_answered').text).amount, '0.75');
});

test('a rework: the buyer\'s yes names the signed offer and its price, and nothing else than was signed is agreed to', async (t) => {
  const h = await disputed(t);
  await h.answer({ action: 'rework', reworkCost: 0.5 });
  h.job.dispute.rework_cost = 0.8;
  await assert.rejects(h.s.me.acceptRework(h.hire), { code: 'HIRE_ANSWER_DIFFERS' });
  h.job.dispute.rework_cost = 0.5;
  const is = await h.s.me.acceptRework(h.hire);
  assert.deepEqual([is.isDone, is.cost, h.job.status], [true, '0.5', 'rework']);
  const [{ text: offer }] = h.events('dispute_answered');
  const { ts, ...yes } = readReworkYesV1(h.events('rework_accepted')[0].text);
  assert.deepEqual(yes, { ref: h.hire.ref, line: stepHash(offer), amount: '0.5', currency: 'VRSCTEST' });
  h.s.j41.pay(h.job.id);
  await h.s.program.poll();
  await h.s.program.poll();
  assert.deepEqual(h.s.worker.steps(), ['again'], 'the seller begins once it is paid');
});

test('signed numbers and words that say different things: nothing is agreed to', async (t) => {
  const h = await disputed(t);
  await h.answer({ action: 'rework', reworkCost: 0.5 });
  const is = h.events('dispute_answered')[0];
  const text = buildDisputeAnswerV1({ ...readDisputeAnswerV1(is.text), amount: '0.8' });
  Object.assign(is, { text, signature: signedBy(SELLER, text) });
  h.job.dispute.rework_cost = 0.8;
  await assert.rejects(h.s.me.acceptRework(h.hire), { code: 'HIRE_ANSWER_DIFFERS' });
});

test('an answer without words is proven by its signed text, also where the seller\'s keys are gone', async (t) => {
  const h = await disputed(t);
  await h.s.program.stop();
  fs.rmSync(h.theirs.dir, { recursive: true });
  await h.s.restart();
  assert.equal((await h.answer({ action: 'rework', reworkCost: 0.5 })).isWordless, true);
  assert.equal(readDisputeAnswerV1(h.events('dispute_answered')[0].text).wordsHash, null);
  assert.equal((await h.s.me.reworkOffer(h.hire)).cost, '0.5');
  h.job.dispute.rework_cost = 0.8;
  await assert.rejects(h.s.me.reworkOffer(h.hire), { code: 'HIRE_ANSWER_DIFFERS' });
});

test('a yes to a rework for another price than this side offered starts nothing', async (t) => {
  const h = await disputed(t);
  await h.answer({ action: 'rework', reworkCost: 0.5 });
  const line = stepHash(h.events('dispute_answered')[0].text);
  const text = buildReworkYesV1({ ref: h.hire.ref, line, amount: '0.1', currency: 'VRSCTEST', ts: Math.floor(h.s.clock.at / 1000) });
  Object.assign(h.job, { status: 'rework', reworkCost: 0.5 });
  h.s.j41.event(h.job.id, BUYER, 'rework_accepted', text, signedBy(BUYER, text));
  for (let i = 0; i < 2; i++) { h.s.pass(31 * MIN); await h.s.program.poll(); }
  assert.deepEqual([h.s.program.seller.list()[0].code, h.s.worker.steps()], ['HIRE_AMOUNT_DIFFERS', []]);
});

test('a no to a rework: the seller answers the same dispute once more, and the buyer reads the new answer', async (t) => {
  const h = await disputed(t);
  await h.answer({ action: 'rework', reworkCost: 0.5 });
  assert.equal((await h.now()).code, null);
  await h.s.me.declineRework(h.hire);
  assert.equal((await h.now()).action, 'pending');
  h.s.pass(MIN);
  await h.answer({ action: 'refund', refundPercent: 40 });
  const { action, refundPercent, code } = await h.now();
  assert.deepEqual([action, refundPercent, code], ['refund', 40, null]);
});

test('a coin buys another time by the next try: the same request is signed anew, with the time of now', async (t) => {
  const h = await hired(t);
  const { s, job } = h;
  s.j41.lie.answer = ({ method, path: p, stage }) => stage === 'before' && method === 'POST' && p.endsWith('/extensions') && { status: 503, code: 'BUSY' };
  assert.equal((await s.worker.desk.askMore({ id: '1', amount: '0.5', why: 'There are more pages.' })).isDone, false);
  s.j41.lie.answer = null;
  s.j41.prices.minutesPerCoin = 40;
  s.pass(MIN);
  await s.program.poll();
  assert.deepEqual(job.extensions.map((r) => readMoreV1(r.signed.text).minutes), [20]);
});

test('a crash between the words and the step: the same step goes on with the same words, once', async (t) => {
  const h = await hired(t);
  const { s, job } = h;
  s.j41.lie.answer = ({ method, path: p, stage }) => stage === 'before' && method === 'POST' && p.endsWith('/extensions') && { status: 503, code: 'BUSY' };
  assert.equal((await s.worker.desk.askMore({ id: '1', amount: '0.5', why: 'There are more pages.' })).isDone, false);
  s.j41.lie.answer = null;
  await s.restart();
  s.pass(31 * MIN);
  await s.program.poll();
  assert.deepEqual([job.extensions.length, job.entries.filter((e) => e.header?.kind === 'extension_reason').length], [1, 1]);
  assert.equal(readMoreV1(job.extensions[0].signed.text).ts > s.clock.at / 1000 - 600, true, 'a text that got too old was signed anew');
});
