'use strict';
/**
 * --pay-again: whatever Junction41 or a Verus node says of the first payment, the second one spends a coin of it, so that only
 * one of the two can ever be mined. The chain here is the true one; what Junction41 and the node say of it is another matter.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { payJobOnce, resumeJobPayment, adoptPayment, extensionNotes } = require('../src/hire-payment');
const { ownNode } = require('../src/seller-address');
const { coin, rawTx, chain } = require('./helpers/raw-tx');
const { coinsOf } = require('../src/tx-coins');

const JOB = '0b0f8c1e-2f5a-4c1d-9a51-6f5f0c1d2e3f';
const notFound = () => Object.assign(new Error('unknown'), { code: 'TX_NOT_FOUND', statusCode: 404 });

/**
 * A buyer with some coins. `j41`: what Junction41 says, as functions that can be replaced: height, knows(txid), coins (the
 * unspent ones), takes(tx) (throws for a refusal). `node`: null for none at all, else {height, knows}.
 */
function world(t, { coins = [coin(1), coin(2), coin(3)], node = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-coins-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const real = chain(1000);
  const w = {
    real, node, stamp: null, sent: [], reported: [], onRecord: null, asked: [], n: 0,
    j41: { height: () => real.height, knows: (txid) => real.mined.has(txid), coins: () => coins.filter((c) => !real.spent.has(c)), takes: () => {}, reports: () => {} },
    dir: path.join(dir, 'payments'),
  };
  const client = {
    getChainInfo: async () => ({ blockHeight: w.j41.height() }),
    getTxStatus: async (txid) => { if (!w.j41.knows(txid)) throw notFound(); return { confirmations: 1 }; },
  };
  const source = {
    describe: () => ({ state: w.node ? 'configured' : 'not_configured' }),
    getHeight: async () => w.node.height(),
    getTransaction: async (txid) => (w.node.knows(txid) ? { txid, confirmations: 1, blockhash: 'x' } : null), // -5
  };
  w.parts = (more = {}) => ({
    dir: w.dir, jobId: JOB, buyer: 'agent-1', amount: 5, outputs: [{ address: 'RSeller', amount: 5 }], platformTxid: w.onRecord, askPlatform: async () => w.onRecord,
    stamps: { load: () => w.stamp, save: (r) => { w.stamp = r; }, clear: () => { w.stamp = null; } },
    lookup: client.getTxStatus, node: ownNode(client, source), recordSend: () => {},
    resend: async (rawhex) => { w.j41.takes(w.sent.find((tx) => tx.rawhex === rawhex)); },
    report: async (txid) => { w.j41.reports(txid); w.reported.push(txid); },
    // As the SDK does it: one of the named coins, or the first that Junction41 lists.
    send: async (onBuilt, { spendOneOf } = {}) => {
      w.asked.push(spendOneOf && spendOneOf.map((o) => `${o.txid}:${o.vout}`));
      const there = w.j41.coins();
      const pick = spendOneOf ? there.find((c) => w.asked.at(-1).includes(c)) : there[0];
      if (!pick) throw Object.assign(new Error('None of them can be spent'), { code: spendOneOf ? 'COIN_NOT_SPENDABLE' : undefined });
      const tx = rawTx({ ins: w.spends ? w.spends(pick) : [pick], last: w.j41.height() + 60, more: w.n += 1 });
      onBuilt(tx.txid, tx);
      w.sent.push(tx);
      w.j41.takes(tx);
      return tx.txid;
    },
    ...more,
  });
  w.note = () => JSON.parse(fs.readFileSync(path.join(w.dir, `${JOB}.json`), 'utf8'));
  w.pay = (more) => payJobOnce(w.parts(more));
  /** The first payment leaves, and nobody can say what became of it. */
  w.lose = (more) => payJobOnce(w.parts({ report: async () => { throw new Error('timeout'); }, ...more }));
  /** Until it is called dead: three runs, each at a greater height. */
  w.untilDead = async (more) => {
    const last = w.note().expiryHeight;
    const says = w.j41.height;
    let r;
    for (let i = 0; i < 3; i += 1) { w.j41.height = () => last + 10 + i; r = await resumeJobPayment(w.parts(more)); }
    w.j41.height = w.says ?? says;
    w.stamp = null;
    return r;
  };
  return w;
}
const lost = () => { throw Object.assign(new Error('the answer was lost'), { broadcastAmbiguous: true }); };
const refused = () => { throw Object.assign(new Error('TX_REJECTED: no'), { code: 'TX_REJECTED', statusCode: 400 }); };

test('E1: mainnet without a node, and Junction41 names false heights: of the first payment and the second only one can be mined', async (t) => {
  const w = world(t);
  w.j41.height = () => 980; // the real chain is at 1000
  w.j41.knows = () => false;
  w.j41.takes = lost;
  assert.equal((await w.lose()).code, 'PAY_UNKNOWN');
  const dead = await w.untilDead();
  assert.deepEqual([dead.code, dead.mayPayAgain], ['PAY_EXPIRED', true]);
  assert.match(dead.message, /its last block was 1040, and Junction41 does not know it/);
  assert.doesNotMatch(dead.message, /Verus node/, 'nobody asked one');
  w.j41.takes = () => {};
  const second = await w.pay({ again: true });
  assert.equal(second.ok, true);
  assert.equal(w.sent.length, 2);
  assert.notEqual(w.sent[0].txid, w.sent[1].txid);
  assert.equal(w.real.mine(w.sent).length, 1, 'whoever keeps both can have one of them mined');
});

test('the second payment spends a coin of the first though the wallet has others, and Junction41 lists the others first', async (t) => {
  const w = world(t);
  w.spends = (pick) => [pick, coin(3)].filter((c, i, all) => all.indexOf(c) === i);
  await w.lose({ });
  w.j41.knows = () => false;
  w.j41.takes = refused;
  await w.untilDead();
  w.j41.takes = () => {};
  w.j41.coins = () => [coin(2), coin(1), coin(3)];
  w.spends = null;
  assert.equal((await w.pay({ again: true })).ok, true);
  assert.deepEqual([w.asked, w.note().coins], [[undefined, [coin(1), coin(3)]], [coin(1)]]);
});

test('a third payment and a fourth can\'t be mined beside any before them', async (t) => {
  const w = world(t);
  w.spends = (pick) => (w.sent.length === 0 ? [coin(1), coin(2)] : w.sent.length === 1 ? [pick, coin(3)] : [pick]);
  w.j41.knows = () => false;
  await w.lose();
  w.j41.coins = () => [coin(3), coin(2), coin(1)];
  for (let n = 2; n <= 4; n += 1) {
    w.j41.takes = refused; // the same one again
    assert.equal((await w.untilDead()).code, 'PAY_EXPIRED');
    w.j41.takes = lost;
    assert.equal((await w.pay({ again: true })).code, 'PAY_UNKNOWN');
    assert.equal(w.sent.length, n);
  }
  for (const a of w.sent) for (const b of w.sent) assert.ok(coinsOf(a.rawhex).some((c) => coinsOf(b.rawhex).includes(c)), 'each two of them have a coin in common');
  for (const order of [w.sent, [...w.sent].reverse()]) assert.equal(chain(1000).mine(order).length, 1);
});

test('what is built is looked at itself: one that spends none of the coins doesn\'t leave, whoever built it', async (t) => {
  const w = world(t);
  w.j41.knows = () => false;
  await w.lose();
  w.j41.takes = refused;
  await w.untilDead();
  const before = w.note();
  w.j41.takes = () => {};
  w.spends = () => [coin(3)];
  const r = await w.pay({ again: true });
  assert.deepEqual([r.ok, r.code, w.sent.length, w.note()], [false, 'PAY_COINS_SPENT', 1, before]);
});

test('no coin of the first can be used: nothing is sent, and the buyer hears what that means and what the other way risks', async (t) => {
  const w = world(t);
  await w.lose();
  w.real.mine(w.sent); // it did go through
  w.j41.knows = () => false; // which Junction41 denies
  w.j41.takes = refused;
  await w.untilDead();
  const before = w.note();
  const r = await w.pay({ again: true });
  assert.deepEqual([r.ok, r.code, r.txid, r.mayPayAgain, w.sent.length], [false, 'PAY_COINS_SPENT', w.sent[0].txid, false, 1]);
  assert.match(r.message, /Junction41 says that they are spent\. Nothing was sent now\. Most likely the first payment went through/);
  assert.match(r.message, /--txid <id>/);
  assert.match(r.message, /spent on something else/);
  assert.match(r.message, /--pay-again --risk-paying-twice\. .*you pay twice/);
  assert.deepEqual([w.note(), w.stamp], [before, null], 'nothing changed');
  // The owner's word: it goes, and the first one is looked for from then on.
  w.j41.takes = () => {};
  const own = await w.pay({ again: true, mayPayTwice: true });
  assert.equal(own.ok, true);
  assert.deepEqual([w.sent.length, w.note().coins, w.note().ours.txid], [2, [coin(2)], w.sent[0].txid]);
  w.j41.knows = (txid) => w.real.mined.has(txid);
  w.real.mine(w.sent);
  assert.equal((await resumeJobPayment(w.parts())).otherTxid, w.sent[0].txid, 'who paid twice gets to know it');
});

test('the coins of the first hold another currency too: they are never spent, and it doesn\'t say that they are', async (t) => {
  const w = world(t);
  await w.lose();
  w.j41.knows = () => false;
  w.j41.takes = refused;
  await w.untilDead();
  w.j41.takes = () => {};
  const { send } = w.parts();
  const mixedOnly = async (onBuilt, how = {}) => { // as the SDK answers it (test/plain-coins.test.ts there)
    if (how.spendOneOf) { w.asked.push('one of the first'); throw Object.assign(new Error('This payment has to spend 1 output that holds another currency too'), { code: 'COIN_NOT_PLAIN' }); }
    return send(onBuilt, how);
  };
  const before = w.note();
  const r = await w.pay({ again: true, send: mixedOnly });
  assert.deepEqual([r.ok, r.code, r.mayPayAgain, w.sent.length], [false, 'PAY_COINS_SPENT', false, 1]);
  assert.match(r.message, /they hold another currency too, which a payment would lose\. Nothing was sent now\. By what Junction41 says they aren't spent/);
  assert.match(r.message, /--pay-again --risk-paying-twice/);
  assert.doesNotMatch(r.message, /Most likely the first payment went through/);
  assert.deepEqual([w.note(), w.stamp], [before, null]);
  w.j41.coins = () => [coin(2)];
  assert.equal((await w.pay({ again: true, mayPayTwice: true, send: mixedOnly })).ok, true);
  assert.deepEqual([w.sent.length, w.note().coins, w.note().ours.txid], [2, [coin(2)], w.sent[0].txid]);
});

test('a payment at the owner\'s risk doesn\'t shut the first one out: that one never stands in for it, however long it was gone', async (t) => {
  const w = world(t);
  w.j41.knows = () => false;
  await w.lose();
  w.j41.takes = refused;
  w.says = () => 1075; // past the last block of the first
  await w.untilDead();
  w.real.mine(w.sent);
  w.j41.takes = lost;
  assert.equal((await w.pay({ again: true, mayPayTwice: true })).code, 'PAY_UNKNOWN');
  const [first, second] = w.sent.map((tx) => tx.txid);
  for (let i = 0; i < 3; i += 1) { w.j41.height = () => 1076 + i; await resumeJobPayment(w.parts()); }
  assert.equal(w.note().ours, undefined);
  w.j41.knows = (txid) => txid === first;
  const r = await resumeJobPayment(w.parts());
  assert.deepEqual([r.ok, r.code, r.txid, w.note().txid, w.reported], [false, 'PAY_UNKNOWN', second, second, []], 'the second one can still be mined');
});

test('with --risk-paying-twice a coin of the first is spent all the same, if one is left', async (t) => {
  const w = world(t);
  w.j41.knows = () => false;
  await w.lose();
  w.j41.takes = refused;
  await w.untilDead();
  w.j41.takes = () => {};
  assert.equal((await w.pay({ again: true, mayPayTwice: true })).ok, true);
  assert.deepEqual(w.asked, [undefined, [coin(1)]]);
  assert.equal(w.real.mine(w.sent).length, 1);
});

test('--risk-paying-twice alone is no --pay-again', async (t) => {
  const w = world(t);
  w.j41.knows = () => false;
  await w.lose();
  w.j41.takes = refused;
  assert.equal((await w.pay({ mayPayTwice: true })).code, 'PAY_UNKNOWN');
  await w.untilDead();
  assert.equal((await w.pay({ mayPayTwice: true })).code, 'PAY_EXPIRED');
  assert.equal(w.sent.length, 1);
});

test('the first payment is mined after all, once a second one was sent: the first is reported, and is the payment', async (t) => {
  for (const node of [null, { height: () => 2000, knows: () => false }]) { // the node answers -5 for one that was mined
    const w = world(t, { node });
    w.j41.knows = () => false;
    await w.lose();
    w.j41.takes = refused;
    if (node) node.height = () => w.j41.height();
    await w.untilDead();
    w.j41.takes = lost;
    assert.equal((await w.pay({ again: true })).code, 'PAY_UNKNOWN');
    assert.deepEqual(w.real.mine(w.sent), [w.sent[0].txid]);
    w.j41.knows = (txid) => w.real.mined.has(txid);
    w.j41.takes = refused;
    const r = await resumeJobPayment(w.parts());
    assert.deepEqual([r.ok, r.txid, r.otherTxid, r.openTxid, w.reported], [true, w.sent[0].txid, undefined, undefined, [w.sent[0].txid]]);
    assert.deepEqual([w.note().txid, w.note().rawhex, w.note().ours], [w.sent[0].txid, undefined, undefined], 'the second can never be mined, so nobody waits for it');
    assert.equal((await w.pay({ again: true })).txid, w.sent[0].txid);
    assert.equal(w.sent.length, 2);
  }
});

test('Junction41 has the first one on record after a second was sent: that is the payment, and nobody is told of another', async (t) => {
  const w = world(t);
  w.j41.knows = () => false;
  await w.lose();
  w.j41.takes = refused;
  await w.untilDead();
  w.j41.takes = lost;
  await w.pay({ again: true });
  w.onRecord = w.sent[0].txid;
  const r = await resumeJobPayment(w.parts());
  assert.deepEqual([r.ok, r.txid, r.openTxid], [true, w.sent[0].txid, undefined]);
});

test('a node without txindex answers -5 for a payment that was mined: a coin of it is spent, or nothing is sent', async (t) => {
  for (const lies of [false, true]) {
    const w = world(t, { node: { height: () => 1000, knows: () => false } });
    await w.lose();
    w.real.mine(w.sent);
    w.j41.knows = () => false;
    w.j41.takes = refused;
    w.node.height = () => w.j41.height();
    const dead = await w.untilDead();
    assert.match(dead.message, /neither the Verus node that this computer asks nor Junction41 knows it/);
    if (lies) w.j41.coins = () => [coin(1), coin(2)]; // spent, and called unspent
    w.j41.takes = () => {};
    const r = await w.pay({ again: true });
    assert.equal(r.code, lies ? undefined : 'PAY_COINS_SPENT');
    assert.deepEqual(w.real.mine(w.sent), [], 'nothing more can be mined');
  }
});

test('Junction41 calls the first payment refused, and has it all the same: the next one can\'t be mined beside it', async (t) => {
  const w = world(t);
  w.j41.takes = refused;
  await assert.rejects(w.pay(), /TX_REJECTED/);
  assert.equal(await resumeJobPayment(w.parts()), null, 'it counts for nothing');
  w.j41.takes = () => {};
  w.j41.coins = () => [coin(2), coin(1)];
  assert.equal((await w.pay()).ok, true);
  assert.deepEqual([w.sent.length, w.asked[1]], [2, [coin(1)]]);
  assert.equal(w.real.mine(w.sent).length, 1);
});

test('one that was called refused went through after all: it is found, reported, and nothing is sent', async (t) => {
  const w = world(t);
  w.j41.takes = refused;
  await assert.rejects(w.pay(), /TX_REJECTED/);
  w.real.mine(w.sent);
  const r = await w.pay();
  assert.deepEqual([r.ok, r.txid, w.sent.length, w.reported], [true, w.sent[0].txid, 1, [w.sent[0].txid]]);
});

test('one that was called refused and is on record: it is ours, goes into the spend ledger once, and nothing is sent', async (t) => {
  const w = world(t);
  const ledger = [];
  w.j41.takes = refused;
  await assert.rejects(w.pay({ recordSend: (txid) => ledger.push(txid) }), /TX_REJECTED/);
  assert.deepEqual(ledger, []);
  w.onRecord = w.sent[0].txid;
  for (let i = 0; i < 2; i += 1) {
    const r = await w.pay({ recordSend: (txid) => ledger.push(txid) });
    assert.deepEqual([r.ok, r.txid, r.openTxid, w.sent.length, ledger], [true, w.sent[0].txid, undefined, 1, [w.sent[0].txid]]);
  }
});

test('after a refusal a payment that can\'t even be built doesn\'t make the coins forgotten', async (t) => {
  const w = world(t);
  w.j41.takes = refused;
  await assert.rejects(w.pay(), /TX_REJECTED/);
  await assert.rejects(w.pay({ send: async () => { throw new Error('no session'); } }), /no session/);
  await assert.rejects(w.pay({ send: () => { throw new Error('over the limit'); } }), /over the limit/);
  w.j41.takes = () => {};
  w.j41.coins = () => [coin(2), coin(1)];
  assert.equal((await w.pay()).ok, true);
  assert.equal(w.real.mine(w.sent).length, 1);
});

test('a second one that is called refused stays in the way of a third, and the first one\'s note is back', async (t) => {
  const w = world(t);
  w.spends = (pick) => (w.sent.length === 0 ? [coin(1), coin(2)] : [pick]);
  w.j41.knows = () => false;
  await w.lose();
  w.j41.takes = refused;
  await w.untilDead();
  await assert.rejects(w.pay({ again: true }), /TX_REJECTED/);
  assert.deepEqual([w.note().txid, w.note().coins], [w.sent[0].txid, [coin(1)]]);
  w.j41.takes = () => {};
  w.j41.coins = () => [coin(3), coin(2), coin(1)];
  assert.equal((await w.pay({ again: true })).ok, true);
  assert.equal(chain(1000).mine([...w.sent].reverse()).length, 1);
});

test('killed before the second one was built: the next run, also without --pay-again, spends a coin of the first', async (t) => {
  const w = world(t);
  w.j41.knows = () => false;
  await w.lose();
  w.j41.takes = refused;
  await w.untilDead();
  const file = path.join(w.dir, `${JOB}.json`);
  const seen = [];
  await w.pay({ again: true, send: async () => { seen.push(fs.readFileSync(file, 'utf8')); throw new Error('killed'); } }).catch(() => {});
  fs.writeFileSync(file, seen[0]); // what is on the disk at that moment
  w.j41.takes = () => {};
  w.j41.coins = () => [coin(2), coin(1)];
  assert.equal((await w.pay()).ok, true);
  assert.equal(w.real.mine(w.sent).length, 1);
  // Or the first one is found by then.
  fs.writeFileSync(file, seen[0]);
  w.j41.knows = (txid) => txid === w.sent[0].txid;
  assert.equal((await w.pay()).txid, w.sent[0].txid);
  assert.equal(w.sent.length, 2);
});

test('the coins stay known when the signed transaction has left the disk, and when another transaction took its place', async (t) => {
  const w = world(t);
  w.j41.knows = () => false;
  await w.lose();
  w.onRecord = 'ee'.repeat(32); // Junction41 names one that isn't ours, and takes it back later
  await resumeJobPayment(w.parts());
  assert.deepEqual([w.note().txid, w.note().rawhex, w.note().coins], [w.onRecord, undefined, [coin(1)]]);
  w.onRecord = null;
  w.j41.takes = refused;
  const last = w.note().ours.expiryHeight;
  for (let i = 0; i < 3; i += 1) { w.j41.height = () => last + 10 + i; await resumeJobPayment(w.parts()); }
  assert.equal(w.note().ours, undefined);
  fs.writeFileSync(path.join(w.dir, `${JOB}.json`), JSON.stringify({ ...w.note(), at: Date.now() - 3 * 3600_000 }));
  w.j41.takes = () => {};
  w.j41.coins = () => [coin(2), coin(1)];
  w.stamp = null;
  assert.equal((await w.pay({ again: true })).ok, true);
  assert.equal(w.real.mine(w.sent).length, 1);
});

test('the owner names another transaction beside one that was called refused: its coins aren\'t forgotten', async (t) => {
  const w = world(t);
  w.j41.takes = refused;
  await assert.rejects(w.pay(), /TX_REJECTED/);
  assert.equal((await adoptPayment(w.parts({ txid: 'ee'.repeat(32) }))).ok, false);
  assert.deepEqual(w.note().coins, [coin(1)]);
});

test('an extension that is bought anew because its payment died: the new one\'s payment can\'t be mined beside the old one\'s', async (t) => {
  const w = world(t);
  const at = (jobId, more) => ({ dir: extensionNotes(w.dir, JOB), jobId, ...more });
  w.j41.knows = () => false;
  w.note = () => JSON.parse(fs.readFileSync(path.join(extensionNotes(w.dir, JOB), 'ext-1.json'), 'utf8'));
  await w.lose(at('ext-1'));
  w.j41.takes = refused;
  assert.equal((await w.untilDead(at('ext-1'))).code, 'PAY_EXPIRED');
  w.j41.takes = () => {};
  w.j41.coins = () => [coin(2), coin(1), coin(3)].filter((c) => !w.real.spent.has(c));
  assert.equal((await w.pay(at('ext-2'))).ok, true);
  assert.deepEqual(w.asked.at(-1), [coin(1)]);
  assert.deepEqual(w.real.mine(w.sent), [w.sent[0].txid]);
  // The second stands for the first from now on, and one that is bought later is held by neither.
  w.stamp = null;
  assert.equal((await w.pay(at('ext-3'))).ok, true);
  assert.equal(w.asked.at(-1), undefined);
});

test('the new extension\'s payment is called refused: it shut nothing out, so the next one can\'t be mined beside either', async (t) => {
  const w = world(t);
  const at = (jobId) => ({ dir: extensionNotes(w.dir, JOB), jobId });
  w.j41.knows = () => false;
  w.note = () => JSON.parse(fs.readFileSync(path.join(extensionNotes(w.dir, JOB), 'ext-1.json'), 'utf8'));
  await w.lose(at('ext-1'));
  w.j41.takes = refused;
  await w.untilDead(at('ext-1'));
  await assert.rejects(w.pay(at('ext-2')), /TX_REJECTED/);
  w.stamp = null;
  w.j41.takes = () => {};
  w.j41.coins = () => [coin(2), coin(1)];
  assert.equal((await w.pay(at('ext-3'))).ok, true);
  assert.deepEqual([w.asked.at(-1), w.sent.length], [[coin(1)], 3]);
  for (const order of [w.sent, [...w.sent].reverse()]) assert.equal(chain(1000).mine(order).length, 1);
});

test('two extensions bought anew one after the other: the third payment can\'t be mined beside either', async (t) => {
  const w = world(t);
  const at = (jobId) => ({ dir: extensionNotes(w.dir, JOB), jobId });
  const spent = [[coin(1), coin(2)], [coin(2), coin(3)]];
  w.spends = (pick) => spent[w.sent.length] || [pick];
  w.j41.knows = () => false;
  for (const id of ['ext-9', 'ext-1']) {
    w.note = () => JSON.parse(fs.readFileSync(path.join(extensionNotes(w.dir, JOB), `${id}.json`), 'utf8'));
    w.j41.takes = lost;
    assert.equal((await w.pay(at(id))).code, 'PAY_UNKNOWN');
    w.j41.takes = refused;
    assert.equal((await w.untilDead(at(id))).code, 'PAY_EXPIRED');
  }
  w.j41.takes = () => {};
  assert.equal((await w.pay(at('ext-5'))).ok, true);
  assert.deepEqual(w.asked.at(-1), [coin(2)], 'the one that both spent');
  for (const order of [w.sent, [...w.sent].reverse()]) assert.equal(chain(1000).mine(order).length, 1);
});

test('an extension bought anew at the owner\'s risk: the old one holds up no other', async (t) => {
  const w = world(t);
  const at = (jobId, more) => ({ dir: extensionNotes(w.dir, JOB), jobId, ...more });
  w.j41.knows = () => false;
  w.note = () => JSON.parse(fs.readFileSync(path.join(extensionNotes(w.dir, JOB), 'ext-1.json'), 'utf8'));
  await w.lose(at('ext-1'));
  w.j41.takes = refused;
  await w.untilDead(at('ext-1'));
  w.real.mine(w.sent);
  w.j41.takes = () => {};
  const no = await w.pay(at('ext-2'));
  assert.deepEqual([no.code, no.txid, fs.existsSync(path.join(extensionNotes(w.dir, JOB), 'ext-2.json'))], ['PAY_COINS_SPENT', w.sent[0].txid, false]);
  assert.equal((await w.pay(at('ext-2', { mayPayTwice: true }))).ok, true);
  w.stamp = null;
  assert.equal((await w.pay(at('ext-3'))).ok, true);
  w.real.mine(w.sent);
  w.j41.knows = (txid) => w.real.mined.has(txid);
  assert.equal((await resumeJobPayment(w.parts(at('ext-2')))).otherTxid, w.sent[0].txid, 'who paid twice gets to know it');
});

test('a payment from a shielded note is replaced only by one from the same note, and the wallet can\'t do it', async (t) => {
  const w = world(t);
  const [note, other] = ['1b'.repeat(32), '2c'.repeat(32)];
  const from = (nf) => async (onBuilt) => { const tx = rawTx({ notes: [nf], last: w.j41.height() + 40, more: w.n += 1 }); onBuilt(tx.txid, tx); w.sent.push(tx); w.j41.takes(tx); return tx.txid; };
  w.j41.knows = () => false;
  await w.lose({ isShielded: true, send: from(note) });
  w.j41.takes = refused;
  assert.equal((await w.untilDead({ isShielded: true })).code, 'PAY_EXPIRED');
  w.j41.takes = () => {};
  assert.equal((await w.pay({ isShielded: true, again: true, send: from(other) })).code, 'PAY_COINS_SPENT');
  const plain = await resumeJobPayment(w.parts());
  assert.deepEqual([plain.code, plain.mayPayAgain], ['PAY_EXPIRED', true]);
  assert.match(plain.message, /pay-shielded agent-1 \S+ --yes --pay-again/, 'the way that is safe');
  const wallet = await w.pay({ again: true });
  assert.equal(wallet.code, 'PAY_COINS_SPENT');
  assert.match(wallet.message, /was paid from a shielded note.*pay-shielded agent-1 \S+ --yes --pay-again/);
  assert.equal(w.sent.length, 1);
  assert.equal((await w.pay({ isShielded: true, again: true, send: from(note) })).ok, true);
  assert.equal(w.real.mine(w.sent).length, 1);
});
