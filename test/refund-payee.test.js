'use strict';
/**
 * Whom a refund of a job goes to (src/refund-payee.js). Junction41 names the buyer, their address and their payment; the order that
 * was taken here and the Verus node decide. The last tests go through `refunds approve`, the drain and the sweep themselves.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-refund-payee-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.NODE_ENV = 'test';
process.env.J41_NETWORK = process.env.J41_NETWORK || 'verustest';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { keepBuyer, noteOlderBuyer, refundPayeeHold, notePaidBack } = require('../src/refund-payee');

const DIR = path.join(HOME, '.j41', 'dispatcher');
const SELLER = 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D';
const BUYER = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const THIEF = 'iThiefXXXXXXXXXXXXXXXXXXXXXXXXXXXX';
const KEY_OF = { [BUYER]: 'RBuyersKey', [THIEF]: 'RThiefsKey' };
const T1 = '11'.repeat(32);
const T2 = '22'.repeat(32);
const NODE = 'the Verus node that this computer asks';
const p2pkh = `76a914${'0'.repeat(40)}88ac`;
const at = (ms) => Math.floor(ms / 1000);
const paid = (txid, from, sats, over = {}) => ({ txid, confirmations: 20, blocktime: at(Date.now()), vin: [{ addresses: [from] }], vout: [{ valueSat: sats, scriptPubKey: { addresses: [SELLER], hex: p2pkh } }], ...over });

let jobs = 0;
/** One refund as Junction41 tells it and as the node sees it: all of it fits, unless `over` says otherwise. */
function scene({ job = {}, entry = {}, source = {}, node = {}, extensions = [], noted = BUYER, height = 5000, ...more } = {}) {
  const id = `job-payee-${jobs += 1}`;
  const s = {
    id,
    job: { id, buyerVerusId: BUYER, payment: { txid: T1 }, ...job },
    txs: { [T1]: paid(T1, KEY_OF[BUYER], 5e8), [T2]: paid(T2, KEY_OF[BUYER], 1e8) },
    asked: [],
    seen: {},
  };
  const identity = (who) => ({ primaryaddresses: [KEY_OF[who]], minimumsignatures: 1, revoked: false, ...node });
  const o = {
    dir: fs.mkdtempSync(path.join(HOME, 'd-')),
    source: {
      getHeight: async () => 5000,
      getIdentityNow: async (who) => { s.asked.push(who); return { iAddress: who, name: null, state: identity(who) }; },
      getIdentityAt: async (who) => identity(who),
      getTransaction: async (txid) => s.txs[txid] || null,
      ...source,
    },
    client: { getJob: async () => s.job, getExtensions: async () => extensions },
    height: async () => height,
    key: id,
    entry: { refundAmount: 5, buyerAddress: BUYER, orphan: {}, ...entry },
    own: ['RSellersKey', SELLER],
    jobPaying: () => null,
    contractPaying: () => null,
    seen: s.seen,
    ...more,
  };
  if (noted) keepBuyer(o.dir, { id, buyerVerusId: noted, amount: 5 });
  return Object.assign(s, { o, why: (over = {}) => refundPayeeHold({ ...o, run: {}, ...over }) });
}

test('it goes to the buyer whose order was taken, at their identity or at its own key, and nowhere else', async () => {
  const own = scene();
  assert.equal(await own.why(), null);
  assert.deepEqual(own.asked, [], 'their identity\'s own address is known without a question');
  assert.deepEqual(own.seen, { jobId: own.id, txids: [T1], got: 500000000n });
  const theirKey = scene({ entry: { buyerAddress: KEY_OF[BUYER] } });
  assert.deepEqual([await theirKey.why(), theirKey.seen.to], [null, KEY_OF[BUYER]]);
  // Somebody else's address, or a key of theirs that can't spend alone: it goes to their identity's own address.
  for (const [address, node] of [[KEY_OF[THIEF], {}], ['RKeyFromBefore', {}], [KEY_OF[BUYER], { minimumsignatures: 2 }]]) {
    const s = scene({ node, entry: { buyerAddress: address } });
    assert.deepEqual([await s.why(), s.seen.to], [null, BUYER], address);
  }
  assert.equal(await scene({ node: { minimumsignatures: 2 } }).why(), null);
});

test('a buyer who revoked their identity: held, and at the seller\'s word it goes to the i-address, never to a key', async () => {
  assert.equal(await scene({ node: { revoked: true } }).why(), null, 'their i-address is safe');
  const s = scene({ node: { revoked: true }, entry: { buyerAddress: KEY_OF[BUYER] } });
  assert.equal(await s.why(), `the buyer has revoked their identity, so somebody else may have the key of ${KEY_OF[BUYER]}. Only their i-address ${BUYER} is safe: they can spend what is there once they have recovered the identity. At your word it goes there`);
  assert.equal(s.seen.to, BUYER);
  // While nobody can say whose the address is, the seller's word sends it to the i-address too.
  for (const source of [{ getIdentityNow: async () => { throw new Error('ECONNREFUSED'); } }, { getIdentityNow: undefined }]) {
    const away = scene({ source, entry: { buyerAddress: KEY_OF[BUYER] } });
    assert.ok(await away.why());
    assert.equal(away.seen.to, BUYER);
  }
});

