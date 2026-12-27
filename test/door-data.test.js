'use strict';
/** A program buys data through the local door: the running dispatcher's own wiring, against a catalog, a seller, a wallet and a Verus node. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createDataScene } = require('./helpers/door-data-scene');
const { killAtEveryStep } = require('./helpers/kill-points');
const { buy, stateOf, filesOf } = require('./helpers/sale-buyer');
const { publish, rowsTo, shelve } = require('./helpers/sale-world');

const POST = 'POST /v1/harness/purchases';

test('a question: its price, the order, one payment, and rows that were checked', async (t) => {
  const x = await createDataScene(t);
  await x.open();
  const price = await x.does(`${POST}/price`, x.wish('a'));
  assert.deepEqual([price.price, price.fee, price.total, price.rows, price.edition, price.needsYes, x.jobs().length], ['0.01300000', '0.00065000', '0.01365000', 13, 1, false, 0]);
  assert.match(price.terms.lines.join(' '), /fee comes back only when the data was wrong/);

  const { id } = await x.does(POST, x.wish('a'));
  assert.equal((await x.does(POST, x.wish('a'))).id, id);
  const p = await x.goesTo(id, 'delivered');
  assert.deepEqual([p.spent, p.reason, p.files.length, p.jobId, x.jobs().length, x.sent()], ['0.01365000', null, 1, x.jobs()[0].view.id, 1, 1]);
  assert.deepEqual(p.next, ['accept', 'dispute', 'rows']);
  assert.ok(Date.parse(p.reviewUntil) > Date.now() + 6 * 24 * 3600_000 && Date.parse(p.deliverySignedAt) > 0);

  const { rows, total, next } = await x.does(`GET /v1/harness/purchases/${id}/rows?limit=5`);
  assert.deepEqual([rows.length, rows[0], total, next], [5, { n: 1, color: 'red', text: 'row 1' }, 13, 5]);
  assert.deepEqual((await x.does(`GET /v1/harness/purchases/${id}/rows?offset=10&limit=5`)).rows.map((r) => r.n), [21, 23, 25]);
  const file = await x.call(`GET /v1/harness/purchases/${id}/files/1`);
  assert.equal(createHash('sha256').update(file.body).digest('hex'), file.headers.get('x-j41-sha256'));
  assert.equal(file.body.toString().split('\n').length, 14);
  assert.equal((await x.call(`${POST}/${id}/messages`, { messageKey: 'm', text: 'hello' })).code, 'wrong_state');
  assert.equal(stateOf(x.world).purchase, id);
  assert.doesNotMatch(x.log, /\[Data\]/); // what goes on with the orders of commands leaves this one alone
});

test('the whole dataset, accepted and reviewed; a dispute can be taken back, and what is over can\'t be disputed', async (t) => {
  const x = await createDataScene(t);
  await x.open();
  const whole = await x.goesTo((await x.does(POST, x.wish('a', { whole: true, question: undefined }))).id, 'delivered');
  assert.deepEqual([whole.whole, (await x.does(`GET /v1/harness/purchases/${whole.id}/rows?offset=20`)).rows.length], [true, 6]);
  assert.equal((await x.does(`${POST}/${whole.id}/dispute`, { text: 'I want it back' })).state, 'disputed');
  const back = await x.does(`${POST}/${whole.id}/withdraw`);
  assert.deepEqual([back.state, back.reason, back.cause], ['ended', 'dispute_withdrawn', null], x.log.slice(-700));

  const { id } = await x.goesTo((await x.does(POST, x.wish('b'))).id, 'delivered');
  const done = await x.does(`${POST}/${id}/accept`);
  assert.deepEqual([done.state, done.next, x.jobs()[1].view.status], ['completed', ['review', 'rows'], 'completed']);
  assert.equal((await x.call(`${POST}/${id}/dispute`, { text: 'no' })).code, 'wrong_state');
  assert.equal((await x.call(`${POST}/${id}/send-back`, { text: 'no' })).code, 'wrong_state');
  assert.equal((await x.does(`GET /v1/harness/purchases/${id}/rows?limit=1`)).rows.length, 1);
});

test('nobody\'s order becomes another one\'s: a person and two programs\' purchases ask the same', async (t) => {
  const x = await createDataScene(t);
  await x.open();
  // The seller really seals the data, which takes as long as the computer needs: so the person's program really waits.
  const mine = await buy(x.world, undefined, { start: Date.now(), now: Date.now, sleep: () => new Promise((go) => { setTimeout(go, 50); }) });
  assert.equal(mine.result.code, 'DATA_READY', mine.result.message);
  x.j41.now = Date.now;
  const { id } = await x.does(POST, x.wish('a'));
  let p = null;
  await x.until(async () => { p = await x.get(id); return p.cause === 'ORDER_OPEN_ALREADY'; }, () => JSON.stringify(p));
  assert.deepEqual([p.state, p.jobId, x.jobs().length, x.sent(), stateOf(x.world).purchase], ['placed', null, 1, 0, undefined]);
  assert.deepEqual(filesOf(x.world).filter((n) => n.endsWith('.json')).length, 1);
  assert.equal((await x.does(`${POST}/${id}/cancel`)).state, 'ended');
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
  const anew = async (edition, price) => {
    await publish(x.world.agentDir, [{ id: 'apples', edition, content: rowsTo(26 + edition), price, wholePrice: '0.5' }]);
    shelve(x.world, 'apples');
  };
  let isFirst = true;
  x.j41.before = async (what) => { if (what === 'number' && isFirst) { isFirst = false; await anew(2, '0.002'); } };
  const p = await x.goesTo((await x.does(POST, x.wish('a'))).id, 'delivered');
  assert.deepEqual([p.total, p.spent, x.jobs().length, x.sent()], ['0.02940000', '0.02940000', 1, 1]);

  x.rules([]);
  const { id } = await x.does(POST, x.wish('b'));
  isFirst = true;
  x.j41.before = async (what) => { if (what === 'number' && isFirst) { isFirst = false; await anew(3, '0.003'); } };
  await x.owner(`POST /v1/owner/approvals/${id}/approve`);
  const again = await x.goesTo(id, 'pending_approval');
  assert.deepEqual([again.reason, again.total, x.jobs().length, x.sent()], ['price_changed', '0.04410000', 1, 1]);
});

test('what can\'t be bought says why, and nothing is ordered; a busy seller keeps nothing', async (t) => {
  const x = await createDataScene(t);
  await x.open();
  for (const [more, reason] of [
    [{ datasetId: 'pears' }, 'not_for_sale'], [{ maxTotal: '0.01364999' }, 'over_max_total'],
    [{ question: { where: [{ field: 'color', op: 'eq', value: 'green' }, { field: 'n', op: 'gte', value: 900 }] } }, 'invalid_request'],
  ]) {
    const p = await x.does(POST, x.wish(`no-${reason}-${JSON.stringify(more).length}`, more));
    assert.deepEqual([p.state, p.reason], ['refused', reason], JSON.stringify([more, p]));
  }
  x.j41.blocked = 'AGENT_OFFLINE';
  const away = await x.does(POST, x.wish('away'));
  assert.deepEqual([away.state, away.reason, away.cause], ['refused', 'seller_unavailable', 'AGENT_OFFLINE']);
  x.j41.blocked = 'SOLD_BY_DATASET'; // that says only that the listing isn't sold as such
  const wrong = await x.buy('weight', { question: { where: [{ field: 'weight', op: 'eq', value: 1 }] } });
  assert.deepEqual([wrong.status, wrong.code, /^question: /.test(wrong.body.error), (await x.does('GET /v1/harness/purchases')).length], [400, 'bad_request', true, 4], 'the program\'s own mistake is said, and isn\'t kept');
  x.j41.before = async (what) => (what === 'price' ? { status: 503, code: 'SELLER_COUNTING', retryAfter: 2 } : undefined);
  const busy = await x.buy('later');
  assert.deepEqual([busy.status, busy.code, x.jobs().length], [503, 'seller_busy', 0]);
  x.j41.before = async () => undefined;
  assert.equal((await x.does(POST, x.wish('later'))).state, 'placed');
});

test('the network\'s confirmation is waited for, whatever it costs, and the seller\'s no ends it', async (t) => {
  const x = await createDataScene(t);
  await x.open();
  x.j41.network.confirmations = 0;
  const { id } = await x.does(POST, x.wish('a'));
  await x.until(() => x.sent() === 1 && x.jobs()[0].view.payment.txid !== null, () => 'no payment');
  const p = await x.get(id);
  assert.deepEqual([p.state, p.files, p.spent], ['paying', [], '0.00000000']);
  for (const txid of x.j41.network.txs.keys()) x.j41.network.txs.set(txid, 1);
  assert.deepEqual([(await x.goesTo(id, 'delivered')).files.length, x.sent()], [1, 1]);

  x.answers = ({ view }) => { Object.assign(view.sale, { stage: 'declined', declineReason: 'too_large', declineNote: null, answerBy: null }); view.status = 'cancelled'; };
  const no = await x.goesTo((await x.does(POST, x.wish('b', { whole: true, question: undefined }))).id, 'refused');
  assert.deepEqual([no.reason, no.cause, no.spent, x.sent()], ['seller_declined', 'too_large', '0.00000000', 1]);
});

test('data that isn\'t what was ordered: no rows and why; a dispute with the key, the right data comes, and opens', async (t) => {
  const x = await createDataScene(t);
  const { deliverData } = require('./helpers/sale-world');
  const { saleKey } = require('../src/sale-key');
  await x.open();
  const keyOfSale = async (job) => (await saleKey(x.world.buyerDir, { buyer: x.world.buyer.iAddress, seller: x.SELLER, sale: job.view.sale.sale })).ivk;
  x.answers = async (job) => deliverData(x.world, job, { ivk: await keyOfSale(job), cheat: ({ content }) => ({ content: new Uint8Array(Buffer.from(Buffer.from(content).toString().replace('row 3"', 'row X"'))) }) });
  const { id } = await x.does(POST, x.wish('a'));
  const p = await x.goesTo(id, 'delivered');
  assert.deepEqual([p.reason, p.files, p.next, Date.parse(p.deliverySignedAt) > 0], ['data_wrong', [], ['dispute'], true]);
  assert.match(p.cause, /^[A-Z_]+/);
  assert.deepEqual([(await x.call(`GET /v1/harness/purchases/${id}/rows`)).code, fs.readdirSync(path.join(x.dir, 'purchases', id, '1'))], ['wrong_state', []]);

  assert.equal((await x.does(`${POST}/${id}/dispute`, { text: 'Row 3 is wrong', sendKey: true })).state, 'disputed');
  assert.match(x.j41.disputes[0].saleKey, /^[0-9a-f]{64}$/);
  const [job] = x.jobs();
  x.isFoundWrong(job);
  await x.comesAgain(job);
  const good = await x.goesTo(id, 'delivered');
  assert.deepEqual([good.reason, good.files.length, x.sent(), x.jobs().length], [null, 1, 1, 1]);
  assert.equal((await x.does(`GET /v1/harness/purchases/${id}/rows`)).rows.length, 13);
  assert.doesNotMatch(x.log, /Row 3|row 1\b|color/);
});

test('the file of an order is lost: nothing is ordered or paid a second time, and its owner has to look', async (t) => {
  const x = await createDataScene(t);
  await x.open();
  x.answers = null;
  const { id } = await x.does(POST, x.wish('a'));
  await x.until(async () => (await x.get(id)).jobId, () => 'it isn\'t ordered');
  await x.shut();
  const folder = path.join(x.world.buyerDir, 'data-purchases');
  for (const name of fs.readdirSync(folder)) fs.rmSync(path.join(folder, name), { recursive: true });
  await require('./helpers/sale-world').deliverData(x.world, x.jobs()[0]);
  await x.open();
  const p = await x.goesTo(id, 'needs_owner');
  assert.deepEqual([p.cause, x.jobs().length, x.sent(), p.spent], ['PURCHASE_FILE_DAMAGED', 1, 0, '0.00000000']);
});

test('killed at every step, and started again: one order, one payment, the data', async (t) => {
  await killAtEveryStep({
    least: 16,
    async makeWorld() {
      const x = await createDataScene(t, { rules: [{ effect: 'allow', kind: 'data', modes: ['once'], maxTotal: '5', dailyCap: '1000' }] });
      let count = 0;
      return async (kill, no) => {
        fs.rmSync(path.join(x.dir, 'send-history.json'), { force: true }); // the limits for an hour have tests of their own
        x.j41.network.coins = [String(no + 1).padStart(2, '0').repeat(32)];
        await x.open({ kill, files: '/(purchases|data-purchases|payments)/.*json|/buylist-spend.json' });
        const id = (await x.buy(`k-${no}`).catch(() => null))?.data?.id ?? null;
        await x.until(async () => x.dead || (id && (await x.get(id).catch(() => null))?.state === 'delivered'), () => kill);
        await x.shut();
        const { wasKilled } = x;
        await x.open();
        const p = await x.goesTo((await x.does(POST, x.wish(`k-${no}`))).id, 'delivered', 'needs_owner', 'refused');
        count += 1;
        assert.deepEqual([p.state, p.spent, p.files.length, x.jobs().length, x.sent()], ['delivered', '0.01365000', 1, count, count], `${kill}: ${JSON.stringify(p)}\n${x.log.slice(-1500)}`);
        await x.shut();
        return wasKilled;
      };
    },
  });
});
