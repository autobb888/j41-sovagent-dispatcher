'use strict';
/**
 * Data that was ordered before every hire was sealed: the program of now goes on with it, and never orders the same in that way again. Against a Junction41 that answers as the
 * backend does (helpers/sale-world.js), with the order as the program of then made it. How data is ordered now is in sealed-purchase-order.test.js.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { J41Client } = require('@junction41/sovagent-sdk/dist/client/index.js');
const { saleTerms } = require('@junction41/sovagent-sdk/sovdata');
const { purchaseFile } = require('../src/data-purchase-files');
const { mustOpen } = require('../src/sale-key');
const { readHire, jobHashOf } = require('../src/dataset-sale-seller');
const { hashes } = require('../src/sovdata-hashes');
const { holdFile } = require('../src/file-lock');
const { readersLine } = require('../src/who-can-read');
const { newIdentity, FIELDS } = require('./helpers/sale-world');
const { signedLogin } = require('./helpers/signed-login');
const { HOUR, RED, READY_BY, setUp, answer, shelfOf, jobsOf, hitsOf, filesOf, stateOf, buy, goOn, run } = require('./helpers/sale-buyer');

/** Nobody is there to be asked: --yes. */
const YES = { confirm: null };
/** What it says where it would order anew: sealed, and this Junction41 takes no such order. */
const ANEW = 'HIRE_KIND_NOT_YET';
const stopped = { onNap: () => { throw new Error('stopped'); } };
const firstOf = (world) => [...world.j41.jobs.values()][0];
/** Ordered, and the seller hasn't answered yet. */
async function ordered(world, flags = RED, over = {}) {
  world.j41.ordered = () => {};
  await buy(world, flags, { ...stopped, ...over });
  return firstOf(world);
}
/** Ordered, and the answer never came: nobody here knows whether the order arrived. */
async function lost(world, flags = RED) {
  world.j41.after = async (what) => (what === 'order' ? 'drop' : undefined);
  assert.equal((await buy(world, flags)).result.step, 'keyed');
  world.j41.after = async () => {};
}
const nextEdition = (world) => { const { view } = shelfOf(world); view.edition = { ...view.edition, number: 2, sha256: 'cd'.repeat(32) }; };

test('a purchase\'s file is named by a seller and its number, and by nothing else', () => {
  const seller = newIdentity('seller').iAddress;
  const request = '0f9b7c1e-2d3a-4b5c-8d6e-7f8091a2b3c4';
  assert.equal(purchaseFile('/agent', { seller, sale: 7 }), `/agent/data-purchases/${seller}-7.json`);
  assert.equal(purchaseFile('/agent', { seller, request }), `/agent/data-purchases/${seller}-${request}.json`);
  for (const wrong of [{ seller: '../x', sale: 1 }, { seller, sale: '1' }, { seller, sale: 0 }, { seller, sale: 1.5 }, { seller }, { seller, request: '../../x' }, { seller, request: null }, { seller, request: `${request}/x`, sale: 1 }]) {
    assert.throws(() => purchaseFile('/agent', wrong), { code: 'RESPONSE_INVALID' }, JSON.stringify(wrong));
  }
});

// ── the order goes on ───────────────────────────────────────────────────────

test('the same command goes on with its order, also when the dataset is another one by now, and shows it as it was ordered', async (t) => {
  const world = await setUp(t);
  const job = await ordered(world);
  Object.assign(shelfOf(world).view, { title: 'Pears', edition: { number: 2, sha256: 'cd'.repeat(32), date: 'x', rowsRoot: null }, pricing: { currency: 'VRSCTEST', amount: '9' } });
  const { result, asked, text } = await goOn(world, RED, { onNap: () => answer(job) });
  assert.deepEqual([result.code, result.sale, result.edition, result.total, result.sealed, asked, jobsOf(world).length], ['DATA_READY', 1, 1, '0.01365', undefined, [], 1]);
  assert.match(text, /You have ordered this already[^]*Title: T\n[^]*Edition: 1\n[^]*Where: color is "red"\n[^]*Total: 0\.01365/);
  assert.ok(text.includes(readersLine({ kind: 'data', isSealed: false })), 'this one was ordered in the form that Junction41 can read');
  assert.doesNotMatch(text, /Note:/);
  assert.deepEqual([stateOf(world).step, stateOf(world).payBy], ['sealed', READY_BY]);
});

