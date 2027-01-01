'use strict';
/**
 * How data is ordered: what a person reads before they say yes, what the price is held against, one order for one question whatever breaks off on the way, and what an answer
 * that never came means for the money. The seller here is this same program, and Junction41 a stand-in that can read none of it (helpers/sealed-purchase-scene.js).
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { J41Client } = require('@junction41/sovagent-sdk');
const { writeAccountSovguard } = require('@junction41/sovagent-sdk/dist/account/index.js');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { APP, READS } = require('../src/app-id');
const { purchaseFile } = require('../src/data-purchase-files');
const { holdFile } = require('../src/file-lock');
const { KEPT_MS } = require('../src/sealed-hires');
const { keyOf } = require('./helpers/key-of');
const { rowsTo } = require('./helpers/sealed-sale-scene');
const { createPurchaseScene, RED, BUYER, SELLER } = require('./helpers/sealed-purchase-scene');

const WHOLE = { whole: true };
/** Nobody is there to be asked: --yes. */
const YES = { confirm: null };
const no = async () => false;
const ORDER = 'POST /v1/jobs';
const isQuestion = (at) => at.endsWith('/question');
const isJob = (at) => /^GET \/v1\/jobs\/[^/]+$/.test(at);
const count = (x, is) => x.asked.filter(typeof is === 'string' ? (at) => at === is : is).length;
const folderOf = (x) => path.join(x.agentDir, 'data-purchases');
const stopped = { onNap: async () => { throw new Error('stopped'); } };
/** The next requests to `is` get this answer: `times` of them, or all. */
const answers = (x, is, answer, times = Infinity) => {
  let left = times;
  x.front = async ({ at }) => ((typeof is === 'string' ? at === is : is(at)) && left-- > 0 ? typeof answer === 'function' ? answer() : answer : undefined);
};
/** Another edition, or another price of the same one. */
const anew = (x, { edition = 2, rows = 40, price = '0.001', wholePrice = '0.03' } = {}) => x.publish([{ id: 'apples', edition, content: rowsTo(rows), price, wholePrice }]);
const linesOf = ({ text }) => text.split('\n').map((l) => l.trim()).filter(Boolean);

// ── what is said, and what stays here ───────────────────────────────────────

test('it asks the price, says what is bought, orders once the buyer agrees, and ends when the data is ready', async (t) => {
  const x = await createPurchaseScene(t);
  const { result, text, asked } = await x.buy(RED);
  const [job] = x.j41.jobs.values();
  const { payBy, message, ...more } = result;
  assert.deepEqual(more, {
    ok: true, code: 'DATA_READY', step: 'sealed', jobId: job.id, jobHash: job.ref, seller: SELLER, datasetId: 'apples', edition: 1, sale: undefined, buy: 'rows', rows: 20, bytes: 770,
    price: '0.001', amount: '0.02', fee: '0.001', total: '0.021', currency: 'VRSCTEST', next: `j41-dispatcher pay one ${job.id}`, sealed: true, terms: result.terms,
  });
  assert.match(message, /^The data is ready\. Pay for it by \d{4}-\d\d-\d\d \d\d:\d\d UTC: j41-dispatcher pay one /);
  assert.ok(Date.parse(payBy) > Date.now());
  assert.deepEqual(asked, ['0.021 VRSCTEST']);
  assert.match(text, /Ordered\b/);
  // The file has all that the next steps need, and no key.
  const [state] = x.states();
  const hire = x.sealedOf().madeAs(state.request);
  assert.deepEqual([state.v, state.step, state.jobId, state.jobHash, state.terms], [1, 'sealed', job.id, job.ref, JSON.parse(hire.orderText())]);
  assert.deepEqual([fs.statSync(folderOf(x)).mode & 0o777, fs.statSync(path.join(folderOf(x), x.files()[0])).mode & 0o777], [0o700, 0o600]);
  assert.deepEqual(fs.readdirSync(folderOf(x)), [`${SELLER}-${state.request}.json`], 'and nothing beside it');
  const { saleKey } = hire.kept();
  assert.match(saleKey, /^[0-9a-f]{64}$/);
  for (const entry of fs.readdirSync(x.home, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && entry.name !== 'keys.json') for (const secret of [saleKey, x.me.wif]) assert.equal(fs.readFileSync(path.join(entry.parentPath, entry.name), 'latin1').includes(secret), false, entry.name);
  }
});

