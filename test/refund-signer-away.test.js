'use strict';
/**
 * A refund whose payment was certainly never signed: whoever signs was away, or nobody said how far the chain is. No marker stays, and the next round
 * pays it once. Where the payment may have left, the marker stays, whatever else the error says.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-refund-away-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.NODE_ENV = 'test';
fs.mkdirSync(path.join(HOME, '.j41', 'dispatcher'), { recursive: true });
fs.writeFileSync(path.join(HOME, '.j41', 'financial-allowlist.json'), JSON.stringify({ permanent: [{ address: 'iBuyerTest', added: '2026-01-01T00:00:00.000Z' }], operator: [], active_jobs: [] }));

const cli = require('../src/cli.js');
const { noLastBlock } = require('../src/payment-expiry');
const { fits } = require('./helpers/refund-fits');

const TX = 'ab'.repeat(32);
const NEXT_ROUND = /Nothing was sent\. It is tried again at the next round\./;
const away = (more = {}) => Object.assign(new Error('The Verus node that signs for test@ doesn\'t answer.'), { isSignerAway: true, ...more });

/** One approved refund, and what its session does: `send` for each round, the last one for all after it. */
function refund(t, jobId, sends, client = {}, nodeGate = undefined) {
  const entry = { status: 'approved', agentInfoId: 'agent-1', buyerAddress: 'iBuyerTest', orphan: { currency: 'VRSC', jobAmount: 1 }, refundAmount: 1, refundPercent: 100 };
  cli._resetDispatcherRateLimit(false);
  cli.updatePendingRefunds((m) => { for (const id of Object.keys(m)) delete m[id]; m[jobId] = entry; });
  const r = { sent: 0, said: '', marker: () => cli.readRefundInflight(jobId), places: () => cli.loadSendHistory().global.length };
  const state = fits({
    agents: [{ id: 'agent-1', identity: 'test@', iAddress: 'iAgentSelf', address: 'RAgentSelf' }], agentSessions: new Map(), nodeGate,
    _testAgentSession: { sendCurrency: async () => { r.sent += 1; return (sends.length > 1 ? sends.shift() : sends[0])(); }, client: { sendChatMessage: async () => {}, getTxStatus: async (txid) => ({ txid, confirmations: 1 }), ...client } },
  }, { addresses: ['iBuyerTest'] });
  for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, (...a) => { r.said += `${a.join(' ')}\n`; });
  r.round = (opts) => { r.said = ''; return cli.drainPendingRefunds(state, opts); };
  r.isOwed = () => Object.hasOwn(cli.loadPendingRefunds(), jobId);
  r.isWalletFree = () => !fs.existsSync(cli.walletStamps('agent-1').lockPath);
  t.after(() => cli.clearRefundInflight(jobId));
  return r;
}
/** Junction41, which doesn't know the transaction. */
const unknown = { getTxStatus: async () => { throw Object.assign(new Error('unknown'), { code: 'TX_NOT_FOUND', statusCode: 404 }); } };
const settled = () => new Promise((r) => { setTimeout(r, 20); });

const notBuilt = () => Object.assign(new Error('The node said no to createrawtransaction: expiryheight must be at least 104.'), { code: 'NODE_SAID_NO', isUnsent: true });

for (const [name, what, error] of [['away', 'whoever signs is away', away], ['no-block', 'there is no last block', noLastBlock], ['not-built', 'the node can\'t build it', notBuilt]]) {
  test(`${what} while the refund is built: no marker stays, and the next round pays once`, async (t) => {
    const r = refund(t, `job-${name}`, [async () => { throw error(); }, async () => TX]);
    await r.round();
    assert.deepEqual([r.sent, r.marker(), r.places(), r.isOwed(), r.isWalletFree()], [1, null, 0, true, true], r.said);
    assert.match(r.said, NEXT_ROUND);
    assert.ok(r.said.includes(error().message), 'with the reason');
    assert.doesNotMatch(r.said, /BLOCKED|unblock|Fund the agent/);
    await r.round();
    await r.round();
    assert.deepEqual([r.sent, r.marker(), r.places(), r.isOwed()], [2, null, 1, false], r.said);
  });

  test(`${what}, and it shows late: the same`, async (t) => {
    let fail;
    const r = refund(t, `job-${name}-late`, [() => new Promise((_resolve, reject) => { fail = reject; }), async () => TX]);
    await r.round({ sendDeadlineMs: 20 });
    assert.ok(r.marker(), 'as long as nobody knows');
    r.said = '';
    fail(error());
    await settled();
    assert.deepEqual([r.sent, r.marker(), r.places(), r.isOwed(), r.isWalletFree()], [1, null, 0, true, true], r.said);
    assert.match(r.said, NEXT_ROUND);
    await r.round();
    await r.round();
    assert.deepEqual([r.sent, r.places(), r.isOwed()], [2, 1, false], r.said);
  });
}

