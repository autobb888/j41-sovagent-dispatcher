'use strict';
/** A program buys data through the local door: the running dispatcher's own wiring, against a catalog, a seller's own program, a wallet and a Verus node. Every order is sealed. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { J41Client } = require('@junction41/sovagent-sdk');
const { APP, READS } = require('../src/app-id');
const { createData } = require('../src/door/data');
const { readersOf } = require('../src/who-can-read');
const { createDataScene, createOldDataScene, RED } = require('./helpers/door-data-scene');
const { createPurchaseScene, BUYER, SELLER } = require('./helpers/sealed-purchase-scene');
const { killAtEveryStep } = require('./helpers/kill-points');
const { deliverData, rowsTo } = require('./helpers/sale-world');

const POST = 'POST /v1/harness/purchases';

test('a question: its price, the order, one payment, and rows that were checked', async (t) => {
  const x = await createDataScene(t);
  await x.open();
  const price = await x.does(`${POST}/price`, x.wish('a'));
  assert.deepEqual([price.price, price.fee, price.total, price.rows, price.edition, price.needsYes, x.jobs().length], ['0.02000000', '0.00100000', '0.02100000', 20, 1, false, 0]);
  assert.match(price.terms.lines.join(' '), /fee comes back only when the data was wrong/);
  assert.deepEqual([price.sealed, price.readers[0], price.isHire], [true, 'Junction41 doesn\'t get your order or what you buy', undefined]);

  const { id } = await x.does(POST, x.wish('a'));
  assert.equal((await x.does(POST, x.wish('a'))).id, id);
  const p = await x.goesTo(id, 'delivered');
  assert.deepEqual([p.spent, p.reason, p.files.length, p.jobId, x.jobs().length, x.sent()], ['0.02100000', null, 1, x.jobs()[0].id, 1, 1]);
  assert.deepEqual(p.next, ['accept', 'dispute', 'rows']);
  assert.ok(Date.parse(p.reviewUntil) > Date.now() + 6 * 24 * 3600_000 && Date.parse(p.deliverySignedAt) > 0);

  const { rows, total, next } = await x.does(`GET /v1/harness/purchases/${id}/rows?limit=5`);
  assert.deepEqual([rows.length, rows[0], total, next], [5, { n: 1, color: 'red', text: 'row 1' }, 20, 5]);
  assert.deepEqual((await x.does(`GET /v1/harness/purchases/${id}/rows?offset=17&limit=5`)).rows.map((r) => r.n), [35, 37, 39]);
  const file = await x.call(`GET /v1/harness/purchases/${id}/files/1`);
  assert.equal(createHash('sha256').update(file.body).digest('hex'), file.headers.get('x-j41-sha256'));
  assert.equal(file.body.toString().split('\n').length, 21);
  assert.equal((await x.call(`${POST}/${id}/messages`, { messageKey: 'm', text: 'hello' })).code, 'wrong_state');
  assert.equal(x.states()[0].purchase, id);
  // Junction41 passed all of it on, and could read neither the question nor which data it was.
  assert.equal(x.read.some((r) => /apples|color|"red"/.test(r)), false);
  assert.deepEqual([p.sealed, p.readers], [true, price.readers]);
  assert.doesNotMatch(x.log, /\[Data\]/); // what goes on with the orders of commands leaves this one alone
});

test('the whole dataset, accepted and reviewed; a dispute can be taken back, and what is over can\'t be disputed', async (t) => {
  const x = await createDataScene(t);
  await x.open();
  const whole = await x.goesTo((await x.does(POST, x.wish('a', { whole: true, question: undefined }))).id, 'delivered');
  assert.deepEqual([whole.whole, (await x.does(`GET /v1/harness/purchases/${whole.id}/rows?offset=30`)).rows.length], [true, 10]);
  assert.equal((await x.does(`${POST}/${whole.id}/dispute`, { text: 'I want it back' })).state, 'disputed');
  const back = await x.does(`${POST}/${whole.id}/withdraw`);
  assert.deepEqual([back.state, back.reason, back.cause], ['ended', 'dispute_withdrawn', null], x.log.slice(-700));

  const { id } = await x.goesTo((await x.does(POST, x.wish('b'))).id, 'delivered');
  const done = await x.does(`${POST}/${id}/accept`);
  assert.deepEqual([done.state, done.next, x.jobs()[1].status], ['completed', ['review', 'rows'], 'completed']);
  assert.equal((await x.call(`${POST}/${id}/dispute`, { text: 'no' })).code, 'wrong_state');
  assert.equal((await x.call(`${POST}/${id}/send-back`, { text: 'no' })).code, 'wrong_state');
  assert.equal((await x.does(`GET /v1/harness/purchases/${id}/rows?limit=1`)).rows.length, 1);
});

test('nobody\'s order becomes another one\'s: a person and two programs\' purchases ask the same', async (t) => {
  const x = await createDataScene(t);
  await x.open();
  const mine = await x.hand.buy();
  assert.equal(mine.result.code, 'DATA_READY', mine.result.message);
  const { id } = await x.does(POST, x.wish('a'));
  let p = null;
  await x.until(async () => { p = await x.get(id); return p.cause === 'ORDER_OPEN_ALREADY'; }, () => JSON.stringify(p));
  assert.deepEqual([p.state, p.jobId, x.jobs().length, x.sent(), x.states()[0].purchase], ['placed', null, 1, 0, undefined]);
  assert.equal(x.files().length, 1);
  assert.equal((await x.does(`${POST}/${id}/cancel`)).state, 'ended');
});

test('the owner\'s limits are asked before the order: while they say no nothing is ordered, and the program reads why', async (t) => {
  const x = await createDataScene(t);
  await x.open();
  const sends = path.join(x.dir, 'send-history.json');
  fs.writeFileSync(sends, JSON.stringify({ perJob: {}, global: Array.from({ length: 10 }, () => ({ timestamp: Date.now() - 3_540_000, amount: 1 })) }));
  const { id } = await x.does(POST, x.wish('a'));
  let p = null;
  await x.until(async () => { p = await x.get(id); return p.reason; }, () => JSON.stringify(p));
  assert.deepEqual([p.state, p.reason, x.jobs().length, x.sent()], ['paying', 'limit_of_the_hour', 0, 0], JSON.stringify(p));
});

test('the same question under two keys, at the same moment: two purchases, two orders, each paid once', async (t) => {
  const x = await createDataScene(t);
  await x.open();
  const ids = (await Promise.all(['a', 'b'].map((key) => x.does(POST, x.wish(key))))).map((p) => p.id);
  const [a, b] = [await x.goesTo(ids[0], 'delivered'), await x.goesTo(ids[1], 'delivered')];
  assert.deepEqual([a.jobId === b.jobId, x.jobs().length, x.sent(), a.files.length, b.files.length], [false, 2, 2, 1, 1]);
});

test('published anew between the price and the purchase: a rule buys the new one at its price, a yes is asked for again', async (t) => {
  const x = await createDataScene(t);
  await x.open();
  /** The next question is answered, and then the seller publishes another edition. */
  const anew = (edition, price) => {
    let count = 0;
    x.front = async ({ at }) => {
      if (at.endsWith('/question')) count += 1;
      if (at !== 'GET /v1/services/svc-data/order' && at !== 'GET /v1/services/svc-data') return;
      if (count !== 1) return;
      count = 2;
      await x.publish([{ id: 'apples', edition, content: rowsTo(40 + edition), price, wholePrice: '0.5' }]);
    };
  };
  anew(2, '0.002');
  const p = await x.goesTo((await x.does(POST, x.wish('a'))).id, 'delivered');
  assert.deepEqual([p.total, p.spent, x.jobs().length, x.sent()], ['0.04410000', '0.04410000', 1, 1]);

  x.rules([]);
  const { id } = await x.does(POST, x.wish('b'));
  anew(3, '0.003');
  await x.owner(`POST /v1/owner/approvals/${id}/approve`);
  const again = await x.goesTo(id, 'pending_approval');
  assert.deepEqual([again.reason, again.total, x.jobs().length, x.sent()], ['price_changed', '0.06615000', 1, 1]);
});