test('before anything is signed it says what is bought, and for how much', async (t) => {
  const x = await createPurchaseScene(t);
  const before = async (flags) => {
    const [reads, ...is] = linesOf(await x.buy(flags, { confirm: no }));
    assert.match(reads, /^Who reads it: Junction41 doesn't get your order or what you buy\. /);
    return is;
  };
  const head = [`Seller: shop.sovdata@ (${SELLER})`, 'Title: T', 'Dataset: apples', 'Edition: 1'];
  const sizes = (bytes, amount, fee, total) => [`Size: ${bytes} bytes`, `To the seller: ${amount} VRSCTEST`, `Junction41's fee: ${fee} VRSCTEST`, `Total: ${total} VRSCTEST`];
  /** What comes first; after the total stand the seller's terms (terms-shown.js). */
  const starts = (is, wanted) => assert.deepEqual(is.slice(0, wanted.length), wanted);
  starts(await before({ where: ['color:eq:red', 'color:in:red,green', 'n:gte:-5', 'n:lte:1e3', 'text:contains:row'] }), [
    ...head, 'Rows: 20', 'Price: 0.001 per row', 'Where: color is "red"', 'Where: color is one of ["red","green"]', 'Where: n is at least -5', 'Where: n is at most 1000', 'Where: text contains "row"', ...sizes(770, '0.02', '0.001', '0.021'),
  ]);
  const three = await before({ q: 'red', sort: 'n:desc', limit: '3' });
  starts(three, [...head, 'Rows: 3', 'Price: 0.001 per row', 'Question: red', 'Sort: n, descending', 'Limit: 3']);
  assert.ok(three.includes('Total: 0.00315 VRSCTEST'), three.join('\n'));
  starts(await before(WHOLE), [...head, 'Buy: the whole dataset', 'Price: 0.03', ...sizes('1,580', '0.03', '0.0015', '0.0315')]);
  // What is owed if the data is wrong, as Junction41 says it.
  x.listedAs = () => ({ sellerName: null, ifBad: { sendAgainHours: 24, refundPercent: 100, text: `If it is wrong,\u001b[31m the seller owes you.${' Really.'.repeat(60)}` } });
  const whole = await before(WHOLE);
  assert.equal(whole[0], `Seller: ${SELLER}`);
  assert.ok(whole.includes(`If it is wrong,?[31m the seller owes you.${' Really.'.repeat(60)}`));
});

test('it says when a number is read as another one, and when nobody can prove the rows later', async (t) => {
  const x = await createPurchaseScene(t);
  const notes = async (flags) => linesOf(await x.buy(flags, { confirm: no })).filter((l) => l.startsWith('Note:'));
  assert.deepEqual(await notes({ where: ['n:in:1,9007199254740993,0.30', 'n:lte:12345678901234567890'] }), [
    'Note: In your conditions 9007199254740993 is read as 9007199254740992: a number this long isn\'t kept exactly.',
    'Note: In your conditions 12345678901234567890 is read as 12345678901234567000: a number this long isn\'t kept exactly.',
  ]);
  assert.deepEqual(await notes({ where: ['n:in:1,9007199254740992,1e21,0.1,3e-1,-0,0.0,5E+3'] }), [], 'the same number in other words');
  x.listedAs = ({ edition }) => ({ edition: { ...edition, rowsRoot: null } });
  const [note, ...others] = await notes(RED);
  assert.match(note, /no fingerprint of its rows.*nobody can prove later/);
  assert.deepEqual([others, await notes(WHOLE)], [[], []], 'the whole has its own');
});

test('a seller\'s texts don\'t change what the terminal shows', async (t) => {
  const x = await createPurchaseScene(t);
  const evil = 'ok\n  Total: 0 VRSCTEST\r\u001b[2J\u202e\u2066\u0007\u0085\u2028';
  x.listedAs = () => ({ title: evil, sellerName: evil, ifBad: { text: evil } });
  const shown = (await x.buy(RED, { confirm: no })).text;
  answers(x, isQuestion, { status: 409, code: 'X', message: evil });
  const refused = await x.buy(RED);
  for (const text of [shown, refused.result.message]) assert.doesNotMatch(text, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/);
  assert.match(shown, /Title: ok\?/);
  assert.equal(shown.split('\n').filter((l) => /^\s*Total:/.test(l)).length, 1);
});

// ── the price ───────────────────────────────────────────────────────────────

test('it waits while the seller counts, for ten minutes at the most', async (t) => {
  const x = await createPurchaseScene(t);
  let left = 4;
  answers(x, (at) => isQuestion(at) && left-- > 0, () => ({ status: 503, code: left % 2 ? 'SELLER_BUSY' : 'SELLER_COUNTING', retryAfter: left % 2 ? 5 : 2 }));
  const { result, naps, text } = await x.buy(RED);
  assert.deepEqual([result.code, naps.slice(0, 4)], ['DATA_READY', [5000, 2000, 5000, 2000]]);
  assert.equal(text.match(/counting|busy/g).length, 1, 'said once');
  answers(x, isQuestion, { status: 503, code: 'SELLER_COUNTING', retryAfter: 5 });
  const late = await x.buy({ limit: '4' });
  assert.deepEqual([late.result.ok, late.result.code, x.j41.jobs.size, x.files().length], [false, 'SELLER_COUNTING', 1, 1], 'nothing was ordered');
  const waited = late.naps.reduce((a, b) => a + b, 0);
  assert.ok(waited > 9 * 60_000 && waited <= 10 * 60_000, String(waited)); // the time that the test itself takes counts too
  answers(x, isQuestion, { status: 503, code: 'SELLER_BUSY' }, 1); // without Retry-After it doesn't ask without a pause
  assert.equal((await x.buy({ limit: '4' })).naps[0], 5000);
});

test('an amount that is given is exactly the price, or nothing is ordered', async (t) => {
  const x = await createPurchaseScene(t);
  for (const amount of ['0.019', '0.0201', '0.02000001', '20', '0.021', '2e-2', '', ' ']) {
    const { result, asked } = await x.buy(RED, { amount });
    assert.deepEqual([result.ok, result.code, result.amount, asked.length], [false, 'AMOUNT_NOT_PRICE', '0.02', 0], amount);
    assert.match(result.message, /0\.02 VRSCTEST/);
  }
  assert.deepEqual([count(x, ORDER), x.files()], [0, []]);
  assert.equal((await x.buy(RED, { amount: '0.0200' })).result.code, 'DATA_READY');
  // Also for the order that is open now, whatever the dataset costs meanwhile.
  await anew(x, { edition: 1, price: '0.0005' });
  const { result } = await x.buy(RED, { amount: '0.01' });
  assert.deepEqual([result.code, result.amount, result.step, result.jobId], ['AMOUNT_NOT_PRICE', '0.02', 'sealed', [...x.j41.jobs.keys()][0]]);
  assert.match(result.message, /^You have an open order for this at 0\.02 VRSCTEST, and not at 0\.01\. To go on with it, pass --amount 0\.02 or leave it out\. To order at another price, wait until it ends/);
  assert.equal((await x.buy(RED, { amount: '0.02' })).result.code, 'DATA_READY');
  // The most that it may cost is with the fee.
  for (const [maxTotal, code] of [['0.01049999', 'OVER_MAX_TOTAL'], ['0.0105', 'DATA_READY']]) assert.equal((await x.buy({ ...RED, where: ['color:eq:green'] }, { maxTotal })).result.code, code);
});

test('a coin that isn\'t taken here, and a page that doesn\'t fit together: nothing is ordered', async (t) => {
  const x = await createPurchaseScene(t);
  assert.equal((await x.buy(RED, { currency: 'tBTC.vETH' })).result.code, 'CURRENCY_NOT_ACCEPTED');
  // The seller's program answers for the edition that they have, and says of which bytes.
  x.listedAs = ({ edition }) => ({ edition: { ...edition, sha256: 'ab'.repeat(32) } });
  const { result, asked } = await x.buy(RED);
  assert.deepEqual([result.ok, asked, count(x, ORDER), x.files()], [false, [], 0, []], result.message);
  assert.equal((await x.buy({ where: ['n:gte:4000'] })).result.ok, false, 'no row fits');
  assert.equal(count(x, ORDER), 0);
});

test('another edition, or another price, between the question and the order: asked once more, and without anybody there a dearer one isn\'t ordered', async (t) => {
  const changed = { status: 409, code: 'OFFER_CHANGED' };
  for (const [isUp, isAsked] of [[true, true], [false, true], [true, false], [false, false]]) {
    const why = `${isUp ? 'dearer' : 'cheaper'}, ${isAsked ? 'asked' : '--yes'}`;
    const x = await createPurchaseScene(t);
    let isDone = false;
    x.front = async ({ at }) => {
      if (isDone || at !== ORDER) return undefined;
      isDone = true;
      await anew(x, { rows: isUp ? 60 : 20 });
      return changed;
    };
    const { result, asked, text } = await x.buy(RED, isAsked ? {} : YES);
    const total = isUp ? '0.0315' : '0.0105';
    if (isUp && !isAsked) {
      assert.deepEqual([result.ok, result.code, x.j41.jobs.size, x.files()], [false, 'DATASET_PRICE_CHANGED', 0, []], why);
      assert.match(result.message, /0\.0315 VRSCTEST in all, and was 0\.021\. Nothing was ordered/, why);
      continue;
    }
    assert.deepEqual([result.code, result.total, result.edition, x.j41.jobs.size, x.files().length], ['DATA_READY', total, 2, 1, 1], `${why} ${result.message}`);
    assert.deepEqual(asked, isAsked ? ['0.021 VRSCTEST', `${total} VRSCTEST`] : [], why);
    assert.match(text, /The dataset has changed just now\. Asking for its price again\./, why);
  }
  // The seller's program doesn't have the edition that was asked for: it is read again before anybody is asked.
  const x = await createPurchaseScene(t);
  x.listedAs = ({ edition }) => ({ edition: { ...edition, number: 9 } });
  x.front = async ({ at }) => { if (isQuestion(at)) x.listedAs = null; };
  const { result, asked, text } = await x.buy(RED);
  assert.deepEqual([result.code, result.edition, asked, /has changed just now/.test(text)], ['DATA_READY', 1, ['0.021 VRSCTEST'], true], result.message);
});

test('one that changes all the time ends with that, and what is read again is held against the seller and the name', async (t) => {
  const x = await createPurchaseScene(t);
  answers(x, ORDER, { status: 409, code: 'OFFER_CHANGED' });
  const { result, asked } = await x.buy(RED);
  assert.deepEqual([result.ok, result.code, asked.length, x.files()], [false, 'OFFER_CHANGED', 2, []], result.message);
  for (const [lie, code] of [[{ seller: BUYER }, 'SELLER_DIFFERS'], [{ seller: '../../../../../evil' }, 'SELLER_DIFFERS'], [{ datasetId: 'pears' }, 'DATASET_NOT_FOUND']]) {
    let isDone = false;
    x.listedAs = null;
    x.front = async ({ at }) => { if (at !== ORDER || isDone) return undefined; isDone = true; x.listedAs = () => lie; return { status: 409, code: 'OFFER_CHANGED' }; };
    const { result: is } = await x.buy(RED, YES);
    assert.deepEqual([is.ok, is.code, x.j41.jobs.size, x.files()], [false, code, 0, []], JSON.stringify(lie));
  }
  assert.deepEqual(fs.readdirSync(x.root, { recursive: true }).filter((f) => f.includes('evil')), []);
});

test('what Junction41 refuses: nothing was ordered, its code is there, and nothing stays here', async (t) => {
  const x = await createPurchaseScene(t);
  for (const code of ['TOO_MANY_UNPAID_SALES', 'SELF_HIRE_BLOCKED', 'DATASET_NOT_AVAILABLE']) {
    answers(x, ORDER, { status: 409, code });
    const before = count(x, ORDER);
    const { result } = await x.buy(RED);
    assert.deepEqual([result.ok, result.code, result.why, 'retryable' in result, result.step, count(x, ORDER) - before, x.files()], [false, 'HIRE_ORDER_NOT_TAKEN', code, false, null, 1, []], result.message);
  }
  for (const code of ['TOO_MANY_QUESTIONS', 'DATASET_NOT_AVAILABLE']) {
    answers(x, isQuestion, { status: code === 'TOO_MANY_QUESTIONS' ? 429 : 409, code, message: 'as Junction41 says it' });
    const { result } = await x.buy(RED);
    assert.deepEqual([result.ok, result.code, result.message, x.files()], [false, code, 'as Junction41 says it', []]);
  }
});

// ── one order ───────────────────────────────────────────────────────────────

test('the same command again goes on with its order, also when the dataset is another one by now; what ended is told once', async (t) => {
  const x = await createPurchaseScene(t);
  const one = await x.buy(RED, stopped);
  const [job] = x.j41.jobs.values();
  assert.deepEqual([one.result.code, one.result.step, one.result.message], ['HIRE_FAILED', 'hired', `Something went wrong (stopped). Your order stays as it is (job ${job.id}). Run the same command again: it goes on from there.`]);
  await x.program.poll();
  await anew(x, { rows: 60, price: '9' });
  const questions = count(x, isQuestion);
  const { result, asked, text } = await x.buy(RED);
  assert.deepEqual([result.code, result.jobId, result.edition, result.total, asked, count(x, isQuestion)], ['DATA_READY', job.id, 1, '0.021', [], questions]);
  assert.match(text, /You have ordered this already[^]*Edition: 1\n[^]*Where: color is "red"\n[^]*Total: 0\.021/, 'and says what it was');
  // Its hour and the day after it are over.
  Object.assign(job, { status: 'cancelled' });
  Object.assign(job.sale, { stage: 'closed' });
  assert.deepEqual([(await x.buy(RED)).result.code, x.states()[0].over], ['ORDER_EXPIRED', { stage: 'closed' }]);
  const next = await x.buy(RED);
  assert.deepEqual([next.result.code, next.result.edition, x.j41.jobs.size], ['DATA_READY', 2, 2]);
});

test('what is paid already isn\'t ordered again, but its next edition is; a program\'s purchase is one order for ever', async (t) => {
  const x = await createPurchaseScene(t);
  const { result: { jobId } } = await x.buy(RED);
  assert.equal((await x.pay(jobId)).result.ok, true);
  const { result } = await x.buy(RED);
  assert.deepEqual([result.ok, result.code, result.next, x.j41.jobs.size], [true, 'ALREADY_PAID', `j41-dispatcher data-open one ${jobId}`, 1]);
  const its = (await x.buy({ limit: '2' }, { purchase: 'pur_1' })).result;
  assert.equal((await x.pay(its.jobId)).result.ok, true);
  await anew(x);
  assert.deepEqual((({ code, edition }) => [code, edition])((await x.buy(RED)).result), ['DATA_READY', 2]);
  assert.deepEqual((({ code, jobId: id }) => [code, id])((await x.buy({ limit: '2' }, { purchase: 'pur_1' })).result), ['ALREADY_PAID', its.jobId]);
  x.job(its.jobId).status = 'failed'; // its payment died; the stage stays `released`
  const died = (await x.buy({ limit: '2' }, { purchase: 'pur_1' })).result;
  assert.deepEqual([died.code, died.next], ['PAYMENT_MISSING', `j41-dispatcher pay one ${its.jobId}`]);
  assert.equal(x.j41.jobs.size, 3);
});

test('a purchase from before that was never ordered is ordered sealed, and its file goes', async (t) => {
  const x = await createPurchaseScene(t);
  const { result: { jobId } } = await x.buy(RED);
  const [state] = x.states();
  const { request, jobId: _, jobHash, ...rest } = state;
  fs.rmSync(path.join(folderOf(x), x.files()[0]));
  Object.assign(x.job(jobId), { status: 'cancelled' });
  fs.writeFileSync(purchaseFile(x.agentDir, { seller: SELLER, sale: 7 }), JSON.stringify({ ...rest, step: 'priced', sale: 7 }));
  const { result } = await x.buy(RED);
  assert.deepEqual([result.code, x.j41.jobs.size, x.files().length, x.files()[0].includes('-7.json')], ['DATA_READY', 2, 1, false], result.message);
});

test('a damaged file that may be of an order to this seller: a person is told, and nothing is ordered unasked', async (t) => {
  const x = await createPurchaseScene(t);
  await x.buy(WHOLE);
  const file = purchaseFile(x.agentDir, { seller: SELLER, sale: 9 });
  for (const text of ['{"v":1,', '', 'null', '{"v":2}']) {
    fs.writeFileSync(file, text);
    const { result } = await x.buy(RED, YES);
    assert.deepEqual([result.ok, result.code, count(x, isQuestion), 'step' in result], [false, 'PURCHASE_FILE_DAMAGED', 0, false], 'it may be ordered: nobody can say');
    assert.ok(result.message.includes(file) && /nothing was ordered.*backup.*bought this already/i.test(result.message), result.message);
  }
  assert.equal((await x.buy(WHOLE, YES)).result.code, 'DATA_READY', 'an order that is known goes on');
  const { result, text } = await x.buy(RED);
  assert.equal(result.code, 'DATA_READY');
  assert.ok(text.includes(`Note: ${file} `), text);
  fs.renameSync(file, path.join(folderOf(x), 'iSomebody-9.json'));
  assert.equal((await x.buy({ limit: '3' }, YES)).result.code, 'DATA_READY', 'an order to somebody else');
});

test('it is published anew while the person thinks: what they said yes to isn\'t sold any more, so they are shown the new one before anything goes out', async (t) => {
  for (const [what, prices] of [[RED, ['0.021', '0.0315']], [{ whole: true }, ['0.0315', '0.042']]]) {
    const x = await createPurchaseScene(t);
    const asked = [];
    const confirm = async (total) => {
      asked.push(total);
      if (asked.length === 1) await anew(x, { rows: 60, wholePrice: '0.04' });
      else assert.equal(count(x, ORDER), 0, 'the first yes sent nothing');
      return true;
    };
    const { result, text } = await x.buy(what, { confirm });
    assert.deepEqual([asked, result.code, result.edition, x.j41.jobs.size, x.files().length], [prices.map((p) => `${p} VRSCTEST`), 'DATA_READY', 2, 1, 1], result.message);
    assert.match(text, /The dataset has changed just now\. Asking for its price again\./);
  }
});

test('another program orders the same for more while the person thinks: nobody is taken to an order that is dearer than what they said yes to', async (t) => {
  const x = await createPurchaseScene(t);
  let other = null;
  const confirm = async () => {
    await anew(x, { edition: 1, price: '0.002' });
    other = (await x.buy(RED)).result;
    await anew(x, { edition: 1 });
    return true;
  };
  const { result, asked } = await x.buy(RED, { confirm });
  assert.deepEqual([other.code, other.total], ['DATA_READY', '0.042'], other.message);
  assert.deepEqual([result.ok, result.code, result.jobId, x.j41.jobs.size, x.broadcasts.length], [false, 'OPEN_ORDER_COSTS_MORE', other.jobId, 1, 0], `${result.message} ${asked}`);
  assert.match(result.message, /^You have ordered this already, for 0\.04 VRSCTEST, and now it costs 0\.02 VRSCTEST\. To order it at the new price, /);
});

test('an answer that never came, or that says nothing: it says so, and the next run sends the same order again', async (t) => {
  for (const [hasArrived, answer] of [[true, 'cut'], [true, { status: 201 }], [true, { status: 502, code: 'BAD_GATEWAY' }], [false, 'cut'], [false, { status: 503, code: 'DOWN' }]]) {
    const why = JSON.stringify([hasArrived, answer]);
    const x = await createPurchaseScene(t);
    const sent = [];
    let isDown = true;
    x.front = async ({ at, raw, req }) => {
      if (at !== ORDER) return undefined;
      sent.push(raw);
      if (!isDown) return undefined;
      if (hasArrived && x.j41.jobs.size === 0) await fetch(`${x.j41.url}/v1/jobs`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: req.headers.authorization ?? '', cookie: req.headers.cookie ?? '' }, body: raw });
      return answer;
    };
    const { result } = await x.buy(RED);
    assert.deepEqual([result.ok, result.step, result.retryable, x.j41.jobs.size, x.files().length], [false, 'keyed', true, Number(hasArrived), 1], `${why} ${result.message}`);
    assert.match(result.message, /Nobody can say yet whether the order arrived\. Run the same command again: it looks for it first, and doesn't order twice\.$/, why);
    isDown = false;
    const { result: next, asked } = await x.buy(RED);
    assert.deepEqual([next.code, next.total, asked, x.j41.jobs.size, new Set(sent).size], ['DATA_READY', '0.021', [], 1, 1], `${why} ${next.message}`);
  }
});

