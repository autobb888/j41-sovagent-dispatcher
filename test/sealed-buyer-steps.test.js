'use strict';
/** A whole sealed hire between the buyer's and the seller's own programs, step by step; and a Junction41 that says other things than are so. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildDeliver, parseDispute } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { answerDispute } = require('../src/sealed-hires/disputes');
const { createBuyerScene, BUYER, SELLER } = require('./helpers/sealed-buyer-scene');
const { signedBy } = require('./helpers/sealed-scene');

/** Paid, and the work is there. */
async function delivered(t, o = {}) {
  const s = await createBuyerScene(t, o);
  const h = await s.hires();
  const file = path.join(s.root, 'result.txt');
  fs.writeFileSync(file, 'the result');
  await s.worker.desk.deliver({ text: 'Here it is.', files: [{ path: file, name: 'vertaling.txt', type: 'text/plain' }] });
  const view = () => s.me.view(h.hire);
  return { s, ...h, view, file };
}
const answer = async (s, job, o) => answerDispute({ seller: s.program.seller, job: await s.program.core.junction41().job(job.id), words: 'I looked at it again.', ...o });

test('a whole hire: chat both ways, the delivery with its file, accepted', async (t) => {
  const s = await createBuyerScene(t);
  const { hire, job } = await s.hires();
  assert.equal((await s.me.say(hire, 'Is Friday all right?', { id: 'q1' })).sent, true);
  assert.equal((await s.me.say(hire, 'Is Friday all right?', { id: 'q1' })).sent, true);
  await s.program.poll();
  assert.deepEqual(s.worker.texts(), ['Is Friday all right?']);
  await s.worker.desk.answer({ id: 'a1', text: 'Yes.' });
  const file = path.join(s.root, 'result.txt');
  fs.writeFileSync(file, 'the result');
  await s.worker.desk.deliver({ text: 'Here it is.', files: [{ path: file, name: 'vertaling.txt', type: 'text/plain' }] });

  const is = await s.me.state(hire, await s.me.view(hire));
  assert.deepEqual([is.status, is.accepted, is.delivery.code, is.delivery.files, is.code, is.keysLost, is.alarm], ['delivered', true, null, 1, null, null, null]);
  const d = await s.me.delivery(hire, await s.me.view(hire));
  assert.deepEqual([d.text, d.files.map((f) => f.name), d.code], ['Here it is.', ['vertaling.txt'], null]);
  const into = fs.mkdtempSync(path.join(s.root, 'in-'));
  assert.equal(fs.readFileSync((await hire.getFile({ file: d.files[0], into })).path, 'utf8'), 'the result');
  assert.deepEqual((await hire.history()).entries.filter((e) => e.kind === 'chat').map((e) => [e.by, e.text]), [['buyer', 'Is Friday all right?'], ['seller', 'Yes.']]);

  assert.equal((await s.me.accept(hire)).isDone, true);
  assert.equal(job.status, 'completed');
  await assert.rejects(s.me.accept(hire), { code: 'HIRE_NOT_NOW' });
});

test('a delivery counts only when the seller signed it and its message is there', async (t) => {
  const { s, hire, job, view } = await delivered(t);
  const real = job.delivery;
  const says = (o) => { const text = buildDeliver({ ref: hire.ref, delivery: is, ts: Math.floor(s.clock.at / 1000), ...o }); job.delivery = { text, signature: signedBy(SELLER, text) }; };
  const is = job.entries.find((e) => e.header?.kind === 'delivery').hash;
  const cases = [
    ['DELIVERY_NONE', () => { job.delivery = null; }],
    ['DELIVERY_UNPROVEN', () => says({ ref: 'a'.repeat(64) })], // what they signed for another hire
    ['DELIVERY_MISSING', () => says({ delivery: job.entries.find((e) => e.header?.kind === 'file').hash })],
    ['DELIVERY_UNPROVEN', () => { job.delivery = { ...real, signature: 'AAAA' }; }],
    ['DELIVERY_UNPROVEN', () => { job.delivery = { ...real, text: 'delivered' }; }],
    ['DELIVERY_MISSING', () => { job.entries.find((e) => e.header?.kind === 'delivery').hash = '0'.repeat(64); }],
  ];
  for (const [code, lie] of cases) {
    lie();
    await assert.rejects(async () => s.me.delivery(hire, await view()), { code });
    await assert.rejects(s.me.accept(hire), { code });
    assert.equal((await s.me.state(hire, await view())).delivery.code, code);
    job.delivery = real;
  }
  assert.equal(job.status, 'delivered');
});