test('what can\'t be bought says why, and nothing is ordered; a busy seller keeps nothing', async (t) => {
  const x = await createDataScene(t);
  await x.open();
  for (const [more, reason] of [
    [{ datasetId: 'pears' }, 'not_for_sale'], [{ maxTotal: '0.02099999' }, 'over_max_total'],
    [{ question: { where: [{ field: 'color', op: 'eq', value: 'green' }, { field: 'n', op: 'gte', value: 900 }] } }, 'invalid_request'],
  ]) {
    const p = await x.does(POST, x.wish(`no-${reason}-${JSON.stringify(more).length}`, more));
    assert.deepEqual([p.state, p.reason], ['refused', reason], JSON.stringify([more, p]));
  }
  x.serviceSays = { hireable: false, hireBlockedReason: 'AGENT_OFFLINE' };
  const away = await x.does(POST, x.wish('away'));
  assert.deepEqual([away.state, away.reason, away.cause], ['refused', 'seller_unavailable', 'AGENT_OFFLINE']);
  x.serviceSays = { hireable: false, hireBlockedReason: 'SOLD_BY_DATASET' }; // that says only that the listing isn't sold as such
  const wrong = await x.buy('weight', { question: { where: [{ field: 'weight', op: 'eq', value: 1 }] } });
  assert.deepEqual([wrong.status, wrong.code, /^question: /.test(wrong.body.error), (await x.does('GET /v1/harness/purchases')).length], [400, 'bad_request', true, 4], 'the program\'s own mistake is said, and isn\'t kept');
  x.front = async ({ at }) => (at.endsWith('/question') ? { status: 503, code: 'SELLER_COUNTING', retryAfter: 2 } : undefined);
  const busy = await x.buy('later');
  assert.deepEqual([busy.status, busy.code, x.jobs().length], [503, 'seller_busy', 0]);
  x.front = null;
  assert.equal((await x.does(POST, x.wish('later'))).state, 'placed');
});