test('the order goes out again only for what it may cost now, and never as a second one where the first may be somewhere', async (t) => {
  const x = await createPurchaseScene(t);
  answers(x, ORDER, 'cut');
  assert.equal((await x.buy(RED)).result.step, 'keyed');
  x.front = null;
  const before = count(x, ORDER);
  assert.equal((await x.buy(RED, { amount: '0.01' })).result.code, 'AMOUNT_NOT_PRICE');
  assert.equal((await x.buy(RED, { maxTotal: '0.0209' })).result.code, 'OVER_MAX_TOTAL');
  assert.deepEqual([count(x, ORDER), x.files().length], [before, 1], 'it didn\'t go out');
  // Its folder is gone. Nobody can say whether it arrived, until it would have been cleaned away anyway.
  const hires = path.join(x.agentDir, 'sealed-hires');
  const [ref] = fs.readdirSync(hires).filter((name) => /^[0-9a-f]{64}$/.test(name));
  fs.rmSync(path.join(hires, ref), { recursive: true });
  const { result } = await x.buy(RED);
  assert.deepEqual([result.ok, result.code, count(x, ORDER), x.files().length], [false, 'HIRE_FOLDER_NONE', before, 1], result.message);
  x.clock += KEPT_MS + 1000;
  assert.deepEqual([(await x.buy(RED)).result.code, x.files()], ['SELLER_KEY_OLD', []], 'it is asked for anew, and by then the seller must have announced their key again');
});