test('the signature under a delivery can\'t be checked now: it isn\'t accepted, and later it is', async (t) => {
  const { s, hire, job } = await delivered(t);
  s.signature = null;
  await assert.rejects(s.me.accept(hire), { code: 'DELIVERY_UNCHECKED' });
  s.signature = undefined;
  await s.me.accept(hire);
  assert.equal(job.status, 'completed');
});

test('sent back with a reason: the seller reads it, works again, and the first delivery doesn\'t count any more', async (t) => {
  const { s, hire, job, view } = await delivered(t);
  const first = job.delivery;
  await assert.rejects(s.me.sendBack(hire, ' '), { code: 'HIRE_VALUE' });
  assert.equal((await s.me.sendBack(hire, 'Page two is missing.')).isDone, true);
  assert.equal(job.status, 'in_progress');
  await s.program.poll();
  assert.ok(s.worker.texts().includes('Page two is missing.'));
  job.status = 'delivered';
  assert.deepEqual(job.delivery, first);
  await assert.rejects(s.me.accept(hire), { code: 'DELIVERY_AGAIN' });
  job.status = 'in_progress';
  await s.program.poll();
  await s.worker.desk.deliver({ text: 'With page two.' });
  assert.equal((await s.me.delivery(hire, await view())).text, 'With page two.');
  await s.me.accept(hire);
  assert.equal(job.status, 'completed');
});

test('the buyer has no room left for messages: a send-back without its reason doesn\'t go, and a dispute still does', async (t) => {
  const { s, hire, job } = await delivered(t);
  s.j41.lie.answer = ({ method, path: p, stage }) => stage === 'before' && method === 'POST' && p.endsWith('/frames') && { status: 409, code: 'FRAMES_FULL' };
  await assert.rejects(s.me.sendBack(hire, 'Page two is missing.'), { code: 'FRAMES_FULL' });
  assert.deepEqual([job.status, s.me.waiting(hire)], ['delivered', []]);
  assert.equal((await s.me.openDispute(hire, 'Page two is missing.')).isDone, true);
  assert.equal(job.status, 'disputed');
});

test('the answer to a send-back is lost, and the seller delivers again: the new work isn\'t sent back unseen', async (t) => {
  const { s, hire, job } = await delivered(t);
  s.j41.lie.answer = ({ path: p, stage }) => stage === 'after' && p.endsWith('/reject-delivery') && 'cut';
  assert.equal((await s.me.sendBack(hire, 'Page two is missing.')).isDone, false);
  s.j41.lie.answer = null;
  assert.equal(job.status, 'in_progress');
  await s.program.poll();
  await s.worker.desk.deliver({ text: 'With page two.' });
  await s.me.goOn({ ...job, id: job.id, jobHash: hire.ref, buyerVerusId: BUYER, sealed: { accepted: true } });
  assert.deepEqual([job.status, s.me.waiting(hire)], ['delivered', []]);
  assert.equal((await s.me.sendBack(hire, 'And page three.')).isDone, true, 'the next one is a step of its own');
});

