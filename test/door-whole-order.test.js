'use strict';
/** The local door orders with the whole line: it names the listing that was read, and what changed since then is the owner's to agree to. And a no to a rework. */
process.env.NODE_ENV = 'test';
process.env.J41_ALLOW_INSECURE = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readDisputeAnswerV1, readHireV1, readReworkYesV1, stepHash } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { listingTermsHash } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { createDataScene } = require('./helpers/door-data-scene');
const { createDoorScene, once } = require('./helpers/door-scene');
const { READABLE, readableIn } = require('./helpers/order-scene');
const { LISTING } = require('./helpers/sealed-cli-scene');
const { offerFacts } = require('./helpers/signed-hire');

const POST = 'POST /v1/harness/purchases';
async function scene(t, o = {}) {
  const x = await createDoorScene(t, { ...READABLE, rules: [{ ...once, readable: true }], ...o }); // else the owner is asked about each
  const { j, agent } = await readableIn(x);
  await x.open();
  return { x, j, agent, wish: (key, more) => x.wish(key, { readableBy: 'junction41', ...more }) };
}
/** The listing becomes another one when the door asks for it the `n`th time. */
function changesAt(j, n, change) {
  let times = 0;
  j.front = async ({ at }) => { if (at === 'GET /v1/services/svc-1/order' && ++times === n) Object.assign(j.entry, change); };
}
/** A dispute that the seller answers with a rework for this much. */
async function offers({ x, j, agent }, { id, jobId }, cost) {
  await agent.respondToDispute(jobId, { action: 'rework', reworkCost: cost, message: 'I do it again.' });
  x.tells('job.dispute.responded', jobId);
  let [p, ask] = [null, null];
  await x.until(async () => { p = await x.get(id); ask = p.asks.find((a) => a.what === 'rework' && Number(a.amount) === cost); return Boolean(ask); }, () => JSON.stringify([p, j.jobs.get(jobId).dispute]));
  return ask.askId;
}

test('a purchase that Junction41 can read: the line names the listing; a no to a rework reaches the seller, and the yes to the next one names that one', async (t) => {
  const s = await scene(t);
  const { x, j, agent, wish } = s;
  const { id } = await x.does(POST, wish('a'));
  let p = null;
  await x.until(async () => { p = await x.get(id); return p.jobId !== null; }, () => JSON.stringify(p));
  assert.equal(readHireV1(j.took[0][1].line).termsHash, listingTermsHash(j.entry));
  await agent.acceptNewOrder(await agent.client.getJob(p.jobId));
  x.tells('job.accepted', p.jobId);
  await x.until(async () => j.jobs.get(p.jobId).payment.txid !== null, () => JSON.stringify(p));
  j.pay(p.jobId);
  Object.assign(j.jobs.get(p.jobId), { status: 'delivered', delivery: { hash: 'a'.repeat(64), message: 'Hier.' } });
  x.tells('job.delivered', p.jobId);
  await x.goesTo(id, 'delivered');
  await x.does(`${POST}/${id}/dispute`, { text: 'It is in German.' });

  const first = await offers(s, p, 0.5);
  await x.does(`${POST}/${id}/answer`, { askId: first, yes: false });
  assert.deepEqual([j.jobs.get(p.jobId).declined, j.jobs.get(p.jobId).status, j.jobs.get(p.jobId).dispute.action], [1, 'disputed', 'pending']);
  const second = await offers(s, p, 0.25);
  x.block();
  await x.does(`${POST}/${id}/answer`, { askId: second, yes: true });
  await x.until(async () => j.jobs.get(p.jobId).status === 'rework', () => JSON.stringify(j.jobs.get(p.jobId)));
  const answers = j.took.filter(([at]) => at === 'dispute/respond').map(([, b]) => b.text);
  const yes = readReworkYesV1(j.took.find(([at]) => at === 'dispute/rework-accept')[1].text);
  assert.deepEqual([yes.line, yes.amount, readDisputeAnswerV1(answers[1]).amount], [stepHash(answers[1]), '0.25', '0.25']);

  // Its time for that is over, and nothing came: the program can complain anew, and not before.
  const is = async (what) => { await x.until(async () => { p = await x.get(id); return what(p); }, () => JSON.stringify([p, j.jobs.get(p.jobId)])); return p; };
  x.tells('job.rework_accepted', p.jobId);
  await is((q) => q.state === 'working' && q.disputeFrom);
  assert.deepEqual(p.next, ['messages']);
  const early = await x.call(`${POST}/${id}/dispute`, { text: 'Where is it?' });
  assert.deepEqual([early.code, early.body.disputeFrom], ['wrong_state', p.disputeFrom]);
  j.late(p.jobId);
  x.tells('hire.message', p.jobId);
  await is((q) => q.reason === 'work_late');
  assert.deepEqual([p.state, p.next], ['working', ['messages', 'dispute']]);
  const anew = await x.does(`${POST}/${id}/dispute`, { text: 'Nothing came.' });
  assert.deepEqual([anew.state, j.jobs.get(p.jobId).dispute.dispute_cycle, j.jobs.get(p.jobId).dispute.outcome], ['disputed', 2, 'work_missing']);
});