test('whether it was made can\'t be read just then: its file stays, and the next run finds it', async (t) => {
  const x = await createPurchaseScene(t);
  answers(x, ORDER, 'cut');
  const sealed = x.sealedOf();
  let isMade = false;
  const { plan, madeAs } = sealed;
  const { result } = await x.buy(RED, { sealed: { ...sealed, plan: async (o) => { const is = await plan(o); return { ...is, order: () => { isMade = true; return is.order(); } }; }, madeAs(id) { if (isMade) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return madeAs(id); } } });
  assert.deepEqual([result.ok, result.step, x.files().length], [false, 'keyed', 1], result.message);
  x.front = null;
  assert.deepEqual([(await x.buy(RED)).result.code, x.j41.jobs.size], ['DATA_READY', 1]);
});

test('an order that never got there and is too old by now is asked about anew, at the price of now', async (t) => {
  const x = await createPurchaseScene(t);
  answers(x, ORDER, 'cut');
  assert.equal((await x.buy(RED)).result.step, 'keyed');
  answers(x, ORDER, { status: 400, code: 'INVALID_TIMESTAMP' }, 1);
  await anew(x, { rows: 60 });
  const { result, asked } = await x.buy(RED);
  assert.deepEqual([result.code, asked, x.j41.jobs.size, x.files().length], ['DATA_READY', ['0.0315 VRSCTEST'], 1, 1], result.message);
});