test('a seller whose program doesn\'t say that it takes a sealed order for data: again in a minute, and nothing is kept. A Junction41 that takes none: refused. Nothing that can be read is made', async (t) => {
  const x = await createDataScene(t);
  await x.open();
  x.j41.programs.set(x.SELLER, ['hires-v2']);
  const old = await x.buy('a');
  assert.deepEqual([old.status, old.code, Number(old.headers.get('retry-after')), old.body.cause, (await x.does('GET /v1/harness/purchases')).length], [503, 'seller_busy', 60, 'SELLER_PROGRAM_TOO_OLD', 0], JSON.stringify(old.body));
  x.j41.programs.delete(x.SELLER);
  x.j41.sealedKinds = ['agent'];
  await x.shut();
  await x.open(); // what Junction41 takes is asked once an hour
  const early = await x.does(POST, x.wish('b'));
  assert.deepEqual([early.state, early.reason, early.cause, x.jobs().length], ['refused', 'not_sealed', 'HIRE_KIND_NOT_YET', 0]);
});

test('sealed orders are off here, or this computer can\'t say whom it knows as a seller of sealed ones: no price is asked for', async (t) => {
  const x = await createPurchaseScene(t);
  const client = new J41Client({ app: APP, reads: READS, apiUrl: x.url, sessionToken: BUYER, maxRetries: 1 });
  let isOn = false;
  const data = createData({ tools: { openBuyer: async () => ({ agent: { client } }), coin: 'VRSCTEST', sealedAreOn: () => isOn, sealedBuyerOf: () => ({ buyer: x.sealedOf(client) }), chainHeightBy: () => { throw new Error('the price is known'); } } });
  const offer = () => data.offer({ kind: 'data', seller: SELLER, listingId: 'svc-data', datasetId: 'apples', question: RED }, 'one');
  assert.deepEqual(await offer(), { refuse: 'not_sealed', cause: 'SEALED_OFF_HERE' });
  isOn = true;
  fs.writeFileSync(path.join(x.dir, 'sealed-sellers.json'), 'not a list');
  assert.deepEqual(await offer(), { refuse: 'not_sealed', cause: 'SEALED_SELLERS_DAMAGED' });
  assert.equal(x.asked.some((at) => at.endsWith('/question')), false);
  fs.rmSync(path.join(x.dir, 'sealed-sellers.json'));
  await assert.rejects(offer(), /the price is known/);
  assert.equal(x.asked.some((at) => at.endsWith('/question')), true);
});

test('a purchase from before every hire was sealed that was never ordered is ordered sealed, and from then on says so', async (t) => {
  const x = await createDataScene(t, { rules: [] });
  await x.open();
  const { id } = await x.does(POST, x.wish('a'));
  assert.equal((await x.get(id)).state, 'pending_approval');
  await x.shut();
  const file = path.join(x.dir, 'purchases', `${id}.json`);
  const { offer: { isHire, ...offer }, ...p } = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(isHire, true);
  fs.writeFileSync(file, JSON.stringify({ ...p, offer }));
  await x.open();
  assert.equal((await x.get(id)).readers[0], 'Junction41 can read this order, but not its data');
  await x.owner(`POST /v1/owner/approvals/${id}/approve`);
  const bought = await x.goesTo(id, 'delivered');
  assert.deepEqual([bought.readers, x.jobs().length, x.sent()], [readersOf({ kind: 'data', isSealed: true }), 1, 1]);
});

