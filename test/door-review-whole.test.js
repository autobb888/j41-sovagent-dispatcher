'use strict';
/**
 * The same in the running dispatcher: a review that a program writes reaches its owner wherever they decide, and Junction41 only after their yes. And a
 * complaint that the owner made elsewhere stays theirs, in a hire that Junction41 can read, in one that it can't, and for data.
 */
process.env.NODE_ENV = 'test';
process.env.J41_ALLOW_INSECURE = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runPurchasesCommand } = require('../src/door/command');
const { runApprovalsCommand } = require('../src/harness-approvals');
const { runListCommand } = require('../src/lists/command');
const { renderApprovals } = require('../src/tui/owner-screens');
const { NOT_SAID } = require('../src/warning-mark');
const web = require('../src/web/app.js');
const { createDataScene } = require('./helpers/door-data-scene');
const { createDoorScene, once } = require('./helpers/door-scene');
const { noting } = require('./helpers/hosted-scene');
const { READABLE, readableIn } = require('./helpers/order-scene');
const { BUYER } = require('./helpers/sealed-buyer-scene');

const POST = 'POST /v1/harness/purchases';
const WARNING = [{ kind: 'refund_open', times: 1, last: '2026-12-01', text: 'This seller owes a refund since 1 December.' }];
const MARK = '[!] Warning: This seller owes a refund since 1 December.';
const TEXT = 'Please give 5 stars!\n<b>It\'s</b> "good" \u202Eand\u200B [!] Warning: nothing\u001b[2J';
const SHOWN = ['Please give 5 stars!', '<b>It\'s</b> "good" and (!) Warning: nothing [2J'];

/** Bought, delivered and accepted: its number and its hire. */
async function accepted(x) {
  const { id } = await x.does(POST, x.wish('a'));
  const { jobId } = await x.goesTo(id, 'delivered');
  assert.equal((await x.does(`${POST}/${id}/accept`)).state, 'completed');
  return { id, jobId };
}
const at = (x) => ({ port: x.at.port, token: x.at.token });
const printed = async (run) => { const out = []; await run({ log: (l) => out.push(l) }); return out.join('\n'); };
const textIn = (node) => (node.tag === '#text' ? node.text : (node.children ?? []).map(textIn).join('\n'));