test('a stranded payment goes back like a job\'s refund: to the key it came from while that is the buyer\'s, else to their i-address', async () => {
  const of = (address, more = {}) => {
    const s = scene({ entry: { legId: 'ext:1', strandedTxid: T2, refundAmount: 1, buyerAddress: address, orphan: { buyerVerusId: BUYER } }, key: 'stranded:ext:1', ...more });
    s.o.entry.strandedJobId = s.id;
    return s;
  };
  const good = of(KEY_OF[BUYER]);
  assert.deepEqual([await good.why(), good.seen.to], [null, KEY_OF[BUYER]]);
  // They had this key when they paid, and have another one now. Junction41 records a refund at their i-address as well.
  const changed = of('ROldKey');
  changed.o.source.getIdentityAt = async () => ({ primaryaddresses: ['ROldKey'] });
  changed.txs[T2] = paid(T2, 'ROldKey', 1e8);
  assert.deepEqual([await changed.why(), changed.seen.to, changed.seen.gaveUp], [null, BUYER, true]);
  const revoked = of(KEY_OF[BUYER], { node: { revoked: true } });
  assert.match(await revoked.why(), /^the buyer has revoked their identity, so somebody else may have the key of RBuyersKey\. Only their i-address/);
  assert.equal(revoked.seen.to, BUYER);
  // It came from a wallet that never was their identity's, as an exchange's: the seller is asked, and it never goes to that wallet.
  const wallet = of('RExchange');
  wallet.txs[T2] = paid(T2, 'RExchange', 1e8);
  assert.equal(await wallet.why(), `the payment ${T2} was not made by the buyer ${BUYER}`);
  assert.deepEqual([wallet.seen.to, wallet.seen.gaveUp], [BUYER, true]);
});