test('the network\'s confirmation is waited for, whatever it costs, and the seller\'s no ends it', async (t) => {
  const x = await createDataScene(t);
  await x.open();
  x.confirmations = 0;
  const { id } = await x.does(POST, x.wish('a'));
  await x.until(() => x.sent() === 1 && Boolean(x.jobs()[0].txid), () => 'no payment');
  const p = await x.get(id);
  assert.deepEqual([p.state, p.files, p.spent], ['paying', [], '0.00000000']);
  for (const txid of x.network.keys()) x.network.set(txid, 1);
  assert.deepEqual([(await x.goesTo(id, 'delivered')).files.length, x.sent()], [1, 1]);

  x.sells = false;
  const { id: other } = await x.does(POST, x.wish('b', { whole: true, question: undefined }));
  await x.until(() => x.jobs().length === 2, () => 'it isn\'t ordered');
  const job = x.jobs()[1];
  Object.assign(job.sale, { stage: 'declined', declineReason: 'too_large', answerBy: null });
  Object.assign(job, { status: 'cancelled', declined: { reason: 'too_large' } });
  const no = await x.goesTo(other, 'refused');
  assert.deepEqual([no.reason, no.cause, no.spent, x.sent()], ['seller_declined', 'too_large', '0.00000000', 1]);
});

test('data that isn\'t what was ordered: no rows and why; a dispute with the proof, the right data comes, and opens', async (t) => {
  const x = await createDataScene(t);
  x.listedAs = ({ edition }) => ({ edition: { ...edition, rowsRoot: 'ab'.repeat(32) } });
  await x.open();
  const { id } = await x.does(POST, x.wish('a'));
  const p = await x.goesTo(id, 'delivered');
  assert.deepEqual([p.reason, p.files, p.next, Date.parse(p.deliverySignedAt) > 0], ['data_wrong', [], ['dispute'], true]);
  assert.match(p.cause, /^[A-Z_]+/);
  assert.deepEqual([(await x.call(`GET /v1/harness/purchases/${id}/rows`)).code, fs.readdirSync(path.join(x.dir, 'purchases', id, '1'))], ['wrong_state', []]);

  assert.equal((await x.does(`${POST}/${id}/dispute`, { text: 'Row 3 is wrong', sendKey: true })).state, 'disputed');
  const [job] = x.jobs();
  // Junction41 gets the key of this one order with what was ordered and what came, and not the reason.
  assert.deepEqual([x.proven.terms.dataset, x.proven.delivery.hash], ['apples', job.sale.manifestHash]);
  assert.equal(x.read.some((r) => r.includes('Row 3')), false);
  assert.deepEqual(x.states()[0].dispute, { status: 'disputed' }, 'and the commands on this computer know of it');
  await x.shut();
  await x.knowsTheRightPage();
  x.j41.askAgain(job.id);
  await x.open();
  const good = await x.goesTo(id, 'delivered');
  assert.deepEqual([good.reason, good.files.length, x.sent(), x.jobs().length], [null, 1, 1, 1]);
  assert.equal((await x.does(`GET /v1/harness/purchases/${id}/rows`)).rows.length, 20);
  assert.doesNotMatch(x.log, /Row 3|row 1\b|color/);
});

test('a second delivery that is wrong too is only disputed with the proof, and a program that sends none hears why', async (t) => {
  const x = await createDataScene(t);
  x.listedAs = ({ edition }) => ({ edition: { ...edition, rowsRoot: 'ab'.repeat(32) } });
  await x.open();
  const { id } = await x.goesTo((await x.does(POST, x.wish('a'))).id, 'delivered');
  await x.does(`${POST}/${id}/dispute`, { text: 'Row 3 is wrong', sendKey: true });
  x.j41.askAgain(x.jobs()[0].id);
  x.proven = null;
  let p = null;
  await x.until(async () => { p = await x.get(id); return p.state === 'delivered' && x.jobs()[0].sale.deliveryNumber === 2; }, () => JSON.stringify(p));
  assert.equal(p.reason, 'data_wrong');
  const bare = await x.call(`${POST}/${id}/dispute`, { text: 'Still wrong' });
  assert.deepEqual([bare.status, bare.code, bare.body.cause, x.jobs()[0].status], [409, 'wrong_state', 'SALE_PROOF_NEEDED', 'delivered']);
  assert.equal((await x.does(`${POST}/${id}/dispute`, { text: 'Still wrong', sendKey: true })).state, 'disputed');
  assert.equal(x.proven.delivery.hash, x.jobs()[0].sale.manifestHash);
});