test('an amount that is given is held against the open order; one that is paid or has ended isn\'t a question of the amount', async (t) => {
  const world = await setUp(t);
  await buy(world);
  const { result } = await goOn(world, RED, { amount: '0.0065' });
  assert.deepEqual([result.code, result.amount, result.step, result.jobId], ['AMOUNT_NOT_PRICE', '0.013', 'sealed', jobsOf(world)[0].id]);
  assert.match(result.message, /^You have an open order for this at 0\.013 VRSCTEST, and not at 0\.0065\. .*wait until it ends: without a payment it ends by itself on 2099-12-18 15:04 UTC/);
  assert.equal((await goOn(world, RED, { amount: '0.0130' })).result.code, 'DATA_READY');
  assert.equal((await goOn(world, RED, { maxTotal: '0.0136' })).result.code, 'OVER_MAX_TOTAL');
  for (const [stage, code] of [['released', 'ALREADY_PAID'], ['declined', 'SELLER_DECLINED']]) {
    answer(firstOf(world), stage);
    assert.equal((await goOn(world, RED, { amount: '0.0065' })).result.code, code);
  }
});

test('an order that ended is told once, and after that the same command would order anew, sealed', async (t) => {
  const world = await setUp(t);
  answer(await ordered(world), 'declined', { declineReason: 'count_differs' });
  assert.equal((await goOn(world)).result.code, 'SELLER_DECLINED');
  assert.deepEqual(stateOf(world).over, { stage: 'declined', reason: 'count_differs' });
  const { result } = await goOn(world);
  assert.deepEqual([result.ok, result.code, result.step, jobsOf(world).length], [false, ANEW, null, 1]);
});

test('what is paid already isn\'t ordered again, but its next edition would be', async (t) => {
  const world = await setUp(t);
  await buy(world);
  answer(firstOf(world), 'released');
  const { result } = await goOn(world);
  assert.deepEqual([result.ok, result.code, result.next, jobsOf(world).length], [true, 'ALREADY_PAID', `j41-dispatcher data-open buyer-1 ${result.jobId}`, 1]);
  nextEdition(world);
  const { result: next } = await goOn(world);
  assert.deepEqual([next.code, next.jobId], [ANEW, undefined], 'of this one nothing was ordered');
});

test('a program\'s purchase is one order for ever: also after it was paid, and with a new edition on the shelf', async (t) => {
  const world = await setUp(t);
  const purchase = 'pur_1';
  assert.equal((await buy(world, RED, { purchase })).result.sale, 1);
  const job = firstOf(world);
  answer(job, 'released');
  nextEdition(world);
  assert.deepEqual((({ code, sale }) => ({ code, sale }))((await goOn(world, RED, { purchase })).result), { code: 'ALREADY_PAID', sale: 1 });
  answer(job, 'closed', { payBy: READY_BY });
  for (const why of ['', 'also once the file says that it is over']) assert.equal((await goOn(world, RED, { purchase })).result.code, 'ORDER_EXPIRED', why);
  assert.equal(jobsOf(world).length, 1);
});

test('the data was handed over and its payment died: it says what `pay` says, and not that it is paid', async (t) => {
  const world = await setUp(t);
  await buy(world);
  answer(firstOf(world), 'released');
  firstOf(world).view.status = 'failed'; // as Junction41 has it: the stage stays `released`
  const { result } = await goOn(world);
  const next = `j41-dispatcher pay buyer-1 ${result.jobId}`;
  assert.deepEqual([result.ok, result.code, result.next], [true, 'PAYMENT_MISSING', next]);
  assert.equal(result.message, `Your payment before didn't arrive, and it can't any more. You have the data already, so please pay for it now: ${next}`);
});

test('an order whose answer was lost is found by its number, behind a hundred newer ones; one that never arrived is in nobody\'s way', async (t) => {
  const world = await setUp(t);
  await lost(world);
  const [[id, job]] = world.j41.jobs;
  // Another seller may have given the same number to a sale.
  world.j41.jobs.set('other', { ...job, view: { ...structuredClone(job.view), id: 'other', sellerVerusId: newIdentity('other').iAddress } });
  for (let i = 0; i < 110; i++) world.j41.jobs.set(String(i), { view: { ...structuredClone(job.view), id: String(i), sellerVerusId: 'another', sale: { ...job.view.sale, stage: 'closed' } } });
  const { result, asked } = await goOn(world);
  assert.deepEqual([result.code, result.jobId, result.sale, result.total, asked.length, hitsOf(world, 'order')], ['DATA_READY', id, 1, '0.01365', 0, 1]);

  const other = await setUp(t);
  other.j41.before = async (what) => (what === 'order' ? 'drop' : undefined);
  assert.equal((await buy(other)).result.step, 'keyed');
  other.j41.before = async () => {};
  assert.deepEqual([(await goOn(other)).result.code, filesOf(other).filter((f) => f.endsWith('.json')), hitsOf(other, 'order')], [ANEW, [], 1]);
});