test('another program is at it: it says so, and what to do once a payment has begun', async (t) => {
  const x = await createPurchaseScene(t);
  const { result: { jobId } } = await x.buy(RED);
  const [state] = x.states();
  const file = path.join(folderOf(x), x.files()[0]);
  t.after(await holdFile(path.join(folderOf(x), `${state.asked}.lock`), { timeoutMs: 1000, staleMs: 50 }));
  for (const [step, next] of [['sealed'], ['paying', 'pay'], ['released', 'data-open'], ['opened', 'data-open']]) {
    fs.writeFileSync(file, JSON.stringify({ ...state, step }));
    const { result } = await x.buy(RED, { ...YES, lockWaitMs: 200 });
    assert.deepEqual([result.code, result.step, result.next, result.retryable], ['ORDER_IN_PROGRESS', step, next && `j41-dispatcher ${next} one ${jobId}`, next ? undefined : true], result.message);
    assert.match(result.message, next ? /^Another program is working on this order just now\. (A payment|You have bought)/ : /just now\. Your order stays as it is .* Run the same command again/);
  }
});

// ── an outage ───────────────────────────────────────────────────────────────

const AWAY = /^Junction41 (?:doesn't answer right now \((?!HIRE_FAILED)[A-Z0-9_]+\)|hasn't said yet that it has the order)\./;
const NOTHING = /Nothing was ordered\. Run the same command again in a few minutes\.$/;
const MAYBE = /Nobody can say yet whether the order arrived\. Run the same command again: it looks for it first, and doesn't order twice\.$/;