test('the same, and no program ran in between: the next send-back finishes the old one, and is about the new work', async (t) => {
  const { s, hire, job } = await delivered(t);
  s.j41.lie.answer = ({ path: p, stage }) => stage === 'after' && p.endsWith('/reject-delivery') && 'cut';
  await s.me.sendBack(hire, 'Page two is missing.');
  s.j41.lie.answer = null;
  await s.program.poll();
  await s.worker.desk.deliver({ text: 'With page two.' });
  await assert.rejects(s.me.sendBack(hire, 'Page two is missing.'), { code: 'HIRE_STEP_BEFORE' }, 'the same command again is about the old work');
  assert.deepEqual([job.status, s.me.waiting(hire)], ['delivered', []]);
  assert.equal((await s.me.sendBack(hire, 'Page two is missing.')).isDone, true);
  assert.deepEqual([job.status, s.me.waiting(hire), job.entries.filter((e) => e.header?.kind === 'rejection_reason').length], ['in_progress', [], 2]);
});

test('the same with other words: they are about the new work, and go behind the old ones', async (t) => {
  const { s, hire, job } = await delivered(t);
  s.j41.lie.answer = ({ path: p, stage }) => stage === 'after' && p.endsWith('/reject-delivery') && 'cut';
  await s.me.sendBack(hire, 'Page two is missing.');
  s.j41.lie.answer = null;
  await s.program.poll();
  await s.worker.desk.deliver({ text: 'With page two.' });
  assert.equal((await s.me.sendBack(hire, 'And page three.')).isDone, true);
  assert.deepEqual([job.status, s.me.waiting(hire), hire.kept().sentBack.length], ['in_progress', [], 2]);
});

test('more is asked for before the seller\'s last message was fetched: it is fetched first, so that the seller\'s program can say yes by itself', async (t) => {
  const s = await createBuyerScene(t);
  const { hire, job } = await s.hires();
  await s.worker.desk.answer({ id: 'a', text: 'I need until Friday.' });
  assert.equal((await s.me.askMore(hire, { amount: 0.5, text: 'Also the letter.' })).isDone, true);
  await s.program.poll();
  await s.program.seller.look(await s.program.client.getJob(job.id), { isAsked: true });
  assert.equal(job.extensions[0].status, 'approved');
});

test('a dispute with its reason; Junction41 has only the mark of the words, and the whole number of the hire is signed', async (t) => {
  const { s, hire, job } = await delivered(t);
  assert.equal((await s.me.openDispute(hire, 'It is in German.')).isDone, true);
  const line = parseDispute(job.dispute.text);
  assert.deepEqual([line.ref, line.reason], [hire.ref, (await hire.said('dispute-1')).commit]);
  assert.ok(!JSON.stringify(job).includes('German'));
  await s.program.poll();
  assert.ok(s.worker.texts().includes('It is in German.'));
  await assert.rejects(s.me.openDispute(hire, 'Once more.'), { code: 'HIRE_NOT_NOW' });
  assert.equal((await s.me.withdraw(hire)).isDone, true);
  assert.equal(job.status, 'resolved_rejected');
});

test('the seller complained first: the buyer\'s own dispute takes that place, and theirs never counts as the buyer\'s', async (t) => {
  const { s, hire, job } = await delivered(t);
  s.j41.dispute(job.id, job.seller);
  job.isOlder = true; // a Junction41 that keeps to the first one
  await assert.rejects(s.me.openDispute(hire, 'It is in German.'));
  assert.equal(job.dispute.by, job.seller);
  job.isOlder = false;
  assert.equal((await s.me.openDispute(hire, 'It is in German.')).isDone, true);
  assert.deepEqual([job.dispute.by, job.dispute.dispute_cycle, parseDispute(job.dispute.text).ref], [job.buyer, 2, hire.ref]);
  await assert.rejects(s.me.openDispute(hire, 'Once more.'), { code: 'HIRE_NOT_NOW' });
});

test('the seller offers the work again on their own complaint: until the buyer has said yes, the buyer\'s own dispute takes that place', async (t) => {
  const { s, hire, job } = await delivered(t);
  s.j41.dispute(job.id, job.seller);
  Object.assign(job.dispute, { action: 'rework', rework_cost: 0 });
  assert.equal((await s.me.openDispute(hire, 'It is in German.')).isDone, true);
  assert.deepEqual([job.dispute.by, job.dispute.action, job.dispute.dispute_cycle], [job.buyer, 'pending', 2]);
});