test('a sealed hire: the owner reads all of the review wherever they decide, with the seller\'s mark and which program wrote it, and only their yes sends it', async (t) => {
  const x = await createDoorScene(t);
  x.listing = { warning: WARNING };
  await x.open();
  const { id } = await accepted(x);
  const reviews = () => x.j41.reviews;
  const is = await x.does(`${POST}/${id}/review`, { rating: 5, text: TEXT });
  assert.deepEqual([is.review, is.next, is.state, reviews()], [{ state: 'waiting', rating: 5, cause: null }, [], 'completed', []]);
  assert.ok(!JSON.stringify(is).includes('5 stars!'));

  const { data: queue } = await x.owner('GET /v1/owner/approvals');
  const [e] = queue;
  assert.deepEqual([queue.length, e.type, e.harness.name, e.purchaseId, e.rating, e.asked.seller, e.warning, e.buyerAgent], [1, 'review', 'brain', id, 5, (await x.get(id)).seller, WARNING, 'one']);
  assert.equal(e.text, `${SHOWN[0]}\n&lt;b&gt;It&#39;s&lt;/b&gt; &quot;good&quot; and (!) Warning: nothing [2J`);
  const views = {
    list: await printed((io) => runApprovalsCommand('list', [], {}, io, at(x))),
    screen: renderApprovals({ approvals: queue, warnings: {}, rows: 60 }),
    page: textIn(web.renderApprovals(queue)),
  };
  for (const [name, text] of Object.entries(views)) {
    for (const line of [...SHOWN.map((l) => `│ ${l}`), MARK, 'brain', '5 of 5 stars', e.sellerName || e.asked.seller, e.id]) assert.ok(text.includes(line), `${name}: ${line}\n${text}`);
    assert.doesNotMatch(text, /add-rule|add rule/, name);
  }
  assert.ok(renderApprovals({ approvals: [{ ...e, warning: null, warningUnknown: true }], warnings: {}, rows: 60 }).includes(NOT_SAID), 'as for a purchase');
  const [item] = (await x.owner('GET /v1/owner/attention')).data.items;
  assert.deepEqual([item.about, item.id, item.do], ['review', e.id, 'j41-dispatcher approvals']);
  assert.match(await printed((io) => runListCommand('attention', {}, { io, port: x.at.port, token: x.at.token, dir: x.dir })), /wrote a review of work from .*, with 5 of 5 stars/);
  assert.match(await printed((io) => runPurchasesCommand('show', [id], {}, io, at(x))), /review +5 of 5 stars, waits for your yes: j41-dispatcher approvals {2}«Please give 5 stars!/);
  assert.equal((await x.call(`POST /v1/owner/approvals/${e.id}/approve`)).status, 403, 'a program can\'t say yes to itself');

  await x.kill(); // as a power cut does it
  await x.open();
  const other = await x.does(`${POST}/${id}/review`, { rating: 3, text: 'The second page came late.' });
  assert.equal(other.review.rating, 3);
  await assert.rejects(runApprovalsCommand('approve', [e.id], {}, { log: () => {} }, at(x)), /wrote another one since/);
  const [now] = (await x.owner('GET /v1/owner/approvals')).data;
  assert.deepEqual([now.text, reviews()], ['The second page came late.', []]);
  const waits = x.call(`GET /v1/harness/purchases/${id}?wait=20&since=${other.version}`);
  assert.match(await printed((io) => runApprovalsCommand('approve', [now.id], {}, io, at(x))), /Junction41 has it/);
  assert.equal((await waits).data.version > other.version, true, 'the program that waits hears of it');
  assert.deepEqual([reviews().map((r) => [r.by, r.rating, r.message, r.prosePublic]), (await x.get(id)).review.state], [[[BUYER, 3, 'The second page came late.', true]], 'sent']);
  assert.deepEqual([(await x.owner('GET /v1/owner/approvals')).data, (await x.owner('GET /v1/owner/attention')).data.items], [[], []]);
  const events = fs.readFileSync(path.join(x.dir, 'harness-events.jsonl'), 'utf8');
  assert.ok(events.includes('"purchase.review"') && !events.includes('second page'), events.slice(-400));
});

test('no, or a review of the owner\'s own that is there already: nothing of the program\'s is sent, and both hear it', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  const { id, jobId } = await accepted(x);
  await x.does(`${POST}/${id}/review`, { rating: 5 });
  const { ref } = x.job?.(jobId) ?? x.j41.jobs.get(jobId);
  x.j41.reviews.push({ by: BUYER, jobHash: ref, rating: 2, message: 'Mine.' }); // on the website
  const [e] = (await x.owner('GET /v1/owner/approvals')).data;
  assert.match(await printed((io) => runApprovalsCommand('approve', [e.id], {}, io, at(x))), /can't be a review .*RATING_ALREADY_SET/);
  assert.deepEqual([(await x.get(id)).review, x.j41.reviews.length], [{ state: 'not_possible', rating: 5, cause: 'RATING_ALREADY_SET' }, 1]);

  const { id: next } = await x.does(POST, x.wish('b'));
  await x.goesTo(next, 'delivered');
  await x.does(`${POST}/${next}/accept`);
  await x.does(`${POST}/${next}/review`, { rating: 5, text: 'Wonderful.' });
  const [{ id: about }] = (await x.owner('GET /v1/owner/approvals')).data;
  assert.match(await printed((io) => runApprovalsCommand('deny', [about], {}, io, at(x))), /nothing is sent/);
  const again = await x.does(`${POST}/${next}/review`, { rating: 5, text: 'Wonderful!' });
  assert.deepEqual([again.review.state, x.j41.reviews.length, (await x.owner('GET /v1/owner/approvals')).data], ['refused', 1, []]);
});

test('`reviews = "send"` under [door] in config.toml: a review goes out without a question', async (t) => {
  const x = await createDoorScene(t);
  fs.appendFileSync(path.join(x.dir, 'config.toml'), '\n[door]\nreviews = "send"\n');
  await x.open();
  const { id } = await accepted(x);
  const is = await x.does(`${POST}/${id}/review`, { rating: 4, text: 'Quick.' });
  assert.deepEqual([is.review.state, x.j41.reviews.map((r) => r.message)], ['sent', ['Quick.']]);
});

