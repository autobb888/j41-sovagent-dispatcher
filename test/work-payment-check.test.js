'use strict';
/**
 * Is a hire paid, before anything begins for it (src/work-payment-check.js)? Junction41 says so; the Verus node and the clock decide what
 * comes of it. That every way to begin asks here is tested in work-payment-wired.test.js.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-work-payment-'));
process.env.HOME = HOME;
process.env.NODE_ENV = 'test';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { blocksFor, createPaymentLook, isPaymentHold, lookAtPayment, partOf, refundKeyOf } = require('../src/work-payment-check');

after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const SELLER = 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D';
const BUYER = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const KEY_OF = { [SELLER]: 'RSellersKey', [BUYER]: 'RBuyersKey' };
const T1 = '11'.repeat(32);
const T2 = '22'.repeat(32);
const ORDERED = 1_765_929_600;
const pays = (to, sats) => ({ valueSat: sats, scriptPubKey: { addresses: [to], hex: `76a914${'0'.repeat(40)}88ac` } });
const payment = (over = {}) => ({ txid: T1, confirmations: 1, blockhash: 'ab', blocktime: ORDERED + 300, vin: [{ addresses: [KEY_OF[BUYER]] }], vout: [pays(SELLER, 5e8)], ...over });
/** One in the mempool has no block, and so no time. */
const fresh = (over = {}) => { const { blockhash, blocktime, ...tx } = payment({ confirmations: undefined, ...over }); return tx; };

let made = 0;
/** A hire of 5 coins that is paid, unless `over` says otherwise. `w.tx` is what the node has of it. */
function scene({ price = 5, tx = payment(), job = {}, source = {}, seller = {}, ...hire } = {}) {
  const w = {
    tx, asked: 0, lines: [], at: ORDERED * 1000 + 400_000, refund: null, other: null, contract: null,
    job: { id: `job-pay-${made += 1}`, payment: { txid: T1, verified: true, kind: 'transparent' }, ...job },
    seller: { id: 'agent-1', address: KEY_OF[SELLER], iAddress: SELLER, ...seller },
    hire: { buyer: BUYER, price, orderedAt: ORDERED, isData: false, ...hire },
  };
  const identity = (who) => ({ primaryaddresses: [KEY_OF[who]], minimumsignatures: 1, revoked: false });
  w.source = {
    describe: () => ({ state: 'configured' }), getHeight: async () => 5000, getIdentityAt: async (who) => identity(who), getIdentityNow: async (who) => ({ iAddress: who, state: identity(who) }),
    getTransaction: async () => { w.asked += 1; if (w.tx instanceof Error) throw w.tx; return w.tx; }, ...source,
  };
  const records = () => ({ jobPaying: () => { if (w.other instanceof Error) throw w.other; return w.other; }, contractPaying: () => w.contract });
  w.look = () => lookAtPayment({ job: w.job, seller: w.seller, source: w.source, ...records(), ...w.hire });
  w.dir = path.join(HOME, w.job.id);
  w.again = () => { w.gate = createPaymentLook({ dir: w.dir, chain: () => w.source, records, refundOf: (key) => { w.askedFor = key; return w.refund; }, log: (line) => w.lines.push(line), now: () => w.at }); };
  w.again();
  w.start = () => w.gate.atStart(w.seller, w.job, w.hire);
  w.pass = (minutes) => { w.at += minutes * 60_000; };
  return w;
}

test('a payment that fits: from the buyer, to this sovagent, enough of it, for this hire', async () => {
  assert.deepEqual(await scene().look(), { is: 'fits' });
  assert.deepEqual(await scene({ tx: payment({ vin: [{ addresses: [BUYER] }], vout: [pays(KEY_OF[SELLER], 2e8), pays('RSomebody', 9e8), pays(SELLER, 3e8)] }) }).look(), { is: 'fits' }, 'in two parts, and by the i-address');
  assert.deepEqual(await scene({ price: 0, job: { payment: null } }).look(), { is: 'fits' }, 'a free one');
  const moved = scene({ seller: { address: 'RKeyFromBefore' }, tx: payment({ vout: [pays(KEY_OF[SELLER], 5e8)] }) });
  assert.deepEqual(await moved.look(), { is: 'fits' }, 'at the key that its identity has now');
});