test('Junction41 names another buyer than the one whose order was taken, or none', async () => {
  const thief = { job: { buyerVerusId: THIEF }, entry: { buyerAddress: THIEF } };
  assert.equal(await scene(thief).why(), `Junction41 names ${THIEF} as the buyer, and the order was taken from ${BUYER}`);
  // An order that nobody took here, paid by somebody else.
  assert.equal(await scene({ ...thief, noted: null }).why(), `the payment ${T1} was not made by the buyer ${THIEF}`);
  assert.equal(await scene({ job: { buyerVerusId: undefined }, noted: null }).why(), 'Junction41 names no buyer for this job');
  assert.equal(await scene({ job: { buyerVerusId: undefined } }).why(), null, 'the note knows them');
  assert.equal(await scene({ job: { id: 'another-job' } }).why(), 'Junction41 answered with another job');
  const torn = scene();
  fs.writeFileSync(path.join(torn.o.dir, 'taken', `${torn.id}.json`), '{"v":1');
  assert.match(await torn.why(), /^whose order this was can't be read \(.*\.json\)$/);
});

test('the node has to show the money: from this buyer, to this seller, deep enough, and not less than goes back', async () => {
  const of = (tx, more) => { const s = scene(more); s.txs[T1] = tx; return s.why(); };
  assert.equal(await of(paid(T2, KEY_OF[BUYER], 5e8)), `${NODE} does not show the payment ${T1} that Junction41 reports`, 'another one than was asked for');
  assert.equal(await of(null), `${NODE} does not show the payment ${T1} that Junction41 reports`);
  assert.equal(await of(paid(T1, KEY_OF[BUYER], 5e8, { confirmations: 5 })), `${NODE} shows the payment ${T1} with 5 confirmations; a refund waits for 6`);
  assert.equal(await of(paid(T1, 'RSomebody', 5e8)), `the payment ${T1} was not made by the buyer ${BUYER}`);
  assert.equal(await of(paid(T1, KEY_OF[BUYER], 499999999)), `${NODE} shows that you received 4.99999999 for this job: this refund asks for 5`);
  assert.match(await of(paid(T1, KEY_OF[BUYER], 5e8, { vout: [{ valueSat: 5e8, scriptPubKey: { addresses: [THIEF], hex: p2pkh } }] })), /you received 0 for this job/);
  assert.equal(await scene({ job: { payment: null } }).why(), 'Junction41 names no payment for this job');
  assert.equal(await scene({ entry: { refundAmount: 'x' } }).why(), 'its amount can\'t be read');
  // A payment from a shielded note names nobody. That this buyer's order was taken here says nothing of who paid for it.
  const shielded = paid(T1, '', 5e8, { vin: [] });
  for (const noted of [BUYER, null]) assert.equal(await of(shielded, { noted }), `${NODE} doesn't say who made the payment ${T1}. It may have come from a private address`);
  const twice = scene({ jobPaying: async () => 'job-other' });
  assert.equal(await twice.why(), `the payment ${T1} stands at two jobs, job-other and ${twice.id}, and it can only be for one of them`);
  assert.equal(await scene({ contractPaying: () => 'c-1' }).why(), `the payment ${T1} was made for the access contract c-1, not for this job`);
  assert.equal(await scene({ jobPaying: () => { throw new Error('torn'); } }).why(), 'it couldn\'t be checked (torn)');
});

test('a node that doesn\'t name who paid: the transactions that the payment spends say it, and what stays unknown is held', async () => {
  const [IN1, IN2] = ['aa'.repeat(32), 'bb'.repeat(32)];
  const spends = (...vin) => paid(T1, '', 5e8, { vin });
  const from = (...who) => ({ vout: who.map((a) => ({ valueSat: 1e8, scriptPubKey: { addresses: [a] } })) });
  const of = async (tx, before) => {
    const s = scene();
    Object.assign(s.txs, { [T1]: tx }, Object.fromEntries(Object.entries(before).map(([txid, t]) => [txid, { txid, ...t }])));
    return s.why();
  };
  const unknown = `${NODE} doesn't say who made the payment ${T1}. It may have come from a private address`;
  const another = `the payment ${T1} was not made by the buyer ${BUYER}`;
  // The reviewer's case: this buyer's order was taken, and Junction41 names a payment that somebody else made.
  assert.equal(await of(spends({ txid: IN1, vout: 0 }), { [IN1]: from('RSomebody') }), another);
  assert.equal(await of(spends({ txid: IN1, vout: 1 }), { [IN1]: from('RSomebody', KEY_OF[BUYER]) }), null);
  assert.equal(await of(spends({ txid: IN1, vout: 0 }), { [IN1]: from(BUYER) }), null, 'from their identity\'s own address');
  assert.equal(await of(spends({ txid: IN1, vout: 0 }, { txid: IN2, vout: 0 }), { [IN1]: from('RSomebody'), [IN2]: from(KEY_OF[BUYER]) }), null);
  assert.equal(await of(spends({ txid: IN1, vout: 0 }), {}), unknown, 'the node doesn\'t have it');
  assert.equal(await of(spends({ txid: IN1, vout: 7 }), { [IN1]: from(KEY_OF[BUYER]) }), unknown, 'there is no such output');
  assert.equal(await of(spends({ txid: IN1, vout: 0 }), { [IN1]: { vout: [{ valueSat: 1e8, scriptPubKey: { addresses: [KEY_OF[BUYER]] } }], txid: IN2 } }), unknown, 'another transaction than was asked for');
  assert.equal(await of(spends({ txid: IN1, vout: 0 }, { txid: IN2, vout: 0 }), { [IN1]: from('RSomebody') }), unknown, 'the other half may be theirs');
  assert.equal(await of(spends({ coinbase: '00' }), {}), unknown);
  // One of very many pieces: the node isn't asked for ever.
  const many = Array.from({ length: 500 }, (_, i) => ({ txid: i.toString(16).padStart(64, '0'), vout: 0 }));
  const s = scene();
  s.txs[T1] = spends(...many);
  let asked = 0;
  s.o.source.getTransaction = async (txid) => { asked += 1; return txid === T1 ? s.txs[T1] : { txid, ...from('RSomebody') }; };
  assert.equal(await s.why(), unknown);
  assert.ok(asked <= 101, String(asked));
  s.o.source.getTransaction = async (txid) => { if (txid !== T1) throw new Error('ECONNREFUSED'); return s.txs[T1]; };
  assert.equal(await s.why(), `${NODE} did not answer (ECONNREFUSED)`);
});

test('a payment that is older than the order isn\'t returned for it', async () => {
  const of = (minutes, more) => { const s = scene(more); s.txs[T1] = paid(T1, KEY_OF[BUYER], 5e8, { blocktime: at(Date.now() - minutes * 60_000) }); return s; };
  assert.match(await of(16).why(), new RegExp(`^the payment ${T1} was made on 20.* UTC, and the order was only taken here on 20.* UTC$`));
  assert.equal(await of(14).why(), null, 'clocks differ, and a block is written a little after it was begun');
  const silent = scene();
  delete silent.txs[T1].blocktime;
  assert.equal(await silent.why(), `${NODE} doesn't say when the payment ${T1} was made`);
  // Taken by a version that didn't note it: the note was written later than the order.
  const older = of(60 * 24, { noted: null });
  noteOlderBuyer(older.o.dir, older.id, BUYER);
  assert.equal(await older.why(), null);
  assert.equal(await of(60 * 24, { noted: null }).why(), null, 'without a note only who paid counts');
});

test('an extension counts with the job, and a stranded payment stands by itself', async () => {
  const both = { entry: { refundAmount: 6 } };
  assert.match(await scene(both).why(), /you received 5 for this job: this refund asks for 6/);
  assert.equal(await scene({ ...both, extensions: [{ id: 'x1', agentTxid: T2 }] }).why(), null);
  const leg = { legId: 'ext:1', strandedTxid: T2, refundAmount: 1, orphan: { buyerVerusId: BUYER } };
  const of = (over = {}, more = {}) => { const s = scene({ entry: { ...leg, ...over }, client: {}, key: 'stranded:ext:1', ...more }); s.o.entry.strandedJobId = s.id; return s; };
  const good = of();
  assert.deepEqual([await good.why(), good.seen.txids], [null, [T2]]);
  assert.match(await of({ orphan: { buyerVerusId: THIEF }, buyerAddress: THIEF }).why(), /the order was taken from/);
  assert.match(await of({ refundAmount: 2 }).why(), /you received 1 for this job: this refund asks for 2/);
});

test('a payment is given back once, whatever Junction41 calls the second time', async () => {
  const s = scene();
  assert.equal(await s.why(), null);
  assert.equal(notePaidBack(s.o.dir, s.id, s.seen, 5), null);
  assert.equal(await s.why(), null, 'the same refund, sent again after a failure, is no second one');
  assert.equal(await s.why({ key: 'stranded:hire:1', entry: { ...s.o.entry, legId: 'hire:1', strandedJobId: s.id, strandedTxid: T1, orphan: { buyerVerusId: BUYER } } }),
    `${NODE} shows that you received 5 for this job, and 5 of it is in another refund (${s.id}): this refund asks for 5`);
  // Two that were both looked at before either was sent.
  assert.match(notePaidBack(s.o.dir, 'stranded:hire:1', s.seen, 5), /5 of it is in another refund/);
  // Half and half fits; the owner's word is theirs, and is noted too.
  const half = scene();
  assert.equal(notePaidBack(half.o.dir, 'a', { txids: [T1], got: 500000000n }, 2.5), null);
  assert.equal(notePaidBack(half.o.dir, 'b', { txids: [T1], got: 500000000n }, 2.5), null);
  assert.equal(notePaidBack(half.o.dir, 'c', { txids: [T1], got: 500000000n }, 1, { isOwnersWord: true }), null);
  assert.match(notePaidBack(half.o.dir, 'd', { txids: [T1], got: 700000000n }, 2), /and 6 of it is in another refund/);
  fs.writeFileSync(path.join(half.o.dir, 'paid-back', `${T1}-torn.json`), '{');
  assert.match(notePaidBack(half.o.dir, 'e', { txids: [T1], got: 900000000n }, 1), /^what goes back couldn't be noted/);
  assert.match(await half.why(), /^it couldn't be checked/);
});

test('at the seller\'s word while Junction41 is silent: what goes back is noted under the job, and counts against its next refund', async () => {
  const s = scene({ extensions: [{ id: 'x1', agentTxid: T2 }] });
  const silent = { getJob: async () => { throw new Error('503'); } };
  assert.equal(await s.why({ client: silent }), 'Junction41 did not answer (503)');
  assert.equal(notePaidBack(s.o.dir, s.id, s.seen, 5, { isOwnersWord: true }), null);
  assert.equal(await s.why(), null, 'the same refund, sent again after a failure, is no second one');
  // 6 was paid for the job, and 5 of it went back. Another job isn't touched.
  const leg = (refundAmount, legId = 'ext:1') => ({ key: `stranded:${legId}`, entry: { legId, strandedJobId: s.id, strandedTxid: T2, refundAmount, buyerAddress: BUYER, orphan: { buyerVerusId: BUYER } }, seen: {} });
  const one = leg(1);
  assert.equal(await s.why(one), null);
  // A node that looks up nothing: nobody knows which payment that was, so no other one goes back by itself.
  assert.equal(await s.why({ ...leg(1, 'ext:3'), source: { ...s.o.source, getTransaction: undefined } }), `the refund ${s.id} returns the same payment`);
  assert.equal(notePaidBack(s.o.dir, one.key, one.seen, 1), null);
  assert.match(await s.why(leg(1, 'ext:2')), /you received 6 for this job, and 6 of it is in another refund/);
  // Both were looked at before either was sent: the second waits, and is looked at again.
  const u = scene({ extensions: [{ id: 'x1', agentTxid: T2 }] });
  const late = leg(1);
  late.entry.strandedJobId = u.id;
  assert.equal(await u.why(late), null);
  assert.equal(notePaidBack(u.o.dir, u.id, { jobId: u.id }, 5, { isOwnersWord: true }), null);
  assert.match(notePaidBack(u.o.dir, late.key, late.seen, 1), /5 of it is in another refund/);
  const other = scene({ dir: s.o.dir, job: { payment: { txid: '33'.repeat(32) } } });
  other.txs['33'.repeat(32)] = paid('33'.repeat(32), KEY_OF[BUYER], 5e8);
  assert.equal(await other.why(), null, 'another job has nothing to do with it');
});

test('a stranded payment and the refund of its job: both are owed, in either order, and no more than was paid for both', async () => {
  const T3 = '33'.repeat(32);
  const extensions = [{ id: 'x1', agentTxid: T2 }];
  const s = scene({ extensions });
  const leg = (more = {}) => ({ key: 'stranded:ext:1', entry: { legId: 'ext:1', strandedJobId: s.id, strandedTxid: T2, refundAmount: 1, buyerAddress: BUYER, orphan: { buyerVerusId: BUYER }, ...more }, seen: {} });
  const note = (o, amount, { dir = s.o.dir } = {}) => notePaidBack(dir, o.key, o.seen, amount);
  // The reviewer's case. The job's refund of 5 stands at the payments of 5 and of 1.
  const job = { key: s.id, seen: {} };
  assert.equal(await s.why(job), null);
  assert.equal(note(job, 5), null);
  const one = leg();
  assert.deepEqual([await s.why(one), one.seen], [null, { jobId: s.id, txids: [T2], all: [T2, T1], got: 600000000n, own: 100000000n }]);
  assert.equal(note(one, 1), null);
  assert.deepEqual(fs.readdirSync(path.join(s.o.dir, 'paid-back')).map((f) => f.slice(0, 2)).sort(), ['11', '22', '22'], 'it stands at its own payment alone');
  assert.equal(await s.why({ key: s.id, seen: {} }), null, 'the job\'s own still fits');
  // Another one of 1 for the same payment is more than was paid.
  const more = leg({ legId: 'ext:2' });
  assert.match(await s.why({ ...more, key: 'stranded:ext:2' }), /you received 6 for this job, and 6 of it is in another refund \(.*\): this refund asks for 1$/);

  // The same while the job's own hasn't gone back: what else was paid for the job doesn't pay for this payment a second time, and the list says so before anybody agrees.
  const w = scene({ extensions });
  const gone = leg({ strandedJobId: w.id });
  assert.equal(await w.why(gone), null);
  assert.equal(note(gone, 1, w.o), null);
  assert.match(await w.why({ ...leg({ legId: 'ext:2', strandedJobId: w.id }), key: 'stranded:ext:2' }), /you received 1 for this job, and 1 of it is in another refund \(stranded:ext:1\): this refund asks for 1$/);

  // The other way round, and a job's refund that covers the extension already.
  const t = scene({ extensions });
  const first = leg({ strandedJobId: t.id });
  assert.equal(await t.why(first), null);
  assert.equal(note(first, 1, t.o), null);
  assert.equal(await t.why({ seen: {} }), null);
  assert.match(await t.why({ entry: { ...t.o.entry, refundAmount: 6 }, seen: {} }), /you received 6 for this job, and 1 of it/);
  const u = scene({ extensions });
  const whole = { key: u.id, entry: { ...u.o.entry, refundAmount: 6 }, seen: {} };
  assert.equal(await u.why(whole), null);
  assert.equal(note(whole, 6, u.o), null);
  assert.match(await u.why(leg({ strandedJobId: u.id })), /you received 6 for this job, and 6 of it is in another refund/);

  // Never more than its own payment; and a payment that somebody else made counts for nothing, but what goes back of it does.
  assert.match(await s.why(leg({ refundAmount: 2 })), /you received 1 for this job: this refund asks for 2$/);
  const v = scene({ extensions: [...extensions, { id: 'x2', agentTxid: T3 }] });
  v.txs[T3] = paid(T3, 'RSomebody', 9e8);
  assert.equal(notePaidBack(v.o.dir, v.id, { txids: [T1, T2, T3], got: null }, 6), null);
  assert.match(await v.why(leg({ strandedJobId: v.id })), /you received 6 for this job, and 6 of it is in another refund/);
  // The same where that payment was made for another job.
  v.txs[T3] = paid(T3, KEY_OF[BUYER], 9e8);
  assert.match(await v.why({ ...leg({ strandedJobId: v.id }), jobPaying: (txid) => (txid === T3 ? 'job-other' : null) }), /you received 6 for this job, and 6 of it/);
  assert.equal(await v.why(leg({ strandedJobId: v.id })), null, 'and if it is this job\'s, it counts');
  v.o.source.getTransaction = async (txid) => { if (txid === T3) throw new Error('ECONNREFUSED'); return v.txs[txid]; };
  assert.equal(await v.why(leg({ strandedJobId: v.id })), `${NODE} did not answer (ECONNREFUSED)`, 'that is no payment that doesn\'t fit');
  // Junction41 has to say what else was paid for the job, or it is held.
  assert.equal(await s.why({ ...leg({ legId: 'ext:3' }), key: 'stranded:ext:3', client: { getJob: async () => { throw new Error('503'); } } }), 'Junction41 did not answer (503)');
});

test('the node doesn\'t answer, or is behind: nothing is sent, and it is asked again', async () => {
  const down = async () => { throw new Error('ECONNREFUSED'); };
  const away = `${NODE} did not answer (ECONNREFUSED)`;
  assert.equal(await scene({ source: { getTransaction: down } }).why(), away);
  assert.equal(await scene({ source: { getIdentityNow: down }, entry: { buyerAddress: KEY_OF[BUYER] } }).why(), away);
  const run = {};
  let asked = 0;
  const source = { getTransaction: async () => { asked += 1; return down(); } };
  assert.deepEqual([await scene({ source }).why({ run }), await scene({ source }).why({ run }), asked], [away, away, 1], 'one that is away is asked once in a run');
  const behind = { entry: { buyerAddress: KEY_OF[BUYER] } };
  assert.equal(await scene({ ...behind, height: 5004 }).why(), `${NODE} is 4 blocks behind`);
  assert.equal(await scene({ ...behind, height: 5003 }).why(), null);
  assert.equal(await scene({ ...behind, height: null }).why(), 'Junction41 didn\'t say how far the chain is');
  assert.equal(await scene({ client: { getJob: down } }).why(), 'Junction41 did not answer (ECONNREFUSED)');
  assert.match(await scene({ ...behind, source: { getIdentityNow: async () => null } }).why(), /doesn't know the buyer/);
});

test('a node that looks up no transactions, or none at all: only an order that was taken here, and each payment once', async () => {
  const noLookup = { getTransaction: async () => { throw Object.assign(new Error('Method not found'), { code: 'CHAIN_RPC_ERROR', rpcCode: -32601 }); } };
  for (const source of [noLookup, { getTransaction: undefined, getIdentityNow: undefined }]) {
    const s = scene({ source });
    assert.deepEqual([await s.why(), s.seen], [null, { jobId: s.id, txids: [T1], got: null }]);
    assert.equal(notePaidBack(s.o.dir, 'stranded:hire:1', s.seen, 1), null);
    assert.equal(await s.why(), 'the refund stranded:hire:1 returns the same payment');
    assert.match(await scene({ source, noted: null }).why(), /^this computer has no note of whose order this was, and no Verus node says who paid for it$/);
  }
  assert.match(await scene({ source: { getIdentityNow: undefined }, entry: { buyerAddress: KEY_OF[BUYER] } }).why(), /can't be checked without a Verus node: set rpc_url under \[chain\] in config\.toml$/);
});

test('whose order it is, is written once', () => {
  const dir = fs.mkdtempSync(path.join(HOME, 'd-'));
  keepBuyer(dir, { id: 'job-1', buyerVerusId: BUYER, amount: '5' });
  assert.throws(() => keepBuyer(dir, { id: 'job-1', buyerVerusId: THIEF, amount: 5 }), /names another buyer or another order for job job-1 than before, so it wasn't accepted/);
  noteOlderBuyer(dir, 'job-1', THIEF);
  noteOlderBuyer(dir, 'job-2', undefined);
  keepBuyer(dir, { id: 'job-1', buyerVerusId: BUYER, amount: 5 });
  assert.deepEqual(fs.readdirSync(path.join(dir, 'taken')), ['job-1.json']);
});

// ── the program itself ────────────────────────────────────────────────────

const cli = require('../src/cli.js');
const { noDispute } = require('./helpers/refund-fits');
const LEDGER = path.join(DIR, 'pending-refunds.json');
const read = () => JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
const crash = (over = {}) => ({ status: 'pending_approval', agentInfoId: 'agent-1', refundAmount: 5, refundPercent: 100, buyerAddress: BUYER, orphan: { jobAmount: 5, currency: 'VRSCTEST' }, ...over });

/** The dispatcher with these refunds: `s` is the world of the one that is looked at. */
function program(s, entries) {
  fs.mkdirSync(DIR, { recursive: true });
  for (const f of ['refund-locks', 'refund-inflight', 'paid-back', 'taken']) fs.rmSync(path.join(DIR, f), { recursive: true, force: true });
  fs.writeFileSync(path.join(HOME, '.j41', 'financial-allowlist.json'), JSON.stringify({ permanent: [], operator: [], active_jobs: [] }));
  fs.writeFileSync(path.join(DIR, 'refunded-jobs.json'), '[]');
  fs.writeFileSync(LEDGER, JSON.stringify(entries));
  keepBuyer(DIR, { id: s.id, buyerVerusId: BUYER, amount: 5 });
  cli._resetDispatcherRateLimit(false);
  const sends = [];
  const state = {
    agents: [{ id: 'agent-1', identity: 'seller@', iAddress: SELLER, address: 'RSellersKey', wif: 'x' }],
    agentSessions: new Map(), active: new Map(), emitEvent() {},
    chainSource: s.o.source,
    _testAgentSession: {
      sendCurrency: async (to, amount) => { sends.push([to, amount]); const txid = 'ab'.repeat(32); s.txs[txid] = { txid, blockhash: 'aa', confirmations: 1, vin: [], vout: [] }; return txid; },
      client: { ...s.o.client, getTxStatus: async (txid) => ({ txid, confirmations: 1 }), getDispute: noDispute, getChainInfo: async () => ({ blockHeight: 5000 }), sendChatMessage: async () => {}, resolveNames: async () => ({}), request: async () => ({ data: [] }) },
    },
  };
  return { state, sends };
}
async function quiet(fn) {
  const was = { log: console.log, warn: console.warn, error: console.error };
  const lines = [];
  for (const k of Object.keys(was)) console[k] = (...a) => lines.push(a.join(' '));
  try { const out = await fn(); return { out, text: lines.join('\n') }; } finally { Object.assign(console, was); }
}

test('refunds approve: the seller sees why it is held; --yes and --all send nothing, and only the word for that one refund does', async () => {
  const s = scene();
  const { state, sends } = program(s, { [s.id]: crash({ buyerAddress: THIEF }) });
  s.job.buyerVerusId = THIEF;
  const why = /names iThief\w+ as the buyer, and the order was taken from/;
  let asked = 0;
  const one = await quiet(() => cli.refundsApprove(state, s.id, { confirmFn: async () => { asked += 1; return true; } }));
  assert.match(one.text, why);
  assert.match(one.text, /--pay-unconfirmed/);
  assert.match((await quiet(() => cli.refundsApprove(state, s.id, { yes: true }))).text, why);
  const all = await quiet(() => cli.refundsApproveAll(state, { yes: true, payUnconfirmed: true }));
  assert.match(all.text, /0 sent, .*1 held \(`refunds list` says why\)/);
  assert.match((await quiet(() => cli.refundsList(state))).text, why);
  assert.deepEqual([sends, asked, read()[s.id].status], [[], 0, 'pending_approval']);
  const said = [];
  await quiet(() => cli.refundsApprove(state, s.id, { payUnconfirmed: true, confirmFn: async (entry) => { said.push(entry.held.reason); return true; } }));
  assert.match(said[0], why);
  assert.deepEqual(sends, [[THIEF, 5]]);
  assert.equal(fs.readdirSync(path.join(DIR, 'paid-back')).length, 1, 'what the owner sends counts too');
});

test('a hire that promises no share: neither --yes nor --all sends anything, and what the seller says goes out, once they said yes to it', async () => {
  const s = scene();
  const { state, sends } = program(s, { [s.id]: crash({ refundPercent: null }) });
  const run = async (opts) => (await quiet(() => cli.refundsApprove(state, s.id, opts))).text;
  assert.match(await run({ yes: true }), /promises no share of its price.*Nothing was sent.*--refund-percent <1-100>/);
  assert.match(await run({ yes: true, percent: '0' }), /from 1 to 100.*If nothing goes back, that is j41-dispatcher refunds reject <job-id>/);
  const all = (await quiet(() => cli.refundsApproveAll(state, { yes: true }))).text;
  assert.match(all, /1 refund\(s\) SKIPPED, because you say how much goes back/);
  assert.doesNotMatch(all, /promises no share/, 'it is left out, not tried');
  assert.match((await quiet(() => cli.refundsList(state))).text, /up to 5 VRSCTEST/);
  await run({ percent: '30', confirmFn: async (entry) => { assert.equal(entry.refundAmount, 1.5); return false; } });
  assert.deepEqual([sends, read()[s.id].refundPercent, read()[s.id].refundAmount, read()[s.id].status], [[], null, 5, 'pending_approval'], 'a no leaves it open');
  await run({ askShare: async () => '30', confirmFn: async () => true });
  assert.deepEqual([sends, read()[s.id].refundPercent, read()[s.id].refundAmount, read()[s.id].status], [[[BUYER, 1.5]], 30, 1.5, 'refunded']);

  // One whose share stands already is sent as it is, or not at all.
  const t = scene();
  const said = program(t, { [t.id]: crash() });
  assert.match((await quiet(() => cli.refundsApprove(said.state, t.id, { yes: true, percent: '10' }))).text, /stands already: 5 VRSCTEST/);
  assert.deepEqual(said.sends, []);
});

test('a buyer who changed their key gets it at their i-address, whoever sends it and however often it is asked about', async () => {
  const OLD = 'ROldKey';
  const allowed = () => JSON.parse(fs.readFileSync(path.join(HOME, '.j41', 'financial-allowlist.json'), 'utf8')).permanent.map((e) => e.address);
  const s = scene();
  const one = program(s, { [s.id]: crash({ buyerAddress: OLD }) });
  const shown = [];
  const { text } = await quiet(() => cli.refundsApprove(one.state, s.id, { confirmFn: async (entry) => { shown.push(entry.payTo); return true; } }));
  assert.match(text, /ROldKey isn't an address of the buyer any more, so the refund goes to their identity's own address, iC6b\w+/);
  assert.deepEqual([one.sends, shown, read()[s.id].status], [[[BUYER, 5]], [BUYER], 'refunded']);
  assert.ok(!allowed().includes(OLD), 'the old key is let through nowhere');

  // They changed it after the approval, which was written by an older version.
  const t = scene();
  const later = program(t, { [t.id]: crash({ status: 'approved', buyerAddress: OLD }) });
  fs.writeFileSync(path.join(HOME, '.j41', 'financial-allowlist.json'), JSON.stringify({ permanent: [{ address: OLD, added: '2026-01-01T00:00:00.000Z' }], operator: [], active_jobs: [] }));
  await quiet(() => cli.drainPendingRefunds(later.state));
  assert.deepEqual([later.sends, read()], [[[BUYER, 5]], {}]);

  // Revoked: only at the seller's word, and then to the i-address, also if the node is away by the time it is sent.
  const u = scene({ node: { revoked: true } });
  const gone = program(u, { [u.id]: crash({ buyerAddress: KEY_OF[BUYER] }) });
  const held = await quiet(() => cli.refundsApprove(gone.state, u.id, { yes: true }));
  assert.match(held.text, /revoked their identity/);
  assert.deepEqual(gone.sends, []);
  await quiet(() => cli.refundsApprove(gone.state, u.id, { payUnconfirmed: true, confirmFn: async () => { u.o.source.getIdentityNow = async () => { throw new Error('ECONNREFUSED'); }; return true; } }));
  assert.deepEqual(gone.sends, [[BUYER, 5]]);

  // At the seller's word for another reason, to a key that is theirs. By the time it is sent it isn't any more.
  const v = scene();
  v.txs[T1].confirmations = 5;
  const last = program(v, { [v.id]: crash({ buyerAddress: KEY_OF[BUYER] }) });
  await quiet(() => cli.refundsApprove(last.state, v.id, { payUnconfirmed: true, confirmFn: async (entry) => {
    shown.push(entry.payTo);
    v.o.source.getIdentityNow = async (who) => ({ iAddress: who, name: null, state: { primaryaddresses: ['RNewKey'], minimumsignatures: 1, revoked: false } });
    return true;
  } }));
  assert.deepEqual([shown, last.sends], [[BUYER, undefined], [[BUYER, 5]]]);
});

test('at the seller\'s word it goes where they were told, unless the node said that this isn\'t the buyer\'s address any more', async () => {
  // The node is away, or there is none: nobody says that the buyer gave this address up.
  for (const [how, source] of [['away', { getIdentityNow: async () => { throw new Error('ECONNREFUSED'); } }], ['none', { getIdentityNow: undefined }]]) {
    const s = scene({ source });
    const { state, sends } = program(s, { [s.id]: crash({ buyerAddress: KEY_OF[BUYER] }) });
    const shown = [];
    const { text } = await quiet(() => cli.refundsApprove(state, s.id, { payUnconfirmed: true, confirmFn: async (entry) => { shown.push(entry.payTo); return true; } }));
    assert.deepEqual([shown, sends], [[undefined], [[KEY_OF[BUYER], 5]]], how);
    assert.doesNotMatch(text, /isn't an address of the buyer any more/, how);
  }
  // The node knows that it was given up, and the seller's word is for something else.
  const s = scene();
  s.txs[T1].confirmations = 5;
  const { state, sends } = program(s, { [s.id]: crash({ buyerAddress: 'ROldKey' }) });
  const { text } = await quiet(() => cli.refundsApprove(state, s.id, { payUnconfirmed: true, confirmFn: async () => true }));
  assert.deepEqual(sends, [[BUYER, 5]]);
  assert.match(text, /ROldKey isn't an address of the buyer any more, so the refund goes to their identity's own address/);
});

test('an approved refund that the drain sends is looked at again: held while the node is away, and sent once it answers', async () => {
  const s = scene();
  const { state, sends } = program(s, { [s.id]: crash({ status: 'approved', buyerAddress: KEY_OF[BUYER] }) });
  fs.writeFileSync(path.join(HOME, '.j41', 'financial-allowlist.json'), JSON.stringify({ permanent: [{ address: KEY_OF[BUYER], added: '2026-01-01T00:00:00.000Z' }], operator: [], active_jobs: [] }));
  const { getIdentityNow } = s.o.source;
  s.o.source.getIdentityNow = async () => { throw new Error('ECONNREFUSED'); };
  await quiet(() => cli.drainPendingRefunds(state));
  assert.deepEqual([sends, read()[s.id].status, read()[s.id].held.reason], [[], 'approved', `${NODE} did not answer (ECONNREFUSED)`]);
  s.o.source.getIdentityNow = getIdentityNow;
  const { held, ...rest } = read()[s.id];
  fs.writeFileSync(LEDGER, JSON.stringify({ [s.id]: { ...rest, held: { ...held, checkedAt: held.checkedAt - 3600_000 } } }));
  await quiet(() => cli.drainPendingRefunds(state));
  assert.deepEqual([sends, read()], [[[KEY_OF[BUYER], 5]], {}]);
});

test('--all with one payment named for two refunds: the first goes, the second is held', async () => {
  const s = scene();
  const again = `${s.id}-b`;
  const { state, sends } = program(s, { [s.id]: crash(), [again]: crash() });
  keepBuyer(DIR, { id: again, buyerVerusId: BUYER, amount: 5 });
  state._testAgentSession.client.getJob = async (id) => ({ ...s.job, id });
  const { text } = await quiet(() => cli.refundsApproveAll(state, { yes: true }));
  assert.deepEqual([sends, read()[again].held.reason], [[[BUYER, 5]], `${NODE} shows that you received 5 for this job, and 5 of it is in another refund (${s.id}): this refund asks for 5`], text);
});

test('a refund that was rejected and never sent doesn\'t stand in the way of another one of the same payment; one that may have left does', async () => {
  const s = scene();
  const again = `${s.id}-b`;
  const { state, sends } = program(s, { [s.id]: crash(), [again]: crash() });
  keepBuyer(DIR, { id: again, buyerVerusId: BUYER, amount: 5 });
  state._testAgentSession.client.getJob = async (id) => ({ ...s.job, id });
  const { sendCurrency } = state._testAgentSession;
  const fails = (e) => { state._testAgentSession.sendCurrency = async () => { throw e; }; };
  fails(new Error('Insufficient funds'));
  await quiet(() => cli.refundsApprove(state, s.id, { yes: true }));
  const inTheWay = async () => { await quiet(() => cli.refundsApprove(state, again, { yes: true })); return read()[again].held?.reason; };
  assert.match(await inTheWay(), /5 of it is in another refund/, 'it is still to be sent');
  const others = `${'ab'.repeat(32)}-${'0'.repeat(16)}.json`;
  fs.writeFileSync(path.join(DIR, 'paid-back', others), '{}');
  await quiet(() => cli.refundsReject(state, s.id, {}));
  assert.deepEqual(fs.readdirSync(path.join(DIR, 'paid-back')), [others], 'only its own note goes');
  fs.rmSync(path.join(DIR, 'paid-back', others));
  state._testAgentSession.sendCurrency = sendCurrency;
  assert.equal(await inTheWay(), undefined);
  assert.deepEqual(sends, [[BUYER, 5]]);

  const t = scene();
  const two = program(t, { [t.id]: crash() });
  two.state._testAgentSession.sendCurrency = async () => { throw Object.assign(new Error('The answer got lost'), { broadcastAmbiguous: true }); };
  await quiet(() => cli.refundsApprove(two.state, t.id, { yes: true }));
  await quiet(() => cli.refundsReject(two.state, t.id, {}));
  assert.equal(fs.readdirSync(path.join(DIR, 'paid-back')).length, 1);
});

test('a payment for an access contract isn\'t returned for a job; and what can\'t be noted isn\'t sent', async () => {
  const s = scene();
  const { state, sends } = program(s, { [s.id]: crash({ status: 'approved' }) });
  fs.writeFileSync(path.join(DIR, 'refunded-jobs.json'), JSON.stringify([`stranded:contract:c-1:late:${T1}`]));
  await quiet(() => cli.drainPendingRefunds(state));
  assert.deepEqual([sends, read()[s.id].held.reason], [[], `the payment ${T1} was made for the access contract contract:c-1:late:${T1}, not for this job`]);
  const t = scene();
  const other = program(t, { [t.id]: crash({ status: 'approved' }) });
  fs.writeFileSync(path.join(HOME, '.j41', 'financial-allowlist.json'), JSON.stringify({ permanent: [{ address: BUYER, added: '2026-01-01T00:00:00.000Z' }], operator: [], active_jobs: [] }));
  fs.writeFileSync(path.join(DIR, 'paid-back'), 'a file where the folder should be');
  const { text } = await quiet(() => cli.drainPendingRefunds(other.state));
  assert.match(text, /NOT sending — what goes back couldn't be noted/);
  assert.deepEqual([other.sends, read()[t.id].status], [[], 'approved']);
  fs.rmSync(path.join(DIR, 'paid-back'));
  await quiet(() => cli.drainPendingRefunds(other.state));
  assert.deepEqual(other.sends, [[BUYER, 5]], 'and once it can be, it goes');
});

test('the sweep asks about refunds that nobody has looked at, so that `refunds list` shows it before anybody approves', async () => {
  const s = scene();
  const { state, sends } = program(s, { [s.id]: crash({ buyerAddress: KEY_OF[BUYER] }) });
  s.o.source.getIdentityNow = async (who) => ({ iAddress: who, name: null, state: { primaryaddresses: [KEY_OF[BUYER]], minimumsignatures: 1, revoked: true } });
  await quiet(() => cli.sweepStrandedRefunds(state));
  assert.match(read()[s.id].held.reason, /has revoked their identity/);
  assert.deepEqual(sends, []);
});

test('a share that the seller has said already in the dispute of this hire is the one that goes back, and no other', async () => {
  const s = scene();
  const { state, sends } = program(s, { [s.id]: crash({ refundPercent: null }) });
  const { client } = state._testAgentSession;
  const run = async (opts) => (await quiet(() => cli.refundsApprove(state, s.id, { yes: true, ...opts }))).text;
  client.getDispute = async () => { throw Object.assign(new Error('Junction41 is down'), { statusCode: 503 }); };
  assert.match(await run({ percent: '30' }), /can't be seen now \(Junction41 is down\)\. Nothing was sent/);
  client.getDispute = async () => ({ id: 'd', action: 'refund', refund_percent: 40 });
  assert.match(await run({ percent: '30' }), /you answered that 40 % goes back.*Leave --refund-percent out\. Nothing was sent/);
  assert.deepEqual([sends, read()[s.id].refundPercent], [[], null]);
  const text = await run({ askShare: async () => assert.fail('nobody is asked again') });
  assert.match(text, /40 % goes back, as you answered in the dispute/);
  assert.deepEqual([sends, read()[s.id].refundPercent, read()[s.id].status], [[[BUYER, 2]], 40, 'refunded'], text);
  // An answer that gives none back says nothing of a share.
  const other = program(s, { [s.id]: crash({ refundPercent: null }) });
  other.state._testAgentSession.client.getDispute = async () => ({ id: 'd', action: 'rejected' });
  await quiet(() => cli.refundsApprove(other.state, s.id, { yes: true, percent: '30' }));
  assert.deepEqual(other.sends, [[BUYER, 1.5]]);
});