test('a purchase that Junction41 can read, and the seller complained first: the program\'s own complaint takes the place of theirs', async (t) => {
  const { x, j, agent, wish } = await scene(t);
  const { id } = await x.does(POST, wish('a'));
  let p = null;
  await x.until(async () => { p = await x.get(id); return p.jobId !== null; }, () => JSON.stringify(p));
  await agent.acceptNewOrder(await agent.client.getJob(p.jobId));
  x.tells('job.accepted', p.jobId);
  const job = j.jobs.get(p.jobId);
  await x.until(async () => job.payment.txid !== null, () => JSON.stringify(p));
  j.pay(p.jobId);
  Object.assign(job, { status: 'disputed', dispute: { id: 'd-1', job_id: p.jobId, raised_by: x.SELLER, reason: 'They never answer.', action: 'pending', dispute_cycle: 1 } });
  x.tells('job.disputed', p.jobId);
  const theirs = await x.goesTo(id, 'disputed');
  assert.deepEqual([theirs.reason, theirs.next], ['seller_complained', ['dispute', 'messages']]);
  assert.deepEqual([(await x.call(`${POST}/${id}/withdraw`)).code, job.status], ['wrong_state', 'disputed']);
  // They offer the work again on it: a yes or a no, or a complaint of the program's own.
  Object.assign(job.dispute, { action: 'rework', rework_cost: 0.25 });
  x.tells('job.dispute.responded', p.jobId);
  const offered = await x.goesTo(id, 'needs_answer');
  assert.deepEqual([offered.next, 'isTheirs' in offered.asks[0]], [['answer', 'dispute', 'messages'], false]);
  const own = await x.does(`${POST}/${id}/dispute`, { text: 'It is in German.' });
  assert.deepEqual([own.state, own.reason, own.next, job.dispute.reason], ['disputed', null, ['withdraw', 'messages'], 'It is in German.']);
});

/** The listing changes between the order and what was read before it. `isByRule`: a rule had allowed this purchase, and else its owner did. */
async function asksAgain(t, isByRule) {
  const { x, j, wish } = await scene(t, isByRule ? {} : { rules: [] });
  changesAt(j, isByRule ? 2 : 3, { description: 'Without the pictures.' });
  const { id } = await x.does(POST, wish('a'));
  if (!isByRule) await x.owner(`POST /v1/owner/approvals/${id}/approve`);
  let p = null;
  await x.until(async () => { p = await x.get(id); return p.reason === 'offer_changed' || p.jobId !== null; }, () => JSON.stringify(p));
  assert.deepEqual([p.state, p.changes, p.jobId, j.jobs.size, x.broadcasts.length], ['pending_approval', [{ what: 'description', before: LISTING.description, now: 'Without the pictures.' }], null, 0, 0]);
  const [e] = (await x.owner('GET /v1/owner/approvals')).data;
  assert.deepEqual([e.queueReason, e.changes], ['offer_changed', [`description: ${LISTING.description} → Without the pictures.`]]);
  await x.owner(`POST /v1/owner/approvals/${id}/approve`);
  await x.until(async () => { p = await x.get(id); return p.jobId !== null; }, () => JSON.stringify(p));
  assert.deepEqual([j.jobs.size, readHireV1(j.took[0][1].line).termsHash, p.changes], [1, listingTermsHash(j.entry), undefined]);
}
test('a rule allows it, and the listing says something else by the time of the order: the owner is asked, with what changed', (t) => asksAgain(t, true));
test('the owner said yes, and the listing says something else by the time of the order: they are asked again, with what changed', (t) => asksAgain(t, false));