test('work that was promised after a complaint: a new dispute goes once the seller\'s time for it is over, and before that it is said from when', async (t) => {
  const { s, hire, job } = await delivered(t);
  await s.me.openDispute(hire, 'It is in German.');
  await s.program.poll();
  await answer(s, job, { action: 'rework', reworkCost: 0 });
  await s.me.catchUp(hire, await s.me.view(hire));
  assert.equal((await s.me.acceptRework(hire)).isDone, true);
  const until = job.dispute.deadline_at;
  assert.equal((await s.me.state(hire, await s.me.view(hire))).disputeFrom, until);
  for (const no of [() => s.me.openDispute(hire, 'Where is it?'), () => s.me.withoutKeys.dispute(job.id)]) {
    await assert.rejects(no, (e) => { assert.deepEqual([e.code, e.message], ['HIRE_NOT_NOW', `The seller does the work again, and has until ${until.slice(0, 16).replace('T', ' ')} UTC for it. If it isn't there then, you can complain anew. Nothing was sent.`]); return true; });
  }
  Object.assign(job.dispute, { deadline_owner: 'buyer' });
  await assert.rejects(s.me.openDispute(hire, 'Where is it?'), { code: 'HIRE_NOT_NOW', message: /begins once it is paid/ });
  Object.assign(job.dispute, { deadline_owner: 'seller' });
  s.j41.late(job.id);
  assert.equal((await s.me.openDispute(hire, 'Nothing came.')).isDone, true);
  assert.deepEqual([job.status, job.dispute.dispute_cycle, job.dispute.outcome], ['disputed', 2, 'work_missing']);
  assert.equal((await s.me.state(hire, await s.me.view(hire))).disputeFrom, undefined);
});

test('the seller has answered their own complaint: then it is theirs, and no dispute takes its place', async (t) => {
  const { s, hire, job } = await delivered(t);
  s.j41.dispute(job.id, job.seller);
  Object.assign(job.dispute, { action: 'refund', refund_percent: 50 });
  await assert.rejects(s.me.openDispute(hire, 'It is in German.'), { code: 'HIRE_NOT_NOW' });
});

test('the seller\'s answer: the percentage and the price are the ones that they wrote, whatever Junction41 shows', async (t) => {
  const { s, hire, job } = await delivered(t);
  await s.me.openDispute(hire, 'It is in German.');
  await s.program.poll();
  const now = async () => { await s.me.catchUp(hire, await s.me.view(hire)); return s.me.dispute(hire); };
  assert.deepEqual((({ action, code }) => ({ action, code }))(await now()), { action: 'pending', code: null });
  await answer(s, job, { action: 'refund', refundPercent: 40 });
  assert.deepEqual((({ action, refundPercent, code }) => ({ action, refundPercent, code }))(await now()), { action: 'refund', refundPercent: 40, code: null });
  job.dispute.refund_percent = 10;
  assert.equal((await now()).code, 'HIRE_ANSWER_DIFFERS');
  job.dispute.action = 'rejected';
  assert.equal((await now()).code, 'HIRE_ANSWER_DIFFERS');
});

test('an answer that a version before kept in its own form still counts, and only with the numbers in it', async (t) => {
  for (const [given, said, other] of [
    [{ action: 'refund', refundPercent: 12.5 }, { action: 'refund', refundPercent: 12.5, reworkCost: null, currency: null }, { refundPercent: 100 }],
    [{ action: 'rework', reworkCost: 0.5 }, { action: 'rework', refundPercent: null, reworkCost: '0.5', currency: 'VRSCTEST' }, { reworkCost: '0.4' }],
    [{ action: 'rework', reworkCost: 0 }, { action: 'rework', refundPercent: null, reworkCost: '0', currency: null }, { reworkCost: '1', currency: 'VRSCTEST' }],
    [{ action: 'rejected' }, { action: 'rejected', refundPercent: null, reworkCost: null, currency: null }, { action: 'refund', refundPercent: 1 }],
  ]) {
    const { s, hire, job } = await delivered(t);
    await s.me.openDispute(hire, 'It is in German.');
    await s.program.poll();
    await answer(s, job, given);
    await s.me.catchUp(hire, await s.me.view(hire));
    const keptAs = (its) => hire.change((kept) => { kept.answers = kept.answers.map(({ no, commit }) => ({ no, commit, said: its })); });
    await keptAs(said);
    assert.equal((await s.me.dispute(hire)).code, null, JSON.stringify(said));
    await keptAs({ ...said, ...other });
    assert.equal((await s.me.dispute(hire)).code, 'HIRE_ANSWER_DIFFERS', JSON.stringify(other));
  }
});