test('while the node isn\'t ready no refund is begun, and one line says so. One that may be out is looked up all the same', async (t) => {
  let why = 'Your Verus node isn\'t ready: it catches up.';
  const r = refund(t, 'job-gate', [async () => TX], { getTxStatus: async (txid) => ({ txid, confirmations: 1 }) }, { whyNotNow: () => why });
  const other = 'job-maybe-out';
  t.after(() => cli.clearRefundInflight(other));
  cli.updatePendingRefunds((m) => { m[other] = { ...m['job-gate'] }; });
  cli.markRefundInflight(other, { buyerAddress: 'iBuyerTest', amount: 1, currency: 'VRSC', txid: 'cd'.repeat(32), txidAmbiguous: true });
  await r.round();
  assert.deepEqual([r.sent, r.marker(), r.places(), r.isOwed(), r.isWalletFree()], [0, null, 1, true, true], r.said); // the place is the other one's
  assert.equal(r.said.split('\n').filter((l) => l.includes(why)).join(), `  [refund] 1 approved refund(s) wait. ${why}`);
  assert.doesNotMatch(r.said, /refund\(s\) to send/);
  assert.deepEqual([cli.readRefundInflight(other), /a block has (?:cd){32}, so it is refunded/.test(r.said)], [null, true], r.said);
  why = null;
  await r.round();
  assert.deepEqual([r.sent, r.places(), r.isOwed()], [1, 2, false], r.said);
});

test('Junction41 doesn\'t say how far the chain is: nothing is begun, and the next round pays once', async (t) => {
  const [height, silent] = [async () => ({ blockHeight: 5000 }), async () => { throw Object.assign(new Error('no answer'), { statusCode: 503 }); }];
  let answers;
  const r = refund(t, 'job-no-height', [async () => TX], { getChainInfo: () => (answers.length > 1 ? answers.shift() : answers[0])() });
  for (const none of [silent, async () => ({}), async () => ({ blockHeight: 0 })]) {
    answers = [height, none]; // it is asked before too, for who paid (refund-payee.js): a silence there holds the refund
    await r.round();
    assert.deepEqual([r.sent, r.marker(), r.places(), r.isOwed(), r.isWalletFree()], [0, null, 0, true, true], r.said);
    assert.match(r.said, NEXT_ROUND);
  }
  answers = [height];
  await r.round();
  assert.deepEqual([r.sent, r.places(), r.isOwed()], [1, 1, false], r.said);
});

for (const [what, error] of [
  ['the payment may have left', () => Object.assign(new Error('no answer'), { broadcastAmbiguous: true })],
  ['it says that whoever signs was away, and that the payment may have left', () => away({ broadcastAmbiguous: true, txid: TX })],
  ['there was no last block, and the payment may have left', () => Object.assign(noLastBlock(), { broadcastAmbiguous: true })],
  ['it couldn\'t be built, and may have left', () => Object.assign(notBuilt(), { broadcastAmbiguous: true })],
]) {
  test(`${what}: the marker stays, and no round sends it again`, async (t) => {
    const r = refund(t, 'job-maybe', [async () => { throw error(); }], unknown);
    await r.round();
    assert.ok(r.marker());
    assert.doesNotMatch(r.said, NEXT_ROUND);
    await r.round();
    assert.deepEqual([r.sent, r.places(), r.isOwed()], [1, 1, true], r.said);
  });

  test(`${what}, and it shows late: the same`, async (t) => {
    let fail;
    const r = refund(t, 'job-maybe-late', [() => new Promise((_resolve, reject) => { fail = reject; })], unknown);
    await r.round({ sendDeadlineMs: 20 });
    fail(error());
    await settled();
    assert.ok(r.marker());
    assert.equal(r.isWalletFree(), true);
    await r.round();
    assert.deepEqual([r.sent, r.places(), r.isOwed()], [1, 1, true], r.said);
  });
}