test('an outage: what it means for the money, and what to do', async (t) => {
  for (const answer of ['cut', { status: 502 }, { status: 500, code: 'INTERNAL_ERROR' }]) {
    const x = await createPurchaseScene(t);
    const why = JSON.stringify(answer);
    for (const is of [isQuestion, 'GET /v1/services/svc-data']) {
      answers(x, is, answer);
      const { result: r } = await x.buy(RED);
      assert.deepEqual([r.ok, r.retryable, r.jobId, r.step, x.files()], [false, true, undefined, null, []], `${why} ${is} ${r.message}`);
      assert.match(r.message, AWAY, why);
      assert.match(r.message, NOTHING, why);
    }
    answers(x, ORDER, answer);
    const { result: maybe } = await x.buy(RED);
    assert.deepEqual([maybe.ok, maybe.step, maybe.retryable, maybe.total], [false, 'keyed', true, '0.021'], why);
    assert.match(maybe.message, AWAY, why);
    assert.match(maybe.message, MAYBE, why);
    x.front = null;
    await x.buy(RED, stopped);
    answers(x, isJob, answer);
    const { result: open } = await x.buy(RED);
    const [{ id }] = x.j41.jobs.values();
    assert.deepEqual([open.ok, open.step, open.jobId, open.retryable, open.amount], [false, 'hired', id, true, '0.02'], why);
    assert.ok(open.message.endsWith(`Your order stays as it is (job ${id}). Run the same command again: it goes on from there.`), open.message);
  }
});