test('the seller has taken the hire and nobody here has looked since: what is written goes, and before that it is said why not', async (t) => {
  const s = await createBuyerScene(t);
  const { hire } = await s.orders();
  const file = path.join(s.root, 'letter.txt');
  fs.writeFileSync(file, 'the letter');
  const files = [{ path: file, name: 'letter.txt', type: 'text/plain' }];
  await assert.rejects(s.me.say(hire, 'Hello?'), { code: 'HIRE_NOT_ACCEPTED' });
  await assert.rejects(s.me.sendFiles(hire, files), { code: 'HIRE_NOT_ACCEPTED' });
  await s.program.poll(); // the seller takes it
  assert.equal(hire.isAccepted, false);
  assert.equal((await s.me.say(hire, 'A word before the money.')).sent, true);

  const two = (await s.orders({ requestId: 'two' })).hire;
  await s.program.poll();
  const now = await s.me.sendFiles(two, files);
  assert.deepEqual([now.sent, now.why], [false, 'HIRE_NOT_PAID'], 'kept until it is paid');
});

test('a hire that Junction41 calls settled: the answer behind it is the one that the seller signed, or it is said', async (t) => {
  const { s, hire, job } = await delivered(t);
  await s.me.openDispute(hire, 'It is in German.');
  await s.program.poll();
  const now = async () => (await s.me.state(hire, await s.me.view(hire))).dispute;
  // Nobody answered, and Junction41 says that the seller did.
  const honest = { ...job.dispute };
  Object.assign(job, { status: 'resolved', dispute: { ...honest, action: 'refund', refund_percent: 1 } });
  assert.equal((await now()).code, 'HIRE_ANSWER_UNPROVEN');
  Object.assign(job, { status: 'resolved_rejected', dispute: { ...honest, action: 'rejected' } });
  assert.equal((await now()).code, 'HIRE_ANSWER_UNPROVEN');
  // Closed without an answer, by the buyer or by Junction41: nobody is said to have answered.
  Object.assign(job, { dispute: { ...honest, outcome: 'withdrawn' } });
  assert.equal(await now(), null);
  // The seller did answer.
  Object.assign(job, { status: 'disputed', dispute: honest });
  await answer(s, job, { action: 'refund', refundPercent: 40 });
  job.status = 'resolved';
  assert.deepEqual((({ action, refundPercent, code }) => ({ action, refundPercent, code }))(await now()), { action: 'refund', refundPercent: 40, code: null });
  job.dispute.refund_percent = 10;
  assert.equal((await now()).code, 'HIRE_ANSWER_DIFFERS');
});

test('a rework is agreed to only at the price that the seller wrote, and only that is paid', async (t) => {
  const { s, hire, job } = await delivered(t);
  await s.me.openDispute(hire, 'It is in German.');
  await assert.rejects(s.me.acceptRework(hire), { code: 'HIRE_ANSWER_NONE' });
  await s.program.poll();
  await answer(s, job, { action: 'rework', reworkCost: 0.5 });
  job.dispute.rework_cost = 0.8;
  await assert.rejects(s.me.acceptRework(hire), { code: 'HIRE_ANSWER_DIFFERS' });
  job.dispute.rework_cost = 0.5;
  const is = await s.me.acceptRework(hire);
  assert.deepEqual([is.isDone, is.cost, job.status], [true, '0.5', 'rework']);
  const client = s.me.paying(hire);
  assert.equal((await client.getJob(job.id)).reworkInvoice.amount, 0.5);
  job.reworkInvoice.amount = 0.9;
  await assert.rejects(client.getJob(job.id), { code: 'HIRE_AMOUNT_DIFFERS' });
});