test('the same with a hire that Junction41 can\'t read, whose listing comes from the chain', async (t) => {
  const x = await createDoorScene(t, { rules: [] });
  await x.open();
  const { id } = await x.does(POST, x.wish('a'));
  x.s.pass(61_000);
  x.s.show({ list: [{ ...LISTING, description: 'Without the pictures.' }] });
  await x.owner(`POST /v1/owner/approvals/${id}/approve`);
  let p = null;
  await x.until(async () => { p = await x.get(id); return p.reason === 'offer_changed'; }, () => JSON.stringify(p));
  assert.deepEqual([p.state, p.changes.map((c) => c.what), x.j41.jobs.size, x.broadcasts.length], ['pending_approval', ['description'], 0, 0]);
  await x.owner(`POST /v1/owner/approvals/${id}/deny`);
  assert.deepEqual([(await x.get(id)).state, x.j41.jobs.size], ['refused', 0]);
});

test('an order in a form that isn\'t taken: refused with what Junction41 said, sent once, and nothing is paid', async (t) => {
  const x = await createDoorScene(t, { rules: [once] });
  await x.open();
  const orders = () => x.j41.seen.filter((s) => s.startsWith('POST /v1/jobs ')).length;
  for (const [key, status, code, reason] of [['a', 409, 'FORM_NOT_READ', 'invalid_request'], ['b', 410, 'FORM_OVER', 'error'], ['c', 409, 'SELLER_PROGRAM_TOO_OLD', 'seller_unavailable']]) {
    const before = orders();
    x.j41.lie.answer = ({ path, stage }) => (path === '/v1/jobs' && stage === 'before' ? { status, code } : null);
    const p = await x.goesTo((await x.does(POST, x.wish(key))).id, 'refused');
    assert.deepEqual([p.reason, p.cause, p.spent, orders() - before, x.j41.jobs.size, x.broadcasts.length], [reason, code, '0.00000000', 1, 0, 0], JSON.stringify(p));
  }
});

test('data: the order names the listing, and another listing asks the owner first', async (t) => {
  const x = await createDataScene(t);
  x.j41.reads = ['hire-1', 'steps-1'];
  await x.open();
  const done = await x.goesTo((await x.does(POST, x.wish('a'))).id, 'delivered');
  const line = readHireV1(x.jobs()[0].view.sale.hire.text);
  assert.deepEqual([line.saleTermsHash, line.termsHash, x.sent()], [x.jobs()[0].view.datasetTerms.hash, listingTermsHash(x.j41.listing), 1], JSON.stringify(done));
  let isDone = false;
  x.j41.before = async (what) => { if (what === 'number' && !isDone) { isDone = true; x.j41.listing = { ...x.j41.listing, description: 'Fresh every day.' }; } };
  const { id } = await x.does(POST, x.wish('b'));
  const p = await x.goesTo(id, 'pending_approval');
  assert.deepEqual([p.reason, p.changes, x.jobs().length, x.sent()], ['offer_changed', [{ what: 'description', before: 'Datasets by the row.', now: 'Fresh every day.' }], 1, 1]);
  await x.owner(`POST /v1/owner/approvals/${id}/approve`);
  await x.goesTo(id, 'delivered');
  assert.deepEqual([x.jobs().length, x.sent()], [2, 2]);
});

test('a seller who has moved to offers: the program reads the seller\'s own terms with the price, readable and sealed, and the order names the offer', async (t) => {
  const offer = { v: 1, id: 'translate', name: 'Translation', status: 'active', price: [{ currency: 'VRSCTEST', amount: '1' }], sovguard: 'none', agent: { length: '60m' }, terms: { refundPercent: 0, complainHours: 48 } };
  const { x, j, wish } = await scene(t);
  j.offer = offer;
  const { terms } = await x.does(`${POST}/price`, wish('a'));
  assert.deepEqual([terms.givesNothingBack, terms.refundPercent, terms.complainMinutes, terms.sellerSays, terms.lines[0], terms.lines.at(-1)], [true, 0, 2880, null, 'No money back, even if nothing is delivered.', 'Junction41\'s fee doesn\'t come back.']);
  const { id } = await x.does(POST, wish('b'));
  let p = null;
  await x.until(async () => { p = await x.get(id); return p.jobId !== null; }, () => JSON.stringify(p));
  const { service, form, termsHash } = readHireV1(j.took[0][1].line);
  assert.deepEqual({ service, form, termsHash }, (({ value, ...is }) => is)(offerFacts(offer)));

  const sealed = await createDoorScene(t);
  sealed.listing = { name: 'Translation', offer: { id: 'translate' } };
  sealed.s.show({ list: [offer] });
  await sealed.open();
  const price = await sealed.does(`${POST}/price`, sealed.wish('a'));
  assert.deepEqual([price.sealed, price.terms.givesNothingBack], [true, true], JSON.stringify(price));
});
