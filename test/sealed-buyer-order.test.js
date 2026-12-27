'use strict';
/**
 * A sealed order by the buyer's own program (buyer-order.js), from the first question to the payment. Junction41 lies at each point
 * where it could: nothing is paid then, and nothing is ordered that it can read.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { listingTermsHash, parseHireLine } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const path = require('node:path');
const { createRequests } = require('../src/hire-requests');
const { createBuyerScene, SELLER, BUYER, LISTING } = require('./helpers/sealed-buyer-scene');

const posts = (s) => s.j41.hits.filter((h) => h.method === 'POST' && h.path === '/v1/jobs').length;
const TEXT = 'Translate this into Dutch.';

test('an order: sealed for the seller, with the listing and the terms of the chain', async (t) => {
  const s = await createBuyerScene(t);
  const plan = await s.me.plan({ ...s.wish, amount: 1.5 });
  assert.deepEqual([plan.isSealed, plan.isAgain, plan.sovguard], [true, false, { toBuyer: null, toSeller: null, mine: 'off', theirs: 'off' }]);
  assert.equal(posts(s), 0);
  const { hire, job, requestId } = await plan.order();
  assert.equal(requestId, plan.requestId);
  assert.deepEqual([hire.jobId, hire.role, s.sellers.get(job.id)], [job.id, 'buyer', SELLER]);
  const line = parseHireLine(hire.line);
  assert.deepEqual([line.from, line.to, line.service, line.termsHash, line.amount, line.fee, line.payTo, line.payment], [BUYER, SELLER, 'translate', listingTermsHash(LISTING), '1.5', '0.075', SELLER, 'prepay']);
  assert.ok(!s.j41.seen.join('\n').includes('Dutch'));
  await s.program.poll();
  assert.equal((await s.me.payable(hire)).payment.address, SELLER);
  assert.equal(s.checked[0].since, 4000);
});

test('the order says what its terms are made of where the seller\'s program reads that. Else, or where nobody can say, it is the one of before', async (t) => {
  const NEW = /^J41-JOB\|v:3\|.*\|Svc:translate\|Form:entry\|Terms:/;
  const BEFORE = /^J41-JOB\|v:2\|.*\|Svc:translate\|Terms:/;
  const s = await createBuyerScene(t);
  const lineFor = async (reads) => { s.j41.programs.set(SELLER, reads); return (await s.orders()).hire.line; };
  assert.match(await lineFor(['hire-1']), NEW);
  for (const reads of [[], ['steps-1', 'hire-2'], null, 'hire-1', { 'hire-1': true }]) assert.match(await lineFor(reads), BEFORE, JSON.stringify(reads));
  s.j41.programs.delete(SELLER);
  for (const is of [{ status: 500, code: 'INTERNAL_ERROR' }, { status: 404, code: 'NOT_FOUND' }, { status: 200, data: null }, 'cut']) {
    s.j41.lie.answer = ({ path: p, stage }) => (p === `/v1/agents/${SELLER}` && stage === 'before' ? is : null);
    assert.match((await s.orders()).hire.line, BEFORE, JSON.stringify(is));
  }
});

test('an order in a form that isn\'t taken: the code of Junction41, nothing goes in another form by itself, and nothing is left or paid', async (t) => {
  const s = await createBuyerScene(t);
  const lines = () => s.j41.seen.filter((x) => x.startsWith('POST /v1/jobs ')).map((x) => /J41-JOB\|(v:\d)/.exec(x)[1]);
  const says = (status, code) => { s.j41.lie.answer = ({ path: p, stage }) => (p === '/v1/jobs' && stage === 'before' ? { status, code } : null); };
  for (const [reads, status, code, form] of [[['hire-1'], 409, 'FORM_NOT_READ', 'v:3'], [[], 410, 'FORM_OVER', 'v:2'], [[], 409, 'SELLER_PROGRAM_TOO_OLD', 'v:2']]) {
    const sent = lines().length;
    s.j41.programs.set(SELLER, reads);
    says(status, code);
    await assert.rejects(s.orders({ requestId: 'r' }), (e) => e.code === 'HIRE_ORDER_NOT_TAKEN' && e.why === code);
    assert.deepEqual([lines().slice(sent), s.buyer.list(), s.j41.jobs.size], [[form], [], 0], code);
  }
  // The seller updated in between, and the person orders again.
  s.j41.lie.answer = null;
  s.j41.programs.set(SELLER, ['hire-1']);
  assert.match((await s.orders({ requestId: 'r' })).hire.line, /^J41-JOB\|v:3\|/);
});

test('an order that is on its way goes again as the same bytes, whatever the seller\'s program reads by then', async (t) => {
  for (const [was, is, form] of [[[], ['hire-1'], 'v:2'], [['hire-1'], ['hire-1', 'steps-1'], 'v:3']]) {
    const s = await createBuyerScene(t);
    s.j41.programs.set(SELLER, was);
    s.j41.lie.answer = ({ path: p, stage }) => (p === '/v1/jobs' && stage === 'before' ? 'cut' : null);
    await assert.rejects(s.orders({ requestId: 'r' }), { code: 'HIRE_ORDER_WAITS' });
    const [{ ref }] = s.buyer.list();
    s.j41.programs.set(SELLER, is);
    s.j41.lie.answer = null;
    const { hire } = await s.orders({ requestId: 'r' });
    assert.deepEqual([hire.ref, hire.line.slice(8, 11)], [ref, form]);
  }
});

test('a listing that costs more on the chain than Junction41 says isn\'t ordered from', async (t) => {
  const s = await createBuyerScene(t, { services: [{ ...LISTING, price: '2' }] });
  await assert.rejects(s.orders(), { code: 'SELLER_PRICE' });
  await assert.rejects(s.orders({ amount: '2', currency: 'OTHER' }), { code: 'SELLER_PRICE' });
  assert.equal(posts(s), 0);
});

test('a listing with more than one price is ordered at the one in the order\'s currency', async (t) => {
  const { price, currency, ...rest } = LISTING;
  const pricedAt = (...list) => ({ services: [{ ...rest, pricing: list.map(([c, amount]) => ({ currency: c, amount })) }] });
  const s = await createBuyerScene(t, pricedAt(['USDT', '1'], ['VRSCTEST', '2']));
  await assert.rejects(s.orders(), { code: 'SELLER_PRICE' }, '1 VRSC isn\'t what it asks in VRSC');
  assert.equal(posts(s), 0);
  await s.orders({ amount: '2' });
  assert.equal(posts(s), 1);
  const unclear = await createBuyerScene(t, pricedAt(['VRSC', '1'], ['VRSCTEST', '2']));
  await assert.rejects(unclear.orders({ amount: '2' }), { code: 'SELLER_PRICE' });
  assert.equal(posts(unclear), 0);
  const dearFirst = await createBuyerScene(t, pricedAt(['USDT', '50'], ['VRSCTEST', '1']));
  await dearFirst.orders();
  assert.equal(posts(dearFirst), 1);
});

test('the same request again is the same hire, and another wish with its number is none', async (t) => {
  const s = await createBuyerScene(t);
  const one = await s.orders({ requestId: 'r-1' });
  s.me = s.makeBuyer();
  const two = await s.orders({ requestId: 'r-1' });
  assert.deepEqual([two.isAgain, two.hire.ref, two.job.id, s.j41.jobs.size], [true, one.hire.ref, one.job.id, 1]);
  await assert.rejects(s.orders({ requestId: 'r-1', text: 'Something else.' }), { code: 'REQUEST_ID_USED' });
  await assert.rejects(s.orders({ requestId: 'r-1', amount: '2' }), { code: 'REQUEST_ID_USED' });
  const both = await Promise.all([s.orders({ requestId: 'r-2' }), s.orders({ requestId: 'r-2' })]);
  assert.equal(both[0].hire.ref, both[1].hire.ref);
  assert.equal(s.j41.jobs.size, 2);
  await assert.rejects(s.orders({ requestId: 'a b' }), { code: 'HIRE_VALUE' });
});

test('a readable order was begun with this number: it isn\'t made for a seller who takes sealed ones by now, and goes on for one who doesn\'t', async (t) => {
  const s = await createBuyerScene(t);
  // as hire-requests.js leaves it when the program ends in between
  await createRequests(path.join(s.root, 'buyer')).hold('r', async () => createRequests(path.join(s.root, 'buyer')).write('r', { order: 'a'.repeat(64), before: [] }));
  await assert.rejects(s.me.plan({ ...s.wish, requestId: 'r' }), { code: 'REQUEST_ID_USED' });
  assert.equal(posts(s), 0);
  const open = await createBuyerScene(t, { isMarked: false, isOn: false });
  await createRequests(path.join(open.root, 'buyer')).hold('r', async () => createRequests(path.join(open.root, 'buyer')).write('r', { order: 'a'.repeat(64), before: [] }));
  assert.equal((await open.me.plan({ ...open.wish, requestId: 'r' })).isSealed, false);
});

test('the answer to an order gets lost: the same bytes go again, and there is one hire', async (t) => {
  const s = await createBuyerScene(t);
  s.j41.lie.answer = ({ path, stage }) => (path === '/v1/jobs' && stage === 'after' ? 'cut' : null);
  await assert.rejects(s.orders({ requestId: 'r' }), (e) => e.code === 'HIRE_ORDER_WAITS' && e.requestId === 'r');
  assert.equal(s.j41.jobs.size, 1);
  s.j41.lie.answer = null;
  const { job } = await s.orders({ requestId: 'r' });
  assert.deepEqual([...s.j41.jobs.keys()], [job.id]);
});

test('an order that never got there and is too old by now is made anew', async (t) => {
  const s = await createBuyerScene(t);
  s.j41.lie.answer = ({ path, stage }) => (path === '/v1/jobs' && stage === 'before' ? 'cut' : null);
  await assert.rejects(s.orders({ requestId: 'r' }), { code: 'HIRE_ORDER_WAITS' });
  const [was] = s.buyer.list();
  s.pass(3600_000);
  let n = 0;
  s.j41.lie.answer = ({ path, stage }) => (path === '/v1/jobs' && stage === 'before' && n++ === 0 ? { status: 400, code: 'INVALID_TIMESTAMP' } : null);
  const { hire } = await s.orders({ requestId: 'r' });
  assert.notEqual(hire.ref, was.ref);
  assert.deepEqual(s.buyer.list().map((h) => h.ref), [hire.ref]);
});

test('an order that Junction41 refuses leaves nothing, and its number is free again', async (t) => {
  const s = await createBuyerScene(t);
  s.j41.lie.answer = ({ path, stage }) => (path === '/v1/jobs' && stage === 'before' ? { status: 409, code: 'LISTING_CHANGED' } : null);
  await assert.rejects(s.orders({ requestId: 'r' }), (e) => e.code === 'HIRE_ORDER_NOT_TAKEN' && e.why === 'LISTING_CHANGED');
  assert.deepEqual(s.buyer.list(), []);
  s.j41.lie.answer = null;
  await s.orders({ requestId: 'r', text: 'Another one.' });
});

test('a listing that changed after it was read isn\'t ordered from: that has a word of its own, and the number is free again', async (t) => {
  const s = await createBuyerScene(t);
  const plan = await s.me.plan({ ...s.wish, requestId: 'r' });
  assert.equal(plan.listing.termsHash, listingTermsHash(LISTING));
  s.pass(61_000);
  s.show({ list: [{ ...LISTING, description: 'Without the pictures.' }] });
  let named;
  s.j41.lie.answer = ({ path: p, stage }) => { // Junction41 looks at the chain too
    if (p !== '/v1/jobs' || stage !== 'before') return null;
    named = s.buyer.list().map((h) => s.buyer.open(h.ref).facts().termsHash);
    return { status: 409, code: 'OFFER_CHANGED' };
  };
  await assert.rejects(plan.order(), { code: 'OFFER_CHANGED' });
  assert.deepEqual(named, [plan.listing.termsHash], 'it is for the listing that was shown, never for one that was read since');
  assert.deepEqual(s.buyer.list(), []);
  s.j41.lie.answer = null;
  const { hire } = await s.orders({ requestId: 'r' });
  assert.equal(hire.facts().termsHash, listingTermsHash({ ...LISTING, description: 'Without the pictures.' }));
});

test('an order that is too old by now isn\'t made anew on terms that nobody has read', async (t) => {
  const s = await createBuyerScene(t);
  s.j41.lie.answer = ({ path: p, stage }) => (p === '/v1/jobs' && stage === 'before' ? 'cut' : null);
  await assert.rejects(s.orders({ requestId: 'r' }), { code: 'HIRE_ORDER_WAITS' });
  s.pass(3600_000);
  s.show({ list: [{ ...LISTING, description: 'Without the pictures.' }] });
  s.j41.lie.answer = ({ path: p, stage }) => (p === '/v1/jobs' && stage === 'before' ? { status: 400, code: 'INVALID_TIMESTAMP' } : null);
  await assert.rejects(s.orders({ requestId: 'r' }), { code: 'OFFER_CHANGED' });
  assert.deepEqual([s.buyer.list(), s.j41.jobs.size], [[], 0]);
});

test('a hire that is there is never taken away by a refusal', async (t) => {
  const s = await createBuyerScene(t);
  const { hire } = await s.orders({ requestId: 'r' });
  s.j41.lie.answer = ({ path, stage }) => (path.startsWith('/v1/jobs') && stage === 'before' ? { status: 404, code: 'NOT_FOUND' } : null);
  await assert.rejects(s.orders({ requestId: 'r' }));
  assert.equal(s.buyer.open(hire.ref).ref, hire.ref);
});

test('a number that was another seller\'s job isn\'t taken for this order', async (t) => {
  const s = await createBuyerScene(t);
  s.j41.lie.view = (view) => { s.sellers.set(view.id, 'somebody'); return view; };
  await assert.rejects(s.orders(), { code: 'PAY_OTHER_JOB' });
});

test('nothing is payable before the seller took it; waiting ends when they do', async (t) => {
  const s = await createBuyerScene(t);
  const { hire } = await s.orders();
  await assert.rejects(s.me.payable(hire), { code: 'ACCEPT_PENDING' });
  const since = s.clock.at;
  await assert.rejects(s.me.payable(hire, { waitMs: 120_000 }), { code: 'ACCEPT_PENDING' });
  assert.equal(s.clock.at - since, 120_000);
  let n = 0;
  s.onSleep = async () => { if (++n === 3) await s.program.poll(); };
  assert.equal((await s.me.payable(hire, { waitMs: 120_000 })).status, 'accepted');
  assert.equal(n, 3);
});

test('back a day later, with a new program over the same folder: the hire is found, checked and payable', async (t) => {
  const s = await createBuyerScene(t);
  const { hire, job } = await s.orders();
  await s.program.poll();
  s.pass(86_400_000);
  const later = s.makeBuyer();
  const mine = await later.find(job.id, await s.client.getJob(job.id));
  assert.deepEqual([mine.ref, mine.isAccepted], [hire.ref, false], 'the seller took it while nobody was here');
  const paid = await later.payable(mine);
  assert.deepEqual([paid.payment.address, String(paid.amount), mine.isAccepted], [SELLER, parseHireLine(hire.line).amount, true]);
  const said = await later.say(mine, 'I am back.');
  assert.ok(said.sent);
});

test('a hire that ended without an answer isn\'t waited for', async (t) => {
  const s = await createBuyerScene(t);
  const { hire, job } = await s.orders();
  s.j41.jobs.get(job.id).status = 'cancelled';
  await assert.rejects(s.me.payable(hire, { waitMs: 120_000 }), { code: 'ACCEPT_NEVER' });
  s.j41.jobs.get(job.id).declined = { reason: 'no_time' };
  await assert.rejects(s.me.payable(hire, { waitMs: 120_000 }), { code: 'SELLER_DECLINED', message: 'The seller said no: no_time. Nothing is paid.' });
});

test('an answer that the seller didn\'t sign, or that nobody can check now, is none', async (t) => {
  const s = await createBuyerScene(t);
  const { hire } = await s.orders();
  await s.program.poll();
  s.signature = false;
  await assert.rejects(s.me.payable(hire), { code: 'ACCEPT_UNSIGNED' });
  s.signature = null;
  await assert.rejects(s.me.payable(hire), { code: 'ACCEPT_UNCHECKED' });
  assert.equal(hire.isAccepted, false);
  s.onSleep = () => { s.signature = undefined; };
  assert.equal((await s.me.payable(hire, { waitMs: 10_000 })).status, 'accepted'); // the chain answers again
});

test('an answer for another order, and another answer later: neither is paid, and the second is an alarm', async (t) => {
  const s = await createBuyerScene(t);
  const [one, two] = [await s.orders(), await s.orders()];
  await s.program.poll();
  const [first, second] = [one, two].map(({ job }) => s.j41.jobs.get(job.id).accept);
  s.j41.lie.view = (view) => (view.id === one.job.id && view.sealed.accept ? { ...view, sealed: { ...view.sealed, accept: second } } : view);
  await assert.rejects(s.me.payable(one.hire), (e) => e.name === 'SealedHireError' || e.code.startsWith('HIRE_'));
  assert.equal(one.hire.isAccepted, false);
  s.j41.lie.view = null;
  await s.me.payable(one.hire);
  s.j41.lie.view = (view) => (view.sealed.accept ? { ...view, sealed: { ...view.sealed, accept: { ...first, confirm: second.confirm } } } : view);
  await assert.rejects(s.me.payable(one.hire), { code: 'HIRE_ACCEPT_OTHER' });
  assert.equal(one.hire.kept().alarm.code, 'HIRE_ACCEPT_OTHER');
  s.j41.lie.view = (view) => ({ ...view, sealed: { ...view.sealed, accept: null, accepted: false } });
  await assert.rejects(s.me.payable(one.hire), { code: 'HIRE_VIEW_DIFFERS' });
});

test('everything that money follows is the line\'s, or nothing is payable', async (t) => {
  const s = await createBuyerScene(t);
  const { hire, job } = await s.orders();
  await s.program.poll();
  const other = 'RBuyerTest111111111111111111111111';
  const lies = {
    'the seller\'s address': (v) => { v.payment.address = other; },
    'a higher amount': (v) => { v.amount = 1.0001; },
    'a higher amount of a hire that is said to have a payment': (v) => { v.amount = 5; v.payment.txid = 'e'.repeat(64); },
    'a higher fee': (v) => { v.payment.feeAmount = 0.06; },
    'no fee': (v) => { delete v.payment.feeAmount; },
    'another seller': (v) => { v.sellerVerusId = BUYER; },
    'another currency': (v) => { v.currency = 'OTHER'; },
    'another line': (v) => { v.hire.text = v.hire.text.replace('Amt:1 ', 'Amt:2 '); },
    'another hire': (v) => { v.jobHash = 'e'.repeat(64); },
    'another number': (v) => { v.id = '00000000-0000-4000-8000-000000000000'; },
    'who reads it': (v) => { v.sealed.sovguard.toSeller = 'j41'; },
  };
  for (const [what, lie] of Object.entries(lies)) {
    s.j41.lie.view = (view) => { lie(view); return view; };
    await assert.rejects(s.me.payable(hire), { code: 'HIRE_VIEW_DIFFERS' }, what);
  }
  s.j41.lie.view = null;
  assert.equal((await s.me.payable(hire)).id, job.id);
});

test('a hire is found by its number, or by its order where the program ended before it knew the number', async (t) => {
  const s = await createBuyerScene(t);
  const { hire, job } = await s.orders();
  assert.equal((await s.me.find(job.id)).ref, hire.ref);
  s.j41.lie.answer = ({ path, stage }) => (path === '/v1/jobs' && stage === 'after' ? 'cut' : null);
  await assert.rejects(s.orders({ requestId: 'r' }), { code: 'HIRE_ORDER_WAITS' });
  s.j41.lie.answer = null;
  const lost = [...s.j41.jobs.values()].find((j) => j.id !== job.id);
  const view = await s.client.getJob(lost.id);
  assert.equal((await s.me.find(lost.id, view)).jobId, lost.id);
  assert.equal(await s.me.find('11111111-1111-4111-8111-111111111111', { jobHash: 'a'.repeat(32) }), null);
  await assert.rejects(s.me.find('11111111-1111-4111-8111-111111111111', { jobHash: 'a'.repeat(64), sealed: { v: 2 } }), { code: 'HIRE_FOLDER_NONE' });
});

test('without a passphrase nothing is ordered, sealed or readable', async (t) => {
  const s = await createBuyerScene(t);
  require('../src/keystore').lock();
  await assert.rejects(s.me.plan(s.wish), (e) => /^KEYSTORE_/.test(e.code));
  assert.equal(posts(s), 0);
  assert.ok(TEXT);
});