test('an answer without words: its numbers are only Junction41\'s, so it takes a clear yes', async (t) => {
  const { s, hire, job } = await delivered(t);
  await s.me.openDispute(hire, 'It is in German.');
  await s.program.seller.steps.answerWithoutWords({ ref: hire.ref, jobId: job.id, action: 'rework', reworkCost: 0.5 });
  await assert.rejects(s.me.acceptRework(hire), { code: 'HIRE_ANSWER_WORDLESS' });
  assert.equal((await s.me.acceptRework(hire, { isAsShown: true })).cost, '0.5');
});

test('an answer without words after one with words: the first ones aren\'t taken for it', async (t) => {
  const { s, hire, job } = await delivered(t);
  await s.me.openDispute(hire, 'It is in German.');
  await s.program.poll();
  await answer(s, job, { action: 'rework', reworkCost: 0.5 });
  assert.equal((await s.me.reworkOffer(hire)).cost, '0.5');
  job.dispute.action = 'pending'; // Junction41 opened it again
  s.pass(60_000);
  await s.program.seller.steps.answerWithoutWords({ ref: hire.ref, jobId: job.id, action: 'rework', reworkCost: 0.5 });
  await assert.rejects(s.me.reworkOffer(hire), { code: 'HIRE_ANSWER_WORDLESS' });
  job.dispute.action = 'refund';
  await assert.rejects(s.me.reworkOffer(hire), { code: 'HIRE_ANSWER_NONE' });
  assert.equal((await s.me.dispute(hire)).code, 'HIRE_ANSWER_DIFFERS', 'what they signed names the other answer');
});

test('SovGuard holds the delivery back: nobody has read it, so it isn\'t accepted before a person lets it through', async (t) => {
  const { s, hire, job, view } = await delivered(t, { buyerLooks: async ({ what }) => (what === 'delivery' ? 'stopped' : 'passed') });
  await assert.rejects(s.me.accept(hire), { code: 'SOVGUARD_STOPPED' });
  const d = await s.me.delivery(hire, await view());
  assert.deepEqual([d.text, d.code], [null, 'SOVGUARD_STOPPED']);
  await hire.allow(d.hash);
  await s.me.accept(hire);
  assert.equal(job.status, 'completed');
});

test('a hire that isn\'t paid has nothing to dispute', async (t) => {
  const s = await createBuyerScene(t);
  const { hire } = await s.orders();
  await assert.rejects(s.me.openDispute(hire, 'x'), { code: 'HIRE_NOT_NOW' });
  await s.program.poll();
  await assert.rejects(s.me.openDispute(hire, 'x'), { code: 'HIRE_NOT_NOW' });
  assert.equal((await hire.status()).unsent, 0);
});

test('Junction41 says that the seller answered, and shows nothing that they signed: nothing is agreed to', async (t) => {
  const { s, hire, job } = await delivered(t);
  await s.me.openDispute(hire, 'It is in German.');
  Object.assign(job.dispute, { action: 'rework', rework_cost: 0.5 });
  job.reworkCost = 0.5;
  await assert.rejects(s.me.acceptRework(hire, { isAsShown: true }), { code: 'HIRE_ANSWER_UNPROVEN' });
});

test('the end of the session goes with its reason', async (t) => {
  const s = await createBuyerScene(t);
  const { hire, job } = await s.hires();
  assert.equal((await s.me.end(hire, 'I have what I need.')).isDone, true);
  assert.equal(job.endAsked, 1);
  await s.program.poll();
  assert.ok(s.worker.texts().includes('I have what I need.'));
});