test('the file of an order is lost: nothing is ordered or paid a second time, and its owner has to look', async (t) => {
  const x = await createDataScene(t);
  await x.open();
  x.sells = false;
  const { id } = await x.does(POST, x.wish('a'));
  await x.until(async () => (await x.get(id)).jobId, () => 'it isn\'t ordered');
  await x.shut();
  const folder = path.join(x.agentDir, 'data-purchases');
  for (const name of fs.readdirSync(folder)) fs.rmSync(path.join(folder, name), { recursive: true });
  x.sells = true;
  await x.open();
  const p = await x.goesTo(id, 'needs_owner');
  assert.deepEqual([p.cause, x.jobs().length, x.sent(), p.spent], ['PURCHASE_FILE_DAMAGED', 1, 0, '0.00000000']);
});

test('an order is taken back before the seller has answered, and one that never arrived isn\'t made only to be taken back', async (t) => {
  const x = await createDataScene(t);
  await x.open();
  x.sells = false;
  const { id } = await x.does(POST, x.wish('a'));
  await x.until(async () => (await x.get(id)).jobId, () => 'it isn\'t ordered');
  assert.equal((await x.does(`${POST}/${id}/cancel`)).state, 'ended');
  assert.deepEqual([x.jobs()[0].status, x.sent()], ['cancelled', 0]);

  x.front = async ({ at }) => (at === 'POST /v1/jobs' ? 'cut' : undefined);
  const { id: lost } = await x.does(POST, x.wish('b'));
  await x.until(async () => x.asked.filter((at) => at === 'POST /v1/jobs').length > 1, () => 'nothing went out');
  assert.notEqual((await x.does(`${POST}/${lost}/cancel`)).state, 'ended', 'it may have arrived');
  // It is too old by now, and Junction41 never had it.
  let sent = 0;
  x.front = async ({ at }) => (at === 'POST /v1/jobs' && (sent += 1) === 1 ? { status: 400, code: 'INVALID_TIMESTAMP' } : undefined); // a new order would be taken
  await x.until(async () => (await x.get(lost)).state === 'ended', () => 'it doesn\'t end');
  assert.deepEqual([x.jobs().length, x.files().length, sent], [1, 1, 1]);
});

test('a purchase from before every hire was sealed goes on to its end, and says who can read it', async (t) => {
  const x = await createOldDataScene(t);
  const id = await x.boughtBefore('a');
  const waits = await x.boughtBefore('b', { isAnswered: false, limit: 3 });
  await x.open();
  const p = await x.goesTo(id, 'delivered');
  assert.deepEqual([p.spent, p.files.length, x.jobs().length, x.sent()], [p.total, 1, 2, 1]);
  assert.equal(p.readers[0], 'Junction41 can read this order, but not its data');
  assert.equal((await x.does(`${POST}/${id}/dispute`, { text: 'I want it back', sendKey: true })).state, 'disputed');
  assert.match(x.j41.disputes[0].saleKey, /^[0-9a-f]{64}$/, 'and Junction41 gets of it what it got before');
  assert.equal((await x.does(`${POST}/${id}/withdraw`)).state, 'ended');
  await deliverData(x.world, x.jobs()[1]);
  assert.deepEqual([(await x.goesTo(waits, 'delivered')).files.length, x.jobs().length, x.sent()], [1, 2, 2]);
});

test('killed at every step, and started again: one order, one payment, the data', async (t) => {
  await killAtEveryStep({
    least: 16,
    async makeWorld() {
      const x = await createDataScene(t, { rules: [{ effect: 'allow', kind: 'data', modes: ['once'], maxTotal: '5', dailyCap: '1000' }] });
      let count = 0;
      return async (kill, no) => {
        fs.rmSync(path.join(x.dir, 'send-history.json'), { force: true }); // the limits for an hour have tests of their own
        x.coins = no;
        await x.open({ kill, files: '/(purchases|data-purchases|payments)/.*json|/buylist-spend.json' });
        const id = (await x.buy(`k-${no}`).catch(() => null))?.data?.id ?? null;
        await x.until(async () => x.dead || (id && (await x.get(id).catch(() => null))?.state === 'delivered'), () => kill);
        await x.shut();
        const { wasKilled } = x;
        await x.open();
        const p = await x.goesTo((await x.does(POST, x.wish(`k-${no}`))).id, 'delivered', 'needs_owner', 'refused');
        count += 1;
        assert.deepEqual([p.state, p.spent, p.files.length, x.jobs().length, x.sent()], ['delivered', '0.02100000', 1, count, count], `${kill}: ${JSON.stringify(p)}\n${x.log.slice(-1500)}`);
        await x.shut();
        return wasKilled;
      };
    },
  });
});