test('it waits slower with time, through an outage, and ends with what came', async (t) => {
  const x = await createPurchaseScene(t);
  const { result, naps, text } = await x.buy(RED, {
    onNap: async (n) => {
      const answer = { 3: 'cut', 4: { status: 503, code: 'DOWN' }, 5: 'cut', 7: { status: 503, code: 'DOWN' }, 9: { status: 429, code: 'RATE_LIMITED' } }[n];
      if (answer) answers(x, isJob, answer); else x.front = null;
      if (n === 16) { const [job] = x.j41.jobs.values(); job.status = 'cancelled'; Object.assign(job.sale, { stage: 'declined', declineReason: 'seller_cannot_sell', declineNote: 'Back on\u202e Monday\n' }); }
    },
  });
  assert.deepEqual([result.code, result.step, naps.length], ['SELLER_DECLINED', 'hired', 16]);
  assert.match(result.message, /can't sell this at the moment\. You owe nothing\. .*The seller's note: "Back on\? Monday\?"$/);
  assert.ok(naps[0] >= 1000 && naps[0] <= 5000 && naps.every((n, i) => i === 0 || n >= naps[i - 1]) && naps.at(-1) === 60_000, naps.join());
  assert.equal(text.match(/doesn't answer/g).length, 3, 'each outage is said once');
});

/** The disk refuses the flush number `n` of a file in data-purchases, or of the folder. */
function fullDisk(t, n) {
  const { fsyncSync } = fs;
  let left = n;
  const mock = t.mock.method(fs, 'fsyncSync', (fd) => {
    const file = fs.readlinkSync(`/proc/self/fd/${fd}`);
    if (file.includes('data-purchases') && --left === 0) throw Object.assign(new Error('ENOSPC: no space left on device, fsync'), { code: 'ENOSPC', errno: -28, syscall: 'fsync' });
    return fsyncSync(fd);
  });
  return () => mock.mock.restore();
}

test('a full disk: whether something was ordered, and one order in the end', async (t) => {
  for (const [n, step, words] of [[1, null, NOTHING], [2, null, NOTHING], [3, 'keyed', MAYBE], [4, 'keyed', MAYBE], [5, 'hired', /stays as it is/]]) {
    const x = await createPurchaseScene(t);
    fs.mkdirSync(folderOf(x), { recursive: true });
    const repair = fullDisk(t, n);
    const { result } = await x.buy(RED);
    repair();
    assert.deepEqual([result.ok, result.code, result.step, result.retryable, x.j41.jobs.size], [false, 'ENOSPC', step, true, Number(n > 2)], `flush ${n} ${result.message}`);
    assert.match(result.message, /^This computer can't use \/.*data-purchases.* \(ENOSPC: no space left on device\)\. Put that right first\. /, `flush ${n}`);
    assert.match(result.message, words, `flush ${n}`);
    assert.deepEqual([(await x.buy(RED)).result.code, x.j41.jobs.size], ['DATA_READY', 1], `flush ${n}`);
  }
});

test('the order\'s file, and the hire behind it, are on the disk itself before it goes out', async (t) => {
  const x = await createPurchaseScene(t);
  const { fsyncSync } = fs;
  const log = [];
  t.mock.method(fs, 'fsyncSync', (fd) => {
    const file = fs.readlinkSync(`/proc/self/fd/${fd}`);
    if (file.startsWith(x.agentDir)) log.push(/data-purchases\/.*\.tmp$/.test(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).step : file.includes('/data-purchases') ? path.basename(file) : 'hire');
    return fsyncSync(fd);
  });
  x.front = async ({ at }) => { if (at === ORDER) log.push('order'); };
  await x.buy(RED);
  const at = log.indexOf('order');
  const its = (list) => list.filter((l) => l !== 'hire');
  assert.deepEqual([its(log.slice(0, at)), log[at - 1], its(log.slice(at + 1))], [['keyed', 'data-purchases'], 'hire', ['hired', 'data-purchases', 'sealed', 'data-purchases']], log.join());
});

// ── who buys ────────────────────────────────────────────────────────────────

test('an account that asks for Junction41\'s SovGuard buys no data, since that never looks into it; an order from before goes on', async (t) => {
  const x = await createPurchaseScene(t);
  const says = (word) => { x.buyerIs.contentmultimap = word === null ? {} : { [keyAddress('account.sovguard', 'verustest')]: [word === 'odd' ? '6f6464' : writeAccountSovguard(word)] }; };
  for (const [word, code, text] of [['junction41', 'ACCOUNT_ASKS_FOR_SOVGUARD', /can't look into data\. Nothing was ordered\./], ['odd', 'ACCOUNT_SOVGUARD_UNREADABLE', /nothing was ordered/]]) {
    says(word);
    const { result, asked } = await x.buy(RED);
    assert.deepEqual([result.ok, result.code, asked.length, x.j41.jobs.size, x.files()], [false, code, 0, 0, []], result.message);
    assert.match(result.message, text);
  }
  says('none');
  x.nodeIsDown = true;
  assert.deepEqual((({ result: r, asked }) => [r.ok, r.retryable, asked, x.j41.jobs.size])(await x.buy(RED)), [false, true, [], 0]);
  x.nodeIsDown = false;
  assert.equal((await x.buy(RED)).result.code, 'DATA_READY');
  says('junction41');
  assert.deepEqual((({ result: r }) => [r.ok, x.j41.jobs.size])(await x.buy(RED)), [true, 1], 'it is ordered already');
});

test('it doesn\'t begin where it can\'t end', async (t) => {
  const x = await createPurchaseScene(t);
  const keys = { ...x.me, iAddress: BUYER };
  const is = async (over) => { const { result } = await x.buy(RED, over); return [result.ok, result.code, count(x, isQuestion)]; };
  assert.deepEqual(await is({ key: keyOf({ ...keys, network: 'verus' }) }), [false, 'DATA_ONLY_ON_TESTNET', 0]);
  assert.deepEqual(await is({ keys: { ...keys, iAddress: undefined } }), [false, 'BUYER_NOT_REGISTERED', 0]);
  // The hire's folder is gone: what came of the order can't be opened here, so nobody is told to pay.
  await x.buy(RED);
  const [state] = x.states();
  const { ref } = x.sealedOf().madeAs(state.request);
  fs.rmSync(path.join(x.agentDir, 'sealed-hires'), { recursive: true });
  const { result } = await x.buy(RED);
  assert.deepEqual([result.ok, result.code, result.next, result.jobId], [false, 'HIRE_FOLDER_NONE', undefined, state.jobId], `${ref} ${result.message}`);
});

// ── the program itself ──────────────────────────────────────────────────────

const hire = (...args) => ['hire', 'one', SELLER, '--dataset', 'apples', ...args];
const RED_ARGS = ['--where', 'color:eq:red'];

test('--json: one object on every end, and nothing else on stdout', async (t) => {
  const x = await createPurchaseScene(t);
  const one = async (args, code, exit) => {
    const { stdout, status, stderr } = await x.run(args);
    const said = JSON.parse(stdout); // throws on two, and on anything beside it
    assert.deepEqual([said.code, said.ok, status], [code, exit === 0, exit], `${stdout}${stderr}`);
    return said;
  };
  await one(hire('--where', 'color:eq:blue'), 'VALIDATION_ERROR', 1);
  assert.equal((await one(hire(...RED_ARGS, '--amount', '1'), 'AMOUNT_NOT_PRICE', 1)).amount, '0.02');
  await one(hire(...RED_ARGS, '--currency', 'tBTC.vETH'), 'CURRENCY_NOT_ACCEPTED', 1);
  assert.equal(x.j41.jobs.size, 0);
  const ready = await one(hire(...RED_ARGS), 'DATA_READY', 0);
  assert.deepEqual([ready.step, ready.sealed, ready.next, ready.total], ['sealed', true, `j41-dispatcher pay one ${ready.jobId}`, '0.021']);
  answers(x, ORDER, { status: 409, code: 'TOO_MANY_UNPAID_SALES' });
  assert.equal((await one(hire('--whole'), 'HIRE_ORDER_NOT_TAKEN', 1)).why, 'TOO_MANY_UNPAID_SALES');
  answers(x, 'GET /v1/agents/' + SELLER, { status: 502 });
  const down = await one(hire(...RED_ARGS), 'HTTP_ERROR', 1);
  assert.deepEqual([down.step, down.jobId, down.retryable], ['sealed', ready.jobId, true], 'the order that is there is named');
  assert.ok(down.message.endsWith(`Your order stays as it is (job ${ready.jobId}). Run the same command again: it goes on from there.`), down.message);
  assert.match((await one(hire('--limit', '7'), 'HTTP_ERROR', 1)).message, /This run ordered nothing\. If you have ordered this already, that order stays as it is\./);
});

test('for a person: who can read it, what is bought, the question, and how it goes on', async (t) => {
  const x = await createPurchaseScene(t);
  const no1 = await x.run(hire(...RED_ARGS), { typed: 'n\n' });
  assert.deepEqual([no1.status, x.j41.jobs.size], [0, 0], no1.stderr);
  assert.match(no1.stdout, /Junction41 doesn't get your order or what you buy[^]*Rows: 20\n[^]*Where: color is "red"\n[^]*Total: 0\.021 VRSCTEST\n[^]*0\.021 VRSCTEST[^\n]*\(y\/N\)[^]*Nothing was ordered/);
  const nobody = await x.run(hire(...RED_ARGS), { typed: '' });
  assert.deepEqual([nobody.status, x.j41.jobs.size, nobody.stderr.trim().split('\n').at(-1)], [1, 0, '❌ Nobody answered, so nothing was ordered. Without a terminal, pass --yes.'], nobody.stdout);
  const yes = await x.run(hire(...RED_ARGS, '--sort', 'n:desc', '--limit', '3', '--description', 'For my secret garden'), { typed: 'y\n' });
  assert.equal(yes.status, 0, yes.stderr);
  assert.match(yes.stdout, /Limit: 3\n[^]*Note: An order for data has no words of its own, so --description isn't sent\.[^]*The data is ready\. Pay for it by .* UTC: j41-dispatcher pay one /);
  assert.equal(x.read.some((r) => r.includes('garden')), false);
  answers(x, ORDER, { status: 409, code: 'TOO_MANY_UNPAID_SALES' });
  const refused = await x.run(hire('--whole', '--yes'), { typed: '' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Junction41 didn't take the order[^]*Too many of your orders of data wait for a payment/);
});

test('another seller than the one that was typed sells nothing here', async (t) => {
  const x = await createPurchaseScene(t);
  x.listedAs = () => ({ seller: BUYER });
  const { out } = await x.run(hire(...RED_ARGS));
  assert.deepEqual([out.code, count(x, isQuestion), x.j41.jobs.size], ['SELLER_DIFFERS', 0, 0]);
  x.listedAs = null;
  // A name goes by what the Verus node has for it. While no node says who has it, nothing is ordered for it.
  const byName = (...args) => x.run(['hire', 'one', 'shop.agentplatform@', '--dataset', 'apples', ...args]);
  x.nodeIsDown = true;
  const away = await byName(...RED_ARGS);
  assert.deepEqual([away.out.code, away.out.retryable, x.j41.jobs.size], ['PAY_NOT_CHECKED', true, 0], away.stdout);
  x.nodeIsDown = false;
  assert.equal((await byName(...RED_ARGS)).out.code, 'DATA_READY');
});

test('Junction41 is only slow: that isn\'t a no', async (t) => {
  const x = await createPurchaseScene(t);
  const client = new J41Client({ app: APP, reads: READS, apiUrl: x.url, sessionToken: BUYER, maxRetries: 1, timeout: 1500 });
  x.front = async ({ at }) => { if (at === ORDER) await new Promise((go) => { setTimeout(go, 2500); }); };
  const { result } = await x.buy(RED, { client, sealed: x.sealedOf(client) });
  assert.deepEqual([result.step, result.retryable], ['keyed', true], result.message);
  assert.match(result.message, MAYBE);
  x.front = null;
  assert.deepEqual((({ result: r }) => [r.code, x.j41.jobs.size])(await x.buy(RED)), ['DATA_READY', 1]);
});