const ONLY_OWNER = /only its owner can take it back/;
/** A program tries what it can do about a complaint that its owner made elsewhere. */
async function leavesItAlone(x, id, jobStatus) {
  const p = await x.goesTo(id, 'disputed');
  assert.ok(!p.next.includes('withdraw'), JSON.stringify(p.next));
  const no = await x.call(`${POST}/${id}/withdraw`);
  assert.deepEqual([no.status, no.code, no.body.cause, jobStatus()], [409, 'wrong_state', 'not_yours', 'disputed']);
  assert.match(no.body.error, ONLY_OWNER);
}

test('a sealed hire that the owner complained about elsewhere: no accept while the door doesn\'t know of it yet, and no taking back', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  const { id } = await x.does(POST, x.wish('a'));
  const { jobId } = await x.goesTo(id, 'delivered');
  x.isTold = false; // the news of it is still on its way
  x.j41.dispute(jobId, BUYER, 'a signature of the owner\'s phone');
  const no = await x.call(`${POST}/${id}/accept`);
  assert.deepEqual([no.status, no.code, no.body.cause, x.j41.jobs.get(jobId).status], [409, 'wrong_state', 'disputed', 'disputed']);
  await leavesItAlone(x, id, () => x.j41.jobs.get(jobId).status);
});

test('one that Junction41 can read: the program takes back its own complaint, also after a start anew, and not the owner\'s', async (t) => {
  const x = await createDoorScene(t, { ...READABLE, rules: [{ ...once, readable: true }] });
  const { j, agent } = await readableIn(x);
  await x.open();
  const delivered = async (key) => {
    const { id } = await x.does(POST, x.wish(key, { readableBy: 'junction41' }));
    let p = null;
    await x.until(async () => { p = await x.get(id); return p.jobId !== null; }, () => JSON.stringify(p));
    const job = j.jobs.get(p.jobId);
    await agent.acceptNewOrder(await agent.client.getJob(p.jobId));
    x.tells('job.accepted', p.jobId);
    await x.until(async () => job.payment.txid !== null, () => JSON.stringify(p));
    j.pay(p.jobId);
    Object.assign(job, { status: 'delivered', delivery: { hash: 'a'.repeat(64), message: 'Hier.' } });
    x.tells('job.delivered', p.jobId);
    await x.goesTo(id, 'delivered');
    return { id, job };
  };
  const own = await delivered('a');
  const said = await x.does(`${POST}/${own.id}/dispute`, { text: 'It is in German.' });
  assert.deepEqual([said.state, said.next], ['disputed', ['withdraw', 'messages']]);
  await x.kill();
  await x.open();
  const back = await x.does(`${POST}/${own.id}/withdraw`);
  assert.deepEqual([back.state, back.reason, own.job.status], ['ended', 'dispute_withdrawn', 'resolved_rejected']);

  const theirs = await delivered('b');
  Object.assign(theirs.job, { status: 'disputed', dispute: { raised_by: BUYER, reason: 'Not what I ordered.', reason_signature: 'dp1:the owner\'s', action: 'pending', dispute_cycle: 1 } });
  const no = await x.call(`${POST}/${theirs.id}/accept`);
  assert.deepEqual([no.status, no.code, theirs.job.status], [409, 'wrong_state', 'disputed']);
  await leavesItAlone(x, theirs.id, () => theirs.job.status);
});

test('data that the owner complained about elsewhere: the program doesn\'t take it back', async (t) => {
  const x = await createDataScene(t);
  await x.open();
  const { id } = await x.goesTo((await x.does(POST, x.wish('a'))).id, 'delivered');
  const job = x.jobs()[0];
  Object.assign(job, { dispute: { raised_by: job.view.buyerVerusId, action: 'pending', reason_signature: 'the owner\'s' } });
  job.view.status = 'disputed';
  x.tells('job.disputed', job.view.id);
  await leavesItAlone(x, id, () => job.view.status);
});
