'use strict';
/** What happens between the program and the seller after a purchase is paid: messages, more time, a delivery sent back, a dispute, and a rework. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { answerDispute } = require('../src/sealed-hires/disputes');
const { createDoorScene, once } = require('./helpers/door-scene');

const answers = async (x, id, o) => answerDispute({ seller: x.program.seller, job: await x.program.core.junction41().job(id), words: 'I looked at it again.', ...o });

async function bought(t, more, o) {
  const x = await createDoorScene(t, o);
  x.delivers = null;
  await x.open();
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a', more));
  const { jobId } = await x.goesTo(id, 'working');
  await x.until(() => x.job(jobId).status === 'in_progress', () => 'the seller never began');
  await x.until(() => x.worker.desks.has(jobId), () => 'the work never began'); // on a slow computer it begins after the job says so
  return { x, id, jobId, at: `/v1/harness/purchases/${id}` };
}

test('messages both ways: the same key is one message, and news of one comes as an event without its words', async (t) => {
  const { x, at, jobId } = await bought(t);
  const say = (messageKey, text) => x.call(`POST ${at}/messages`, { messageKey, text });
  assert.deepEqual((await say('m1', 'By Friday, please.')).data, { sent: true });
  assert.deepEqual((await say('m1', 'By Friday, please.')).data, { sent: true });
  assert.equal((await say('m1', 'By Monday, please.')).code, 'idempotency_conflict');
  await x.until(() => x.worker.texts().includes('By Friday, please.'), () => 'it never arrived');
  await x.worker.desk.answer({ id: 'a1', text: 'Friday is fine.' });
  x.tells('hire.message', jobId);
  const events = () => fs.readFileSync(path.join(x.dir, 'harness-events.jsonl'), 'utf8');
  await x.until(() => events().includes('purchase.message'), () => 'no event');
  assert.ok(!events().includes('Friday'));
  const lines = await x.does(`GET ${at}/messages`);
  assert.deepEqual(lines.filter((l) => l.kind === 'chat').map((l) => [l.by, l.text]), [['buyer', 'By Friday, please.'], ['seller', 'Friday is fine.']]);
  const last = lines.at(-1).no;
  assert.deepEqual(await x.does(`GET ${at}/messages?after=${last}`), []);
});

test('the seller asks for more: within the limit a yes pays it once, above it the owner decides, and a no is a no', async (t) => {
  const { x, id, at, jobId } = await bought(t, { maxTotal: '2' });
  const job = x.job(jobId);
  const asks = async (key, amount) => {
    await x.worker.desk.askMore({ id: key, amount, why: 'It is longer.' });
    x.tells('extension.requested', jobId);
    return x.goesTo(id, 'needs_answer');
  };
  let p = await asks('one', '0.5');
  assert.deepEqual(p.asks.map((a) => [a.what, a.amount, a.total, a.currency]), [['more_time', '0.50000000', '0.52500000', 'VRSCTEST']]);
  assert.equal((await x.call(`POST ${at}/answer`, { askId: 'nothing', yes: true })).code, 'not_found');
  x.sellsAtOnce = true;
  x.block();
  assert.equal((await x.does(`POST ${at}/answer`, { askId: p.asks[0].askId, yes: true })).state, 'paying');
  p = await x.goesTo(id, 'working');
  assert.deepEqual([p.spent, x.broadcasts.length, job.extensions.length], ['1.57500000', 2, 1]);

  // 0.425 is left of the 2 that it may cost.
  p = await asks('two', '0.5');
  const askId = p.asks[0].askId;
  p = await x.does(`POST ${at}/answer`, { askId, yes: true });
  assert.deepEqual([p.state, p.reason, x.broadcasts.length], ['needs_owner', 'over_max_total', 2]);
  assert.equal((await x.owner(`POST /v1/owner/purchases/${id}/raise`, { maxTotal: '1' })).status, 400);
  assert.equal((await x.call(`POST /v1/owner/purchases/${id}/raise`, { maxTotal: '3' })).status, 403);
  assert.equal((await x.owner('GET /v1/owner/attention')).data.items.find((i) => i.id === id).do, `j41-dispatcher purchases raise ${id} --max-total 2.10000000`);
  x.rules([{ effect: 'deny', kind: 'any', seller: x.SELLER }]);
  const no = await x.owner(`POST /v1/owner/purchases/${id}/raise`, { maxTotal: '3' });
  assert.deepEqual([no.status, no.body.cause, (await x.get(id)).maxTotal, x.broadcasts.length], [409, 'deny_rule', '2.00000000', 2], 'a rule that forbids it goes first');
  x.rules([once]);
  x.block();
  assert.equal((await x.owner(`POST /v1/owner/purchases/${id}/raise`, { maxTotal: '3' })).data.state, 'paying');
  p = await x.goesTo(id, 'working');
  assert.deepEqual([p.spent, p.maxTotal, x.broadcasts.length], ['2.10000000', '3.00000000', 3]);

  p = await asks('three', '0.1');
  p = await x.does(`POST ${at}/answer`, { askId: p.asks[0].askId, yes: false });
  assert.deepEqual([p.state, p.asks, x.broadcasts.length], ['working', [], 3]);
});

test('sent back, delivered again, disputed, and a rework that costs something: yes pays it, within the limit', async (t) => {
  const { x, id, at, jobId } = await bought(t, { maxTotal: '2' });
  x.delivers = { text: 'First.', files: { 'a.txt': 'one' } };
  const first = await x.goesTo(id, 'delivered');
  assert.equal((await x.call(`POST ${at}/send-back`, {})).code, 'bad_request');
  assert.equal((await x.does(`POST ${at}/send-back`, { text: 'Page two is missing.' })).state, 'working');
  x.delivers = { text: 'Second.', files: { 'b.txt': 'one and two' } };
  const second = await x.goesTo(id, 'delivered');
  assert.deepEqual([first.files[0].name, second.files[0].name], ['a.txt', 'b.txt']);
  assert.equal((await x.call(`GET ${at}/files/1`)).body.toString(), 'one and two');

  assert.equal((await x.does(`POST ${at}/dispute`, { text: 'Still wrong.' })).state, 'disputed');
  await answers(x, jobId, { action: 'rework', reworkCost: 0.25 });
  x.tells('job.dispute.responded', jobId);
  const p = await x.goesTo(id, 'needs_answer');
  assert.deepEqual([p.asks.map((a) => [a.askId, a.what, a.amount, a.total]), p.next], [[['rework', 'rework', '0.25000000', '0.26250000']], ['answer', 'messages']], 'Junction41 takes nothing back once the seller has answered');
  assert.equal((await x.call(`POST ${at}/withdraw`)).code, 'wrong_state');
  x.block();
  await x.does(`POST ${at}/answer`, { askId: 'rework', yes: true });
  const again = await x.goesTo(id, 'working');
  assert.deepEqual([again.spent, x.broadcasts.length], ['1.31250000', 2]);
});

test('work that the seller promised after a complaint: it can be disputed anew once their time for it is over, not before, and that is said', async (t) => {
  const { x, id, at, jobId } = await bought(t, { maxTotal: '2' });
  x.delivers = { text: 'First.', files: {} };
  await x.goesTo(id, 'delivered');
  assert.equal((await x.get(id)).disputeFrom, undefined);
  x.delivers = null;
  const again = async (reworkCost) => {
    await answers(x, jobId, { action: 'rework', reworkCost });
    x.tells('job.dispute.responded', jobId);
    await x.goesTo(id, 'needs_answer');
    x.block();
    await x.does(`POST ${at}/answer`, { askId: 'rework', yes: true });
  };
  const is = async (what) => { let p; await x.until(async () => { p = await x.get(id); return what(p); }, () => JSON.stringify(p)); return p; };
  await x.does(`POST ${at}/dispute`, { text: 'Still wrong.' });
  await again(0.25);
  const theirs = await is((p) => p.disputeFrom);
  const { dispute } = x.job(jobId);
  assert.deepEqual([theirs.state, theirs.reason, theirs.next, theirs.disputeFrom], ['working', null, ['messages'], dispute.deadline_at]);
  const early = await x.call(`POST ${at}/dispute`, { text: 'Where is it?' });
  assert.deepEqual([early.status, early.code, early.body.disputeFrom, x.job(jobId).status], [409, 'wrong_state', dispute.deadline_at, 'rework'], JSON.stringify([early.body, x.job(jobId).dispute]));
  assert.match(early.body.error, /does the work again/);

  dispute.deadline_at = new Date(Date.now() + 2500).toISOString(); // Junction41 says so with the next news, and none comes when it is over
  x.isTold = false;
  x.tells('hire.message', jobId);
  const late = await is((p) => p.reason === 'work_late');
  assert.deepEqual([late.state, late.next, late.disputeFrom], ['working', ['messages', 'dispute'], dispute.deadline_at]);
  assert.ok(late.version > theirs.version);
  const events = () => fs.readFileSync(path.join(x.dir, 'harness-events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(events().filter((e) => JSON.stringify(e).includes('work_late')).length, 1, 'told once');
  x.isTold = true;

  const anew = await x.does(`POST ${at}/dispute`, { text: 'Nothing came.' });
  assert.deepEqual([anew.state, anew.reason, anew.next, 'disputeFrom' in anew], ['disputed', null, ['withdraw', 'messages'], false]);
  assert.deepEqual([x.job(jobId).dispute.dispute_cycle, x.job(jobId).dispute.outcome], [2, 'work_missing']);
  await again(0);
  const next = await is((p) => p.disputeFrom);
  assert.deepEqual([next.state, next.next], ['working', ['messages']]);
  await x.until(() => x.worker.steps().filter((step) => step === 'again').length === 2, () => 'the seller doesn\'t begin');
  await x.worker.desks.get(jobId).deliver({ text: 'Here it is after all.', files: [] });
  const done = await x.goesTo(id, 'delivered');
  assert.deepEqual([done.reason, done.next, 'disputeFrom' in done], [null, ['accept', 'send-back', 'dispute', 'messages'], false]);
});

test('a refund that the seller promised isn\'t there yet, and ends the purchase once it is', async (t) => {
  const { x, id, at, jobId } = await bought(t);
  x.delivers = { text: 'Bad.', files: {} };
  await x.goesTo(id, 'delivered');
  await x.does(`POST ${at}/dispute`, { text: 'This isn\'t Dutch.' });
  await answers(x, jobId, { action: 'refund', refundPercent: 100 });
  x.tells('job.dispute.responded', jobId);
  await x.until(async () => (await x.get(id)).reason === 'refund_waits', () => 'nobody said it');
  assert.equal((await x.get(id)).state, 'disputed');
  const listed = async () => (await x.owner('GET /v1/owner/attention')).data.items.filter((i) => i.id === id);
  assert.deepEqual([(await x.get(id)).next, await listed()], [['messages'], []], 'the seller has its time');
  x.job(jobId).status = 'defaulted'; // the time for it is over
  x.tells('job.defaulted', jobId);
  await x.until(async () => (await listed()).length === 1, () => 'its owner never heard of it');
  assert.deepEqual([(await listed())[0].amount, (await x.get(id)).state], ['1.05000000', 'disputed']);
  x.job(jobId).status = 'resolved'; // Junction41 saw the refund on the chain
  x.tells('job.resolved', jobId);
  const p = await x.goesTo(id, 'ended');
  assert.deepEqual([p.reason, p.next, await listed()], ['refunded', [], []]);
});

test('the seller complained first: the program can\'t take that back, and its own complaint takes the place of theirs', async (t) => {
  const { x, id, at, jobId } = await bought(t);
  x.delivers = { text: 'Bad.', files: {} };
  await x.goesTo(id, 'delivered');
  x.j41.dispute(jobId, x.SELLER);
  x.tells('job.disputed', jobId);
  const theirs = await x.goesTo(id, 'disputed');
  assert.deepEqual([theirs.reason, theirs.next], ['seller_complained', ['dispute', 'messages']]);
  const no = await x.call(`POST ${at}/withdraw`);
  assert.deepEqual([no.status, no.code, x.job(jobId).status], [409, 'wrong_state', 'disputed']);
  const [{ dispute }, seen] = [x.job(jobId), async () => (await x.get(id)).reason];
  Object.assign(dispute, { action: 'refund', refund_percent: 100 }); // by Junction41's word alone: nothing of it is signed
  x.tells('job.dispute.responded', jobId);
  await x.until(async () => await seen() !== 'seller_complained', () => 'it still stands as one that nobody answered');
  assert.equal((await x.call(`POST ${at}/dispute`, { text: 'Too late.' })).code, 'wrong_state');
  Object.assign(dispute, { action: 'pending', refund_percent: null });
  x.tells('job.disputed', jobId);
  await x.until(async () => await seen() === 'seller_complained', () => 'it isn\'t open again');
  const own = await x.does(`POST ${at}/dispute`, { text: 'This isn\'t Dutch.' });
  assert.deepEqual([own.state, own.reason, own.next, x.job(jobId).dispute.by === x.SELLER, x.job(jobId).dispute.dispute_cycle], ['disputed', null, ['withdraw', 'messages'], false, 2]);
  assert.equal((await x.call(`POST ${at}/dispute`, { text: 'Once more.' })).code, 'wrong_state', 'there is one of a side');
});

test('a dispute that is taken back ends it, and what came can still be fetched', async (t) => {
  const { x, id, at } = await bought(t);
  x.delivers = { text: 'Good after all.', files: { 'a.txt': 'one' } };
  await x.goesTo(id, 'delivered');
  assert.equal((await x.call(`POST ${at}/withdraw`)).code, 'wrong_state');
  await x.does(`POST ${at}/dispute`, { text: 'This isn\'t Dutch.' });
  const p = await x.does(`POST ${at}/withdraw`);
  assert.deepEqual([p.state, p.reason], ['ended', 'dispute_withdrawn']);
  assert.equal((await x.call(`GET ${at}/files/1`)).body.toString(), 'one');
});