test('more work for more money: the request goes with its reason, and only one known here is paid', async (t) => {
  const s = await createBuyerScene(t);
  const { hire, job } = await s.hires();
  const client = s.me.paying(hire, { text: 'Also the last chapter.' });
  const row = await client.requestExtension(job.id, 0.5);
  assert.deepEqual([row.id, job.extensions.length], [job.extensions[0].id, 1]);
  assert.equal(job.extensions[0].reason, null);
  await s.program.poll();
  assert.equal(job.extensions[0].status, 'approved', 'the seller found the same amount in the words');
  job.extensions.push({ ...job.extensions[0], id: '00000000-0000-4000-8000-000000000000', status: 'approved' });
  assert.deepEqual((await client.getExtensions(job.id)).map((r) => r.id), [row.id]);
});

test('what the seller asks for: agreed to only with the amount that they wrote', async (t) => {
  const s = await createBuyerScene(t);
  const { hire, job } = await s.hires();
  await s.worker.desk.askMore({ id: '1', amount: '0.5', why: 'There are more pages.' });
  await s.worker.desk.askBudget({ id: '2', amount: '0.25', why: 'And a dictionary.' });
  await s.me.catchUp(hire, await s.me.view(hire));
  const [more, budget] = await s.me.asks(hire);
  assert.deepEqual([[more.what, more.amount, more.code], [budget.what, budget.amount, budget.code]], [['extension', '0.5', null], ['budget', '0.25', null]]);
  job.extensions[0].amount = '0.9';
  assert.equal((await s.me.asks(hire))[0].code, 'HIRE_AMOUNT_DIFFERS');
  await assert.rejects(s.me.agree(hire, more.rowId), { code: 'HIRE_AMOUNT_DIFFERS' });
  job.extensions[0].amount = '0.5';
  assert.deepEqual(await s.me.agree(hire, more.rowId), { extensionId: more.rowId, amount: '0.5', currency: 'VRSCTEST' });
  const paid = await s.me.agree(hire, budget.rowId);
  assert.deepEqual([paid.amount, job.extensions[1].id], ['0.25', paid.extensionId]);
  assert.deepEqual(await s.me.agree(hire, budget.rowId), paid, 'the same again is the same');
  job.extensions[1].amount = '2';
  await assert.rejects(s.me.agree(hire, budget.rowId), { code: 'HIRE_AMOUNT_DIFFERS' });
});

test('a request that the seller never wrote isn\'t agreed to, and a no needs no words', async (t) => {
  const s = await createBuyerScene(t);
  const { hire, job } = await s.hires();
  const row = { id: '00000000-0000-4000-8000-000000000001', jobId: job.id, requester: SELLER, amount: '3', status: 'pending', estimatedTokens: null, kind: 'extension' };
  job.extensions.push(row);
  assert.deepEqual((await s.me.asks(hire)).map((a) => [a.rowId, a.code]), [[row.id, 'HIRE_ASK_NONE']]);
  await assert.rejects(s.me.agree(hire, row.id), { code: 'HIRE_ASK_NONE' });
  await s.me.decline(hire, row.id);
  assert.equal(row.status, 'rejected');
});

test('the private note: one for each hire, also after its end, 500 characters', async (t) => {
  const { s, hire, job } = await delivered(t);
  await assert.rejects(s.me.note(hire, 'x'.repeat(501)), { code: 'HIRE_NOTE_LONG' });
  await s.me.accept(hire);
  assert.equal((await s.me.note(hire, 'Next time a bit sooner.')).sent, true);
  assert.equal((await s.me.note(hire, 'Next time a bit sooner.')).sent, true, 'the same again is the same');
  await assert.rejects(s.me.note(hire, 'Something else.'), { code: 'NOTE_EXISTS' });
  assert.equal(job.entries.filter((e) => e.header?.kind === 'review_note').length, 1);
  assert.ok(!JSON.stringify([job, s.j41.reviews]).includes('sooner'));
});

test('an order that nobody took is cancelled; one that was taken isn\'t', async (t) => {
  const s = await createBuyerScene(t);
  const { hire } = await s.orders();
  assert.equal((await s.me.cancel(hire)).isDone, true);
  assert.equal(s.j41.jobs.get(hire.jobId).status, 'cancelled');
  const { hire: taken } = await s.hires();
  await assert.rejects(s.me.cancel(taken), { code: 'HIRE_NOT_NOW' });
});