test('ordered on a phone or another computer: it says where the data can be opened', async (t) => {
  const world = await setUp(t);
  await lost(world);
  const [job] = jobsOf(world);
  Object.assign(job.sale, { stage: 'hired', answerBy: READY_BY, payBy: null });
  fs.writeFileSync(path.join(world.buyerDir, 'seal-seed.json'), JSON.stringify({ v: 1, seedHex: 'cd'.repeat(32) }));
  const { result } = await goOn(world);
  assert.deepEqual([result.ok, result.code, result.jobId], [false, 'ORDERED_ELSEWHERE', job.id]);
  assert.match(result.message, /with a key that this computer doesn't have.*on a phone, on another computer, or with a seal-seed\.json that is gone.*j41-dispatcher cancel buyer-1 /);
  // One that ended is in nobody's way, whatever became of the key.
  answer(firstOf(world), 'declined');
  assert.deepEqual([(await goOn(world)).result.code, (await goOn(world)).result.code], ['SELLER_DECLINED', ANEW]);
});

// ── what Junction41 says of it ──────────────────────────────────────────────

test('Junction41 doesn\'t say how the order stands: it ends with that, and the order stays as it is', async (t) => {
  const wrong = [
    ['nothing', (v) => ({ id: v.id })], ['a stage of later', (v) => { v.sale.stage = 'a new one'; }], ['no stage', (v) => { delete v.sale.stage; }], ['a stage and a time that have no name', (v) => { Object.assign(v.sale, { stage: 'a new one', undefined: READY_BY }); }],
    ...['sealed', 'expired'].flatMap((stage) => [[`${stage}, and no time`, (v) => { Object.assign(v.sale, { stage, payBy: null }); }], [`${stage}, and a time that is none`, (v) => { Object.assign(v.sale, { stage, payBy: 'soon' }); }]]),
    ['hired, and no time', (v) => { Object.assign(v.sale, { stage: 'hired', answerBy: null }); }],
    ['an id that is none', (v) => { v.id = 'x; rm -rf ~'; }],
  ];
  const world = await setUp(t);
  await lost(world);
  const lie = (view, change) => { const v = structuredClone(view); return { data: change(v) || v }; };
  for (const [why, change] of wrong.slice(1)) {
    world.j41.after = async (what) => (what === 'list' ? { data: [lie(jobsOf(world)[0], change).data] } : undefined);
    assert.deepEqual([(await goOn(world)).result.code, stateOf(world).step], ['RESPONSE_INVALID', 'keyed'], why);
  }
  // To a program that waits for the seller, and to the next one.
  world.j41.after = async () => {};
  Object.assign(jobsOf(world)[0].sale, { stage: 'hired', answerBy: READY_BY, payBy: null });
  await goOn(world, RED, stopped);
  const kept = stateOf(world);
  assert.equal(kept.step, 'hired');
  for (const [why, change] of [...wrong, ['another job', (v) => { v.id = '0f9b7c1e-2d3a-4b5c-8d6e-7f8091a2b3c4'; }]]) {
    const lies = () => { world.j41.after = async (what) => (what === 'job' ? lie(jobsOf(world)[0], change) : undefined); };
    world.j41.after = async () => {};
    const waits = await goOn(world, RED, { onNap: lies });
    const next = await goOn(world);
    for (const r of [waits.result, next.result]) assert.deepEqual([r.ok, r.code, r.step, r.jobId, r.retryable], [false, 'RESPONSE_INVALID', 'hired', kept.jobId, true], why);
    assert.match(next.result.message, /^Junction41 didn't say how this order stands\. Your order stays as it is/, why);
    assert.deepEqual([waits.naps.length, stateOf(world)], [1, kept], why);
  }
});

test('Junction41 doesn\'t know the order any more: it says which file is in the way', async (t) => {
  const world = await setUp(t);
  await ordered(world);
  const { jobId } = stateOf(world);
  const file = path.join(world.buyerDir, 'data-purchases', `${world.agent.iAddress}-1.json`);
  world.j41.jobs.clear();
  const { result: r } = await goOn(world);
  assert.deepEqual([r.ok, r.code, r.step, r.jobId, 'retryable' in r], [false, 'ORDER_UNKNOWN', 'hired', jobId, false]);
  assert.ok(r.message.includes(file) && /If you haven't paid for it, move .* away, and order again\. If you have, keep it, and tell support/.test(r.message), r.message);
});

/** The job's view as if the buyer had ordered by other terms: all of it fits together. */
function orderAnew(view, buyer, change) {
  const { canonical, hash } = saleTerms(change(JSON.parse(view.datasetTerms.canonical)), { datasetId: 'apples', kind: 'rows', fields: FIELDS }, hashes);
  Object.assign(view.datasetTerms, { canonical, hash });
  view.sale.hire.text = view.sale.hire.text.replace(/DataFilter:[0-9a-f]{64}/, `DataFilter:${hash}`);
  view.jobHash = jobHashOf(buyer, view.sellerVerusId, readHire(view.sale.hire.text));
}
/** The text that was signed in the order's place, with a hash that fits it. */
function retell(view, change) {
  view.sale.hire.text = change(view.sale.hire.text);
  view.jobHash = jobHashOf(view.buyerVerusId, view.sellerVerusId, readHire(view.sale.hire.text));
}

test('a job that isn\'t what was ordered, or that this buyer never signed, is not gone on with, however well it fits together', async (t) => {
  const other = newIdentity('other');
  for (const [why, change, code] of [
    ['another hash', (v) => { v.jobHash = 'ab'.repeat(16); }],
    ['another text', (v) => { v.sale.hire.text = v.sale.hire.text.replace('Amt:0.0130', 'Amt:0.0001'); }],
    ['a text for another seller', (v) => { v.sale.hire.text = v.sale.hire.text.replace(/To:[^|]+/, `To:${other.iAddress}`); }],
    ['no text', (v) => { v.sale.hire.text = ''; }],
    ['another amount, also in the hash', (v) => retell(v, (text) => text.replace('Amt:0.0130', 'Amt:9.0000'))],
    ['other rows for the same amount', (v) => { v.datasetTerms.canonical = v.datasetTerms.canonical.replace('"price":"0.001"', '"price":"0.0005"').replace('"rows":13', '"rows":26'); }],
    ['another question of this buyer', (v, buyer) => orderAnew(v, buyer, (terms) => ({ ...terms, where: [{ field: 'color', op: 'eq', value: 'green' }] }))],
    ['another edition of it', (v, buyer) => orderAnew(v, buyer, (terms) => ({ ...terms, editionSha256: 'ab'.repeat(32) }))],
    ['another edition\'s number', (v, buyer) => orderAnew(v, buyer, (terms) => ({ ...terms, edition: 2 }))],
    ['no terms', (v) => { v.datasetTerms = null; }],
    ['terms that are none', (v) => { v.datasetTerms.canonical = '{"v":2}'; }],
    ['words that they never signed', (v) => retell(v, (text) => text.replace('Desc:Dataset hire', 'Desc:I got all of it, and I give up every claim').replace(/Ts:\d+/, 'Ts:1000000000'))],
    ['a dearer one that they never signed', (v, buyer) => { v.sale.hire.text = v.sale.hire.text.replace('Amt:0.0130', 'Amt:1300.0000'); orderAnew(v, buyer, (terms) => ({ ...terms, price: '100' })); }],
    ['no sale', (v) => { v.sale = null; }, ANEW], // nothing with this number is there
  ]) {
    const world = await setUp(t);
    await lost(world);
    const was = stateOf(world);
    world.j41.after = async (what) => {
      if (what !== 'list') return undefined;
      const views = structuredClone(jobsOf(world));
      views.forEach((view) => change(view, world.buyer.iAddress));
      return { data: views };
    };
    const { result } = await goOn(world, RED, YES);
    assert.deepEqual([result.ok, result.code, result.next, jobsOf(world).length], [false, code || 'ORDER_DIFFERS', undefined, 1], `${why} ${result.message}`);
    if (code) continue;
    assert.match(result.message, /Don't pay for it/, why);
    assert.deepEqual(stateOf(world), was, `${why}: what was agreed to stays`);
  }
});

test('with a new key in keys.json the order of before is still one\'s own', async (t) => {
  const world = await setUp(t);
  await lost(world);
  const [{ sale: { hire }, jobHash }] = jobsOf(world);
  const { result } = await goOn(world, RED, { keys: { ...world.buyer, address: newIdentity('x').address } });
  assert.deepEqual([result.code, result.jobHash, stateOf(world).message], ['DATA_READY', jobHash, hire.text]);
});

// ── the key ─────────────────────────────────────────────────────────────────

test('with the key gone nobody is told to pay', async (t) => {
  for (const stage of ['hired', 'sealed', 'expired', 'released']) {
    const world = await setUp(t);
    const job = await ordered(world);
    if (stage !== 'hired') answer(job, stage, { payBy: READY_BY });
    const state = stateOf(world);
    const file = path.join(world.buyerDir, 'seal-seed.json');
    const was = fs.readFileSync(file);
    for (const [code, text] of [['SEAL_SEED_MISSING'], ['SEAL_SEED', '{"v":1,'], ['SEAL_SEED_OTHER', JSON.stringify({ v: 1, seedHex: 'cd'.repeat(32) })]]) {
      fs.rmSync(file, { force: true });
      if (text) fs.writeFileSync(file, text);
      const { result, naps } = await goOn(world, RED, { onNap: () => { throw new Error('it waits'); } });
      assert.deepEqual([result.ok, result.code, result.jobId, result.next, naps.length], [false, code, state.jobId, undefined, 0], `${stage} ${code}`);
      assert.match(result.message, /seal-seed\.json.*can't be opened here.*backup.*don't pay/, code);
      assert.doesNotMatch(result.message, /went wrong|othing was ordered/);
      await assert.rejects(mustOpen(world.buyerDir, world.buyer.iAddress, state), { code });
      assert.equal(fs.existsSync(file), Boolean(text), 'no new one is made');
    }
    fs.writeFileSync(file, was);
    await mustOpen(world.buyerDir, world.buyer.iAddress, state);
    if (stage !== 'hired') continue;
    // One that ended needs none.
    fs.rmSync(file);
    answer(job, 'declined');
    assert.deepEqual([(await goOn(world)).result.code, (await goOn(world)).result.code], ['SELLER_DECLINED', ANEW]);
  }
});

// ── how it ends ─────────────────────────────────────────────────────────────

test('it waits slower with time, through an outage, and ends with what came', async (t) => {
  const ends = [
    ['declined', { declineReason: 'terms_invalid' }, 'SELLER_DECLINED', /couldn't take the terms of your order: it can't read them, or they don't fit what is sold and what it costs now\. You owe nothing\. Order again/],
    ['declined', { declineReason: 'signature_invalid' }, 'SELLER_DECLINED', /couldn't confirm that you signed/],
    ['declined', { declineReason: 'edition_gone' }, 'SELLER_DECLINED', /doesn't have the edition that you ordered any more/],
    ['declined', { declineReason: 'count_differs' }, 'SELLER_DECLINED', /another number of rows.*Ask for the price again/],
    ['declined', { declineReason: 'address_unusable' }, 'SELLER_DECLINED', /couldn't use the address/],
    ['declined', { declineReason: 'too_large' }, 'SELLER_DECLINED', /larger than the seller can deliver.*fewer rows/],
    ['declined', { declineReason: 'seller_cannot_sell', declineNote: 'Back on\u202e Monday\n' }, 'SELLER_DECLINED', /can't sell this at the moment.*The seller's note: "Back on\? Monday\?"$/],
    ['declined', { declineReason: 'a new one' }, 'SELLER_DECLINED', /^The seller declined the order\./],
    ['unanswered', {}, 'SELLER_DIDNT_ANSWER', /24 hours/],
    ['closed', {}, 'ORDER_CANCELLED', /cancelled/],
    ['closed', { payBy: READY_BY }, 'ORDER_EXPIRED', /wasn't paid in full in time/],
  ];
  const world = await setUp(t);
  const job = await ordered(world);
  const file = path.join(world.buyerDir, 'data-purchases', filesOf(world)[0]);
  const [state, { status, sale }] = [stateOf(world), structuredClone(job.view)];
  const again = () => { fs.writeFileSync(file, JSON.stringify(state)); Object.assign(job.view, { status, sale: structuredClone(sale) }); world.j41.before = async () => {}; };
  for (const [stage, more, code, words] of ends) {
    again();
    const { result, naps, text } = await goOn(world, RED, {
      onNap: (n) => {
        const down = { 3: 'drop', 4: { status: 503, code: 'DOWN' }, 5: 'drop', 7: { status: 401, code: 'UNAUTHORIZED' }, 9: { status: 429, code: 'RATE_LIMITED' } }[n];
        world.j41.before = async (what) => (what === 'job' ? down : undefined);
        if (n === 20) answer(job, stage, more);
      },
    });
    assert.deepEqual([result.ok, result.code, result.next, result.step], [false, code, undefined, 'hired'], JSON.stringify(more));
    assert.match(result.message, words);
    assert.match(result.message, /You owe nothing/);
    assert.equal(naps.length, 20);
    assert.ok(naps[0] >= 1000 && naps[0] <= 5000 && naps.every((n, i) => i === 0 || n >= naps[i - 1]) && naps.at(-1) === 60_000, naps.join());
    assert.equal(text.match(/doesn't answer/g).length, 3, 'each outage is said once');
    assert.match(text, /until \d{4}-/, 'until when the seller has');
  }
  // What Junction41 refuses for good ends the wait.
  again();
  const { result, naps } = await goOn(world, RED, { onNap: () => { world.j41.before = async (what) => (what === 'job' ? { status: 403, code: 'FORBIDDEN' } : undefined); } });
  assert.deepEqual([result.code, naps.length, result.step], ['FORBIDDEN', 1, 'hired']);
});

test('all of it was ordered, at a fixed price, and the seller says no: other words', async (t) => {
  for (const [declineReason, words] of [['count_differs', /doesn't have the size that it was offered with/], ['too_large', /Order only the rows that you need/], ['edition_gone', /any more/]]) {
    const world = await setUp(t);
    answer(await ordered(world, { whole: true }), 'declined', { declineReason });
    assert.match((await goOn(world, { whole: true })).result.message, words);
  }
});

test('the hour to pay is over: for one more day the order can be completed, and only then has it ended', async (t) => {
  const world = await setUp(t);
  await buy(world);
  const at = (ms) => goOn(world, RED, { ...YES, start: Date.parse(READY_BY) + ms });
  const late = async (why) => {
    for (const ms of [1, 24 * HOUR - 60_000]) {
      const { result } = await at(ms);
      assert.deepEqual([result.ok, result.code, result.step, result.payBy], [true, 'DATA_READY', 'sealed', READY_BY], why);
      assert.match(result.message, /The hour to pay is over, but you can still complete this order until 2099-12-18 15:04 UTC: j41-dispatcher pay/, why);
    }
  };
  assert.match((await at(-60_000)).result.message, /Pay for it by 2099-12-17 15:04 UTC/);
  await late('Junction41 hasn\'t noticed yet');
  answer(firstOf(world), 'expired');
  await late('Junction41 has noticed');
  assert.match((await at(-60_000)).result.message, /The hour to pay is over/, 'this computer\'s clock is slow');
  // Not over for Junction41, and too late to pay.
  const { result } = await at(24 * HOUR);
  assert.deepEqual([result.ok, result.code, result.next], [false, 'ORDER_EXPIRED', undefined]);
  assert.match(result.message, /Don't pay for it any more/);
  assert.deepEqual([stateOf(world).over, stateOf(world).step, jobsOf(world).length], [undefined, 'sealed', 1], 'it still needs its key, and nothing is ordered beside it');
});

test('what another program wrote meanwhile stays', async (t) => {
  const world = await setUp(t);
  const job = await ordered(world);
  const file = path.join(world.buyerDir, 'data-purchases', filesOf(world)[0]);
  const { result } = await goOn(world, RED, { onNap: () => { fs.writeFileSync(file, JSON.stringify({ ...stateOf(world), step: 'paying' })); answer(job); } });
  assert.deepEqual([stateOf(world).step, result.step], ['paying', 'paying']);
  // Or somebody put the folder away.
  const other = await setUp(t);
  const its = await ordered(other, { whole: true });
  const dir = path.join(other.buyerDir, 'data-purchases');
  const { result: whole } = await goOn(other, { whole: true }, { onNap: () => { fs.rmSync(dir, { recursive: true }); fs.mkdirSync(dir); answer(its); } });
  assert.deepEqual([whole.code, whole.jobId], ['DATA_READY', its.view.id]);
});

test('another program is at it, pays for it or fetches it: the same command could order a newer edition, so another one is named', async (t) => {
  const world = await setUp(t);
  const { result: { jobId } } = await buy(world);
  const dir = path.join(world.buyerDir, 'data-purchases');
  const file = path.join(dir, `${world.agent.iAddress}-1.json`);
  // Beside it lies one that ended, and another question.
  fs.writeFileSync(path.join(dir, `${world.agent.iAddress}-8.json`), JSON.stringify({ ...stateOf(world), sale: 8, over: { stage: 'declined' } }));
  fs.writeFileSync(path.join(dir, `${world.agent.iAddress}-9.json`), JSON.stringify({ ...stateOf(world), sale: 9, asked: 'another' }));
  t.after(await holdFile(path.join(dir, `${stateOf(world).asked}.lock`), { timeoutMs: 1000, staleMs: 50 }));
  for (const [step, next] of [['sealed'], ['paying', 'pay'], ['released', 'data-open'], ['opened', 'data-open']]) {
    fs.writeFileSync(file, JSON.stringify({ ...stateOf(world), step }));
    const { result } = await goOn(world, RED, { ...YES, lockWaitMs: 200 });
    assert.deepEqual([result.code, result.step, result.jobId, result.next, result.retryable], ['ORDER_IN_PROGRESS', step, jobId, next && `j41-dispatcher ${next} buyer-1 ${jobId}`, next ? undefined : true], result.message);
    assert.match(result.message, next ? /^Another program is working on this order just now\. (A payment|You have bought)/ : /just now\. Your order stays as it is .* Run the same command again/);
  }
});

// ── an outage ───────────────────────────────────────────────────────────────

const AWAY = /^Junction41 doesn't answer right now \((?!HIRE_FAILED)[A-Z0-9_]+\)\./;
/** Before the files here were read, or if one can't be. */
const UNKNOWN = /This run ordered nothing\. If you have ordered this already, that order stays as it is\. Run the same command again in a few minutes\.$/;
const MAYBE = /Nobody can say yet whether the order arrived\. Run the same command again: it looks for it first, and doesn't order twice\.$/;

test('an outage: what it means for the money, and what to do', async (t) => {
  for (const answered of ['drop', 'broken', { status: 502 }, { status: 500, code: 'INTERNAL_ERROR' }]) {
    const world = await setUp(t);
    await lost(world);
    const at = async (what) => { world.j41.before = async (is) => (is === what ? answered : undefined); return (await goOn(world, RED, stopped)).result; };
    const maybe = await at('list');
    assert.deepEqual([maybe.ok, maybe.step, maybe.retryable, maybe.sale, maybe.total], [false, 'keyed', true, 1, '0.01365']);
    assert.match(maybe.message, AWAY);
    assert.match(maybe.message, MAYBE);
    const [{ id }] = jobsOf(world);
    await at('');
    const r = await at('job');
    assert.deepEqual([r.ok, r.step, r.jobId, r.retryable, r.amount, r.payBy], [false, 'sealed', id, true, '0.013', READY_BY], 'until when to pay');
    assert.match(r.message, AWAY);
    assert.ok(r.message.endsWith(`Your order stays as it is (job ${id}). Run the same command again: it goes on from there.`), r.message);
  }
});

test('a file that can\'t be read, and a full disk: which one', async (t) => {
  const world = await setUp(t);
  await buy(world);
  const { writeFileSync, readFileSync } = fs;
  const full = t.mock.method(fs, 'writeFileSync', (f, ...more) => {
    if (String(f).includes('.lock')) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', syscall: 'write' }); // it names no file
    return writeFileSync(f, ...more);
  });
  assert.match((await goOn(world)).result.message, /^This computer can't use its disk \(ENOSPC: no space left on device\)\. Put that right first\. This run ordered nothing\./);
  full.mock.restore();
  const file = path.join(world.buyerDir, 'data-purchases', `${world.agent.iAddress}-1.json`);
  t.mock.method(fs, 'readFileSync', (f, ...more) => {
    if (f === file) throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: 'EACCES', syscall: 'open', path: file });
    return readFileSync(f, ...more);
  });
  const { result } = await goOn(world, { whole: true });
  assert.deepEqual([result.ok, result.code, 'step' in result, jobsOf(world).length], [false, 'EACCES', false, 1]);
  assert.match(result.message, UNKNOWN);
  assert.ok(result.message.startsWith(`This computer can't use ${file} (EACCES: permission denied). Put that right first. `), result.message);
});

test('Junction41 is only slow: that isn\'t a no', async (t) => {
  const world = await setUp(t);
  const job = await ordered(world);
  const client = new J41Client({ apiUrl: world.j41.url, sessionToken: 's', maxRetries: 1, timeout: 1500 });
  let slow = '';
  world.j41.after = (what) => (what === slow ? new Promise((r) => { setTimeout(r, 2500, 'drop'); }) : undefined);
  const { result, naps, text } = await goOn(world, RED, { client, onNap: (n) => { slow = n === 2 ? 'job' : ''; if (n === 4) answer(job); } });
  assert.deepEqual([result.code, naps.length], ['DATA_READY', 4]);
  assert.match(text, /doesn't answer/);
});

// ── the program itself ──────────────────────────────────────────────────────

const hire = (world, args = ['--where', 'color:eq:red', '--json', '--yes'], { seller = world.agent.iAddress, dataset = ['--dataset', 'apples'] } = {}) => run(world, ['hire', 'buyer-1', seller, ...dataset, ...args]);

test('the command goes on with an order from before, and an outage before the price names it', async (t) => {
  const world = await setUp(t);
  await lost(world, { whole: true });
  await buy(world);
  const [, { id }] = jobsOf(world);
  const goesOn = JSON.parse((await hire(world)).stdout);
  assert.deepEqual([goesOn.ok, goesOn.code, goesOn.jobId, goesOn.sale], [true, 'DATA_READY', id, 2]);
  const file = path.join(world.buyerDir, 'data-purchases', `${world.agent.iAddress}-2.json`);
  const at = async (what, args, more) => {
    const shop = { data: { id: world.agent.iAddress, verusId: world.agent.iAddress, name: 'shop', kind: 'data', status: 'active' } };
    world.j41.before = async (w) => (w === what ? { status: 502 } : w === 'agent' ? shop : undefined);
    const { code, stdout } = await hire(world, args, more);
    const said = JSON.parse(stdout);
    assert.deepEqual([code, said.ok, said.retryable], [1, false, said.next ? undefined : true], stdout);
    assert.match(said.message, AWAY);
    return said;
  };
  // Once a payment has begun, the same command could order a newer edition.
  const begun = `A payment for this order may be on its way. Don't pay for it in another way, and don't order it again. Go on with: j41-dispatcher pay buyer-1 ${id}`;
  const bought = `You have bought edition 1 of this already (job ${id}). The same command again orders a newer edition, if there is one. Open what you have with: j41-dispatcher data-open buyer-1 ${id}`;
  for (const [step, what, then = `Your order stays as it is (job ${id}). Run the same command again: it goes on from there.`] of [
    ['sealed', 'challenge'], ['sealed', 'agent'], ['sealed', 'dataset'], ['paying', 'challenge', begun], ['paid', 'dataset', begun], ['released', 'dataset', bought], ['opened', 'challenge', bought],
  ]) {
    fs.writeFileSync(file, JSON.stringify({ ...stateOf(world, 2), step }));
    const said = await at(what);
    assert.deepEqual([said.step, said.jobId, said.total], [step, id, '0.01365'], what);
    assert.ok(said.message.endsWith(`). ${then}`), said.message);
    assert.equal(said.next, /j41-dispatcher .*$/.exec(then)?.[0], what);
  }
  // A name is the Verus node's to say, and whose order this is with it.
  world.identities.names.set('shop.sovdata@', world.agent.iAddress);
  const byName = { seller: 'shop.sovdata@' };
  assert.deepEqual((({ step, jobId }) => [step, jobId])(await at('dataset', undefined, byName)), ['opened', id]);
  const whole = await at('challenge', ['--whole', '--json', '--yes']);
  assert.deepEqual([whole.step, whole.sale, MAYBE.test(whole.message)], ['keyed', 1, true], whole.message);
  for (const [args, more] of [[['--where', 'color:eq:green', '--json', '--yes']], [undefined, byName]]) {
    const said = await at('challenge', args, more);
    assert.deepEqual(['step' in said, 'jobId' in said, UNKNOWN.test(said.message)], [false, false, true], said.message);
  }
  // One that ended is nobody's answer, and neither is a folder that can't be read.
  fs.writeFileSync(file, JSON.stringify({ ...stateOf(world, 2), over: { stage: 'closed' } }));
  assert.match((await at('challenge')).message, UNKNOWN);
  fs.mkdirSync(path.join(path.dirname(file), 'x.json'));
  assert.match((await at('challenge', ['--whole', '--json', '--yes'])).message, UNKNOWN);
});

test('an outage before the price, with nothing ordered: it says that much, and for \'default\' as ever', async (t) => {
  const world = await setUp(t);
  for (const what of ['challenge', 'agent', 'dataset']) {
    world.j41.before = async (w) => (w === what ? { status: 502 } : undefined);
    const { code, stdout } = await hire(world);
    const said = JSON.parse(stdout);
    assert.deepEqual([code, said.ok, said.retryable, 'step' in said], [1, false, true, false], what);
    assert.match(said.message, AWAY, what);
    assert.match(said.message, UNKNOWN, what);
  }
  world.j41.before = async (w) => (w === 'agent' ? { status: 502 } : undefined);
  await Promise.all([['--whole'], ['--limit', '5'], ['--sort', 'n:asc'], ['--where', 'color:eq:red'], ['--dataset', 'apples']].map(async (words) => {
    assert.match(JSON.parse((await hire(world, [...words, '--json', '--yes'], { dataset: [] })).stdout).message, UNKNOWN, words[0]);
  }));
  // A seller of data, and no flag that says what: the list of their datasets doesn't come.
  world.j41.before = async (w) => (w === 'dataset' ? { status: 502 } : undefined);
  assert.match(JSON.parse((await hire(world, ['--json', '--yes'], { dataset: [] })).stdout).message, UNKNOWN);
});

test('a sign-in request of another server isn\'t signed, and the buyer reads why: that is no outage', async (t) => {
  const world = await setUp(t);
  world.j41.before = async (what) => (what === 'challenge' ? { data: signedLogin('https://elsewhere.test') } : undefined);
  const said = JSON.parse((await hire(world)).stdout);
  assert.deepEqual([said.ok, said.code, said.retryable, hitsOf(world, 'login')], [false, 'LOGIN_REQUEST_REFUSED', undefined, 0]);
  assert.match(said.message, /^Nothing was signed\. The answer to this sign-in request would go to https:\/\/elsewhere\.test, .*J41_PUBLIC_URL/);
});