test('one that doesn\'t fit says what is wrong with it', async () => {
  const wrong = [
    [{ job: { payment: { verified: true } } }, /names no payment/],
    [{ tx: null }, /doesn't show the payment 1111/],
    [{ tx: payment({ txid: T2 }) }, /doesn't show the payment/],
    [{ tx: payment({ confirmations: -1 }) }, /doesn't show the payment/],
    [{ price: 1, tx: payment({ confirmations: 0 }) }, /doesn't show the payment/], // its block was replaced
    [{ tx: payment({ vout: [pays(SELLER, 499999999)] }) }, /pays this sovagent 4\.99999999, and the hire costs 5/],
    [{ tx: payment({ vout: [pays('RSomebody', 5e8)] }) }, /pays this sovagent 0, and/],
    [{ tx: payment({ vin: [{ addresses: ['RSomebody'] }] }) }, /wasn't made by the buyer/],
    [{ tx: payment({ vin: [] }) }, /doesn't say who made it/],
    [{ tx: payment({ blocktime: ORDERED - 901 }) }, /was made on .* and the hire was only ordered on/],
  ];
  for (const [over, why] of wrong) {
    const is = await scene(over).look();
    assert.equal(is.is, 'doesnt', String(why));
    assert.match(is.why, why);
  }
  const used = scene();
  used.other = 'job-of-before';
  assert.match((await used.look()).why, new RegExp(`stands at two jobs, job-of-before and ${used.job.id}, and it can only be for one`));
  used.other = used.job.id;
  assert.equal((await used.look()).is, 'fits', 'noted for this very job');
  used.contract = 'contract-1';
  assert.match((await used.look()).why, /was made for the access contract contract-1/);
});

test('it is as deep as Junction41 waits for one of its size, the fee counted in', async () => {
  assert.deepEqual([1.9, 1.91, 9.52, 9.53].map((price) => blocksFor(price, {})), [0, 1, 1, 6]);
  assert.equal(blocksFor(0.1, { isData: true }), 1, 'data is the buyer\'s for good');
  assert.deepEqual(await scene({ price: 1, tx: fresh() }).look(), { is: 'fits' });
  for (const [over, why] of [[{ price: 5, tx: fresh() }, /0 confirmations, and it needs 1/], [{ price: 1, tx: fresh(), isData: true }, /0 confirmations, and it needs 1/], [{ price: 20, tx: payment({ confirmations: 5, vout: [pays(SELLER, 20e8)] }) }, /5 confirmations, and it needs 6/]]) {
    assert.match((await scene(over).look()).why, why);
  }
});

test('from a private address nobody sees who paid: the buyer signed that, and the rest still has to fit', async () => {
  const shielded = { job: { id: 'job-private', payment: { txid: T1, verified: true, kind: 'shielded' } } };
  assert.deepEqual(await scene({ ...shielded, tx: payment({ vin: [] }) }).look(), { is: 'fits' });
  assert.match((await scene({ ...shielded, tx: payment({ vin: [], vout: [pays(SELLER, 1e8)] }) }).look()).why, /pays this sovagent 1,/);
  assert.match((await scene({ ...shielded, tx: payment({ vin: [{ addresses: ['RSomebody'] }] }) }).look()).why, /wasn't made by the buyer/, 'and one that does say who made it is held against that');
});

test('a node that can\'t say who made it gives no answer, and that is no yes', async () => {
  const tx = payment({ vin: [{ txid: T2, vout: 0 }] });
  const unnamed = (before) => scene({ source: { getTransaction: async (id) => (id === T1 ? tx : before) } });
  assert.deepEqual([(await unnamed(null).look()).is, (await unnamed(null).start()).code], ['no_answer', 'HIRE_PAYMENT_UNCHECKED']);
  const before = (who) => ({ txid: T2, vout: [{ scriptPubKey: { addresses: [who] } }] });
  assert.deepEqual([(await unnamed(before(KEY_OF[BUYER])).look()).is, (await unnamed(before('RSomebody')).look()).is], ['fits', 'doesnt']);
});

test('a node some seconds behind: nothing is shown to the owner, and the hire begins once it has the payment', async () => {
  const w = scene({ tx: null });
  const first = await w.start();
  assert.deepEqual([first.ok, first.isQuiet], [false, true]);
  w.pass(1);
  w.tx = payment();
  assert.deepEqual(await w.start(), { ok: true });
  assert.equal(w.lines.filter((l) => /hasn't begun yet/.test(l)).length, 1);
});

test('after 10 minutes without it the hire is held, whatever it costs, and begins by itself if it comes after all', async () => {
  for (const price of [0.5, 5]) {
    const w = scene({ price, tx: null });
    assert.equal((await w.start()).isQuiet, true);
    w.pass(9);
    assert.equal((await w.start()).isQuiet, true);
    w.pass(1);
    const held = await w.start();
    assert.deepEqual([held.ok, held.code, held.isQuiet], [false, 'HIRE_PAYMENT_NOT_THERE', undefined]);
    assert.equal(isPaymentHold(held), true);
    assert.match(held.message, /^Junction41 says that it is paid, and that can't be seen: .* begins by itself once it can$/);
    w.tx = payment();
    assert.deepEqual(await w.start(), { ok: true });
  }
});

test('no answer: work below 2 coins begins, from 2 on it waits, and data waits whatever it costs', async () => {
  const away = new Error('ECONNREFUSED');
  const small = scene({ price: 1.99, tx: away });
  assert.deepEqual(await small.start(), { ok: true });
  assert.match(small.lines.join('\n'), /did not answer .*It costs less than 2, so it begins on Junction41's word/);
  for (const over of [{ price: 2 }, { price: 1.99, isData: true }, { price: 0.0001, isData: true }]) {
    const w = scene({ ...over, tx: away });
    const held = await w.start();
    assert.deepEqual([held.ok, held.code, held.isQuiet], [false, 'HIRE_PAYMENT_UNCHECKED', undefined], JSON.stringify(over));
    w.tx = payment();
    assert.equal((await w.start()).ok, false, 'one that is away isn\'t asked about each hire');
    assert.equal(w.asked, 1);
    w.pass(1);
    assert.deepEqual(await w.start(), { ok: true });
  }
});

test('Junction41 doesn\'t say whether another hire has this payment on record: this hire waits, a small one too, and the node is asked about the next one all the same', async () => {
  const { NoAnswer } = require('../src/job-payment-notes');
  const w = scene({ price: 1.99 });
  const { hire, job } = w;
  w.other = new NoAnswer('Junction41 did not say it');
  const held = await w.start();
  assert.deepEqual([held.ok, held.code], [false, 'HIRE_PAYMENT_UNCHECKED']);
  assert.match(held.message, /Junction41 did not say it/);
  w.other = null;
  Object.assign(w, { job: { ...job, id: `${job.id}-next` }, hire: { ...hire, price: 5 } });
  assert.deepEqual(await w.start(), { ok: true });
  Object.assign(w, { job, hire });
  assert.deepEqual(await w.start(), { ok: true });
});

test('a payment that another hire has begun with here: the owner hears of it at once, and the buyer which one it was, if that is theirs', async () => {
  const { keepParty } = require('../src/job-parties');
  for (const [who, named] of [[BUYER, true], [SELLER, false], [null, false]]) {
    const first = scene({ price: 1 });
    assert.deepEqual(await first.start(), { ok: true });
    if (who) keepParty(first.dir, 'taken', first.job.id, { who });
    first.other = first.job.id;
    Object.assign(first, { job: { ...first.job, id: `${first.job.id}-next` } });
    const no = await first.start();
    assert.deepEqual([no.ok, no.code, no.isQuiet], [false, 'HIRE_PAYMENT_TAKEN', undefined]);
    assert.ok(no.message.includes(first.other) && no.message.includes(T1), no.message);
    assert.match(no.toBuyer, new RegExp(`^This hire hasn't begun\\. Junction41 has the payment ${T1} for it, and that one was taken for ${named ? `your hire ${first.other}` : 'another hire'}, which has begun already\\. One payment pays for one hire\\. If you paid for ${named ? 'both' : 'this one'}, write me`));
    assert.equal(no.toBuyer.includes(first.other), named, 'nobody reads the number of somebody else\'s hire');
  }
});

test('a node that said no and is away then: that is no yes', async () => {
  const w = scene({ price: 1, tx: null });
  await w.start();
  w.tx = new Error('ECONNREFUSED');
  w.pass(1);
  assert.equal((await w.start()).ok, false);
  w.pass(10);
  assert.equal((await w.start()).code, 'HIRE_PAYMENT_NOT_THERE');
});

test('what fits is settled for good, also after a restart, and only for this payment', async () => {
  const w = scene();
  await w.start();
  w.tx = null;
  w.again();
  assert.deepEqual(await w.start(), { ok: true });
  assert.equal(w.asked, 1);
  w.job.payment.txid = T2;
  assert.equal((await w.start()).ok, false, 'another payment is another question');
});

test('where no node looks up payments Junction41\'s word counts, and that is said once', async () => {
  for (const source of [{ getTransaction: undefined }, { getTransaction: async () => { throw Object.assign(new Error('Method not found'), { code: 'CHAIN_RPC_ERROR', rpcCode: -32601 }); } }]) {
    const w = scene({ source, price: 50, isData: true });
    assert.deepEqual([await w.start(), await w.start()], [{ ok: true }, { ok: true }]);
    assert.equal(w.lines.filter((l) => /No Verus node here looks up payments/.test(l)).length, 1);
    w.source.getTransaction = async () => null;
    assert.equal((await w.start()).ok, false, 'that isn\'t kept: a node that is set later is asked');
  }
});

test('the owner\'s two ways out: it begins without the payment, or its refund waits in their list', async () => {
  const w = scene({ tx: null });
  assert.equal(w.gate.allow(w.job.id), false, 'nothing is held');
  await w.start();
  assert.equal(w.gate.allow(w.job.id), true);
  w.again();
  assert.deepEqual(await w.start(), { ok: true });

  const back = scene();
  back.refund = 'waits';
  assert.deepEqual([(await back.start()).code, (await back.start()).isQuiet], ['HIRE_REFUND_WAITS', true]);
  back.refund = 'rejected';
  back.tx = null;
  assert.deepEqual(await back.start(), { ok: true });

  const data = scene({ tx: null, isData: true });
  await data.start();
  assert.equal(data.gate.allow(data.job.id), false, 'data can\'t be taken back');
  assert.equal((await data.start()).ok, false);
});

// ── what is paid on top of a hire: a rework, or extra time ──

const T3 = '33'.repeat(32);
const HOUR = 3600;
const line = (over = {}) => ({ id: 'e-1', agentTxid: T2, createdAt: new Date((ORDERED + HOUR) * 1000).toISOString(), ...over });
/** The hire is paid with T1 and has begun; for 5 more coins the node has `tx`. */
function onTop({ what = 'rework', row = line(), no = null, price = 5, ...over } = {}) {
  const part = partOf(what, row, { no, price });
  return scene({ tx: payment({ txid: part.txid, blocktime: ORDERED + 2 * HOUR }), part, ...over });
}

test('before a helper is hired the payment of the main hire is in a block, whatever it costs, and no other word counts', async () => {
  const says = async (over, set = () => {}) => {
    const w = scene(over);
    await set(w);
    const is = await w.gate.inBlock(w.seller, w.job, w.hire);
    return [is.ok, is.code ?? null, is.message ?? ''];
  };
  assert.deepEqual(await says({ price: 1 }), [true, null, '']);
  assert.deepEqual(await says({}), [true, null, '']);

  const no = [
    [{ price: 1, tx: fresh() }, 'HIRE_PAYMENT_NOT_THERE', /0 confirmations, and it needs 1/], // one of 1 coin begins at once
    [{ price: 20, tx: payment({ confirmations: 5, vout: [pays(SELLER, 20e8)] }) }, 'HIRE_PAYMENT_NOT_THERE', /5 confirmations, and it needs 6/],
    [{ price: 1, tx: null }, 'HIRE_PAYMENT_NOT_THERE', /doesn't show the payment/],
    [{ price: 1, tx: new Error('it is away') }, 'HIRE_PAYMENT_UNCHECKED', /did not answer/], // and that one begins on Junction41's word
    [{ price: 1, source: { getTransaction: undefined } }, 'HIRE_PAYMENT_UNCHECKED', /No Verus node here looks up payments/],
    [{ price: 0, job: { payment: null } }, 'HIRE_PAYMENT_NOT_THERE', /costs nothing/],
  ];
  for (const [over, code, why] of no) {
    const [ok, is, message] = await says(over);
    assert.deepEqual([ok, is], [false, code], String(why));
    assert.match(message, why);
  }

  const begun = async (w) => { // the owner had it begin without the payment
    await w.start();
    w.pass(11);
    await w.start();
    assert.equal(w.gate.allow(w.job.id), true);
    assert.deepEqual(await w.start(), { ok: true });
  };
  assert.deepEqual((await says({ tx: null }, begun)).slice(0, 2), [false, 'HIRE_PAYMENT_NOT_THERE']);
  assert.deepEqual((await says({}, (w) => { w.refund = 'waits'; })).slice(0, 2), [false, 'HIRE_REFUND_WAITS'], 'its money goes back');
  assert.deepEqual(await says({}, (w) => { w.refund = 'rejected'; }), [true, null, ''], 'the owner keeps it');
  assert.deepEqual((await says({ tx: null }, (w) => { w.refund = 'rejected'; })).slice(0, 2), [false, 'HIRE_PAYMENT_NOT_THERE']);
  assert.deepEqual((await says({ price: 1 }, async (w) => { await w.start(); w.tx = null; })).slice(0, 2), [false, 'HIRE_PAYMENT_NOT_THERE'], 'its block was replaced after the hire began');
});

test('a rework and extra time have a payment of their own: another price, another transaction, made after they were asked for', async () => {
  assert.deepEqual(await onTop().start(), { ok: true });
  assert.deepEqual(await onTop({ what: 'more' }).start(), { ok: true });
  const w = onTop({ job: { payment: { txid: T1, kind: 'shielded' } } });
  assert.deepEqual(await w.start(), { ok: true });
  for (const [over, why] of [
    [{ row: line({ agentTxid: null }) }, /names no payment/], [{ row: null }, /names no payment/],
    [{ row: line({ agentTxid: T1 }) }, /made for the hire itself/],
    [{ price: 6 }, /pays this sovagent 5, and the rework costs 6\./], [{ what: 'more', price: 6 }, /and the extra time costs 6\./],
    [{ tx: payment({ txid: T2 }) }, /and the rework was only ordered on/],
    [{ tx: payment({ txid: T2, blocktime: ORDERED + 2 * HOUR, vin: [] }), job: { payment: { txid: T1, kind: 'shielded' } } }, /doesn't say who made it/],
  ]) {
    const x = onTop(over);
    await x.start();
    x.pass(11);
    const no = await x.start();
    assert.equal(no.code, 'HIRE_PAYMENT_NOT_THERE', JSON.stringify(no));
    assert.match(no.message, why);
    assert.match(no.message, over.what === 'more' ? /^Junction41 says that the extra time is paid/ : /^Junction41 says that the rework is paid/);
    assert.equal(no.part, x.hire.part);
  }
});

test('one transaction counts for one of them only, and for each rework of a hire anew', async () => {
  const w = onTop({ no: 1 });
  assert.deepEqual(await w.start(), { ok: true });
  w.asked = 0;
  w.again();
  assert.deepEqual([await w.start(), w.asked], [{ ok: true }, 0], 'it is noted');
  const as = async (part) => { w.hire = { ...w.hire, part }; await w.start(); w.pass(11); return (await w.start()).message; };
  assert.match(await as(partOf('more', line({ id: 'e-2', amount: 5 }))), /made for another rework of this hire/);
  assert.match(await as(partOf('rework', line({ amount: 5 }), { no: 2 })), /made for another rework of this hire/, 'Junction41 names the first one again');
  w.hire = { ...w.hire, part: null };
  w.tx = payment();
  assert.deepEqual(await w.start(), { ok: true });
  w.hire = { ...w.hire, part: partOf('rework', line({ amount: 5 }), { no: 1 }) };
  w.asked = 0;
  assert.deepEqual([await w.start(), w.asked], [{ ok: true }, 0], 'the note of the hire leaves the others');
});

test('the owner\'s word is for the one that is held, and its refund has a line of its own', async () => {
  const w = onTop({ tx: null });
  await w.start();
  assert.equal(w.askedFor, refundKeyOf(w.hire.part));
  assert.deepEqual([w.gate.allow(w.job.id), w.gate.allow(w.job.id, w.hire.part)], [false, true], 'the hire itself isn\'t held');
  assert.deepEqual(await w.start(), { ok: true });
  w.refund = 'waits';
  w.hire = { ...w.hire, part: partOf('more', line({ id: 'e-2', agentTxid: T3, amount: 5 })) };
  assert.deepEqual([(await w.start()).code, w.askedFor], ['HIRE_REFUND_WAITS', 'extra:e-2']);
});

test('when it was asked for: a time without a zone is UTC, and an id that is none is not used', () => {
  assert.equal(partOf('more', { id: 'e-1', createdAt: '2025-12-17 01:00:00.123' }).orderedAt, Date.parse('2025-12-17T01:00:00.123Z') / 1000);
  assert.equal(partOf('more', { id: 'e-1', createdAt: '2025-12-17 03:00:00+02' }).orderedAt, Date.parse('2025-12-17T01:00:00Z') / 1000);
  assert.deepEqual([partOf('more', { id: '../x', createdAt: 'soon' }).id, partOf('more', { id: 'e' }).orderedAt], ['more', null]);
});