test('the seller lost its keys: that is said, and the buyer can end it in a dispute', async (t) => {
  const s = await createBuyerScene(t);
  const { hire, job } = await s.hires();
  fs.rmSync(s.seller.open(hire.ref).dir, { recursive: true });
  await s.again('seller').lose({ ref: hire.ref, jobId: job.id });
  const is = await s.me.state(hire, await s.me.view(hire));
  assert.equal(is.keysLost, 'seller');
  await assert.rejects(s.me.say(hire, 'Hello?'), { code: 'HIRE_KEYS_LOST_THERE' });
  assert.equal((await s.me.openDispute(hire, 'You can\'t read this any more.')).isDone, true);
  assert.equal(job.status, 'disputed');
});

test('the buyer\'s own folder is gone: the hire is still accepted, disputed or cancelled, and nothing is signed for another one', async (t) => {
  const { s, hire, job } = await delivered(t);
  fs.rmSync(hire.dir, { recursive: true });
  s.me = s.makeBuyer();
  await assert.rejects(async () => s.me.find(job.id, await s.client.getJob(job.id)), { code: 'HIRE_FOLDER_NONE' });
  s.j41.lie.view = (v) => ({ ...v, hire: { ...v.hire, text: v.hire.text.replace('Amt:1', 'Amt:2') } });
  await assert.rejects(s.me.withoutKeys.dispute(job.id), { code: 'HIRE_VIEW_DIFFERS' });
  s.j41.lie.view = null;
  s.j41.dispute(job.id, job.seller); // theirs keeps the buyer's out here neither
  await s.me.withoutKeys.dispute(job.id);
  assert.deepEqual([job.status, parseDispute(job.dispute.text).reason], ['disputed', null]);
  await assert.rejects(s.me.withoutKeys.accept(job.id), { code: 'HIRE_NOT_NOW' });
  await s.me.withoutKeys.withdraw(job.id);
  assert.equal(job.status, 'resolved_rejected');
});

test('Junction41 is away at each step: it waits, and goes out once by itself', async (t) => {
  const { s, hire, job } = await delivered(t);
  for (const at of ['/frames', '/reject-delivery']) {
    s.j41.lie.answer = ({ method, path: p, stage }) => method === 'POST' && stage === 'before' && p.endsWith(at) && { status: 503, code: 'SERVICE_UNAVAILABLE' };
    const is = await s.me.sendBack(hire, 'Page two is missing.');
    assert.deepEqual([is.isDone, is.code, job.status], [false, 'HIRE_STEP_LATER', 'delivered']);
  }
  s.j41.lie.answer = null;
  s.j41.lie.answer = ({ path: p }) => p.endsWith('/reject-delivery') && { status: 503, code: 'SERVICE_UNAVAILABLE' };
  await assert.rejects(s.me.sendBack(hire, 'Something else.'), { code: 'HIRE_STEP_BEFORE' });
  assert.equal(job.status, 'delivered');
  s.j41.lie.answer = null;
  s.me = s.makeBuyer(); // the program starts anew
  await s.me.goOn({ id: job.id, jobHash: hire.ref, buyerVerusId: BUYER, status: 'delivered', sealed: { accepted: true } });
  assert.deepEqual([job.status, job.entries.filter((e) => e.header?.kind === 'rejection_reason').length], ['in_progress', 1]);
});

test('Junction41 shows another order under the hire\'s number: nothing is signed or said', async (t) => {
  const { s, hire, job } = await delivered(t);
  s.j41.lie.view = (v) => ({ ...v, sellerVerusId: BUYER });
  for (const step of [() => s.me.accept(hire), () => s.me.sendBack(hire, 'x'), () => s.me.openDispute(hire, 'x'), () => s.me.end(hire, 'x')]) await assert.rejects(step, { code: 'HIRE_VIEW_DIFFERS' });
  assert.equal(job.status, 'delivered');
});
