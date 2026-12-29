'use strict';
/**
 * A refund whose signed transaction may be out, and may not: its marker keeps it, and each round sends the same transaction again until somebody has it.
 * No round ever signs a second one, and nothing counts as refunded before.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-refund-again-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.NODE_ENV = 'test';
const DIR = path.join(HOME, '.j41', 'dispatcher');
fs.mkdirSync(DIR, { recursive: true });
fs.writeFileSync(path.join(HOME, '.j41', 'financial-allowlist.json'), JSON.stringify({ permanent: [{ address: 'iBuyerTest', added: '2026-01-01T00:00:00.000Z' }], operator: [], active_jobs: [] }));

const cli = require('../src/cli.js');
const { Transaction, networks } = require('../src/verus-utxo-lib');
const { idOf } = require('../src/signer/ask-node');
const { payments } = require('./helpers/node-answers');
const { fits } = require('./helpers/refund-fits');
const { coinsOf } = require('../src/tx-coins');

const RAW = payments()['one and change'].result.rawhex;
const TXID = idOf(RAW);
const LAST = Transaction.fromHex(RAW, networks.verustest).expiryHeight;
const alone = () => Object.assign(new Error('Only your own Verus node has this transaction.'), { code: 'NODE_ALONE', broadcastAmbiguous: true, txid: TXID });
const refusedForGood = () => Object.assign(new Error('missing inputs'), { code: 'TX_REJECTED', statusCode: 400 });
const unknown = async () => { throw Object.assign(new Error('unknown'), { code: 'TX_NOT_FOUND', statusCode: 404 }); };

/** One approved refund. `send`: what comes after its transaction was signed. `again`: what each sending of the same one gives, the last one for all after it. */
function refund(t, jobId, send, again = [], client = {}) {
  cli._resetDispatcherRateLimit(false);
  cli.updatePendingRefunds((m) => {
    for (const id of Object.keys(m)) delete m[id];
    m[jobId] = { status: 'approved', agentInfoId: 'agent-1', buyerAddress: 'iBuyerTest', orphan: { currency: 'VRSC', jobAmount: 1 }, refundAmount: 1, refundPercent: 100 };
  });
  const r = { signed: 0, sentAgain: [], said: '', marker: () => cli.readRefundInflight(jobId), isOwed: () => Object.hasOwn(cli.loadPendingRefunds(), jobId), isRefunded: () => cli.loadRefundedJobs().has(jobId) };
  const state = fits({
    agents: [{ id: 'agent-1', identity: 'test@', iAddress: 'iAgentSelf', address: 'RAgentSelf' }], agentSessions: new Map(),
    _testAgentSession: {
      sendCurrency: async (to, amount, { onBuilt }) => { r.signed += 1; await onBuilt(TXID, { rawhex: RAW, expiryHeight: LAST }); return send(); },
      client: { sendChatMessage: async () => {}, getTxStatus: unknown, broadcast: async (hex) => { r.sentAgain.push(hex); return (again.length > 1 ? again.shift() : again[0])(); }, ...client },
    },
  }, { addresses: ['iBuyerTest'] });
  for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, (...a) => { r.said += `${a.join(' ')}\n`; });
  r.state = state;
  r.round = () => { r.said = ''; return cli.drainPendingRefunds(state); };
  t.after(() => cli.clearRefundInflight(jobId));
  return r;
}

test('nobody but our own node has it: the marker stays, the same transaction goes out again, and only then it is refunded', async (t) => {
  const r = refund(t, 'job-alone', async () => { throw alone(); }, [async () => { throw alone(); }, async () => { throw refusedForGood(); }, async () => ({ txid: TXID })]);
  await r.round();
  assert.deepEqual([r.signed, r.sentAgain, r.isOwed(), r.isRefunded()], [1, [], true, false], r.said);
  const { txid, rawhex, expiryHeight } = r.marker();
  assert.deepEqual([txid, rawhex, expiryHeight], [TXID, RAW, LAST]);
  for (const times of [1, 2]) { // still alone, and then a no: neither says that it is gone
    await r.round();
    assert.deepEqual([r.signed, r.sentAgain.length, r.isOwed(), r.isRefunded(), r.marker()?.txid], [1, times, true, false, TXID], r.said);
    assert.match(r.said, /the same transaction is sent again at each round/);
  }
  await r.round();
  assert.deepEqual([r.signed, r.sentAgain, r.isOwed(), r.isRefunded(), r.marker()], [1, [RAW, RAW, RAW], false, true, null], r.said);
  await r.round();
  assert.deepEqual([r.signed, r.sentAgain.length], [1, 3], 'once is enough');
});

test('an answer that names another transaction, or none, ends nothing', async (t) => {
  const r = refund(t, 'job-other', async () => { throw alone(); }, [async () => ({ txid: 'ab'.repeat(32) }), async () => ({}), async () => null]);
  for (let round = 0; round < 4; round++) await r.round();
  assert.deepEqual([r.signed, r.sentAgain.length, r.isRefunded(), r.marker()?.txid], [1, 3, false, TXID], r.said);
});

test('Junction41 knows it already: it is recorded, and not sent again', async (t) => {
  let isKnown = false;
  const r = refund(t, 'job-known', async () => { throw alone(); }, [async () => assert.fail('sent again')], { getTxStatus: async (txid) => (isKnown ? { txid, confirmations: 0 } : unknown()) });
  await r.round();
  isKnown = true;
  await r.round();
  assert.deepEqual([r.signed, r.sentAgain, r.isRefunded(), r.marker()], [1, [], true, null], r.said);
});

test('cut off after it was signed: the same transaction goes out, and no second one is signed', async (t) => {
  const r = refund(t, 'job-cut', async () => assert.fail('signed again'), [async () => ({ txid: TXID })]);
  cli.markRefundInflight('job-cut', { buyerAddress: 'iBuyerTest', amount: 1, currency: 'VRSC', running: true, rawhex: RAW, expiryHeight: LAST, pid: 2 ** 22 - 3, nonce: 'another boot' });
  await r.round();
  assert.deepEqual([r.signed, r.sentAgain, r.isRefunded(), r.marker()], [0, [RAW], true, null], r.said);
});

test('it was signed and then refused, whatever the words are: no second one is signed, and the same one decides it', async (t) => {
  for (const [jobId, error] of [['job-no', refusedForGood()], ['job-funds', new Error('Insufficient funds')], ['job-odd', new Error('it broke')]]) {
    const r = refund(t, jobId, async () => { throw error; }, [async () => { throw refusedForGood(); }, async () => ({ txid: TXID })]);
    await r.round();
    assert.deepEqual([r.signed, r.sentAgain, r.isOwed(), r.marker().running], [1, [], true, false], r.said);
    await r.round();
    assert.deepEqual([r.signed, r.sentAgain, r.isOwed()], [1, [RAW], true], r.said);
    assert.match(r.said, new RegExp(`Its txid would be ${TXID}`));
    assert.doesNotMatch(r.said, /refunds unblock/, 'nobody is sent to look at the chain for what the signed bytes say');
    await r.round();
    assert.deepEqual([r.signed, r.isRefunded(), r.marker()], [1, true, null], r.said);
  }
});

test('no block can take it any more: it isn\'t sent again, and the log and the list name the command that goes on', async (t) => {
  let height = LAST + 9;
  let isKnown = false;
  const r = refund(t, 'job-late', async () => { throw alone(); }, [async () => { throw refusedForGood(); }], {
    getChainInfo: async () => ({ blockHeight: height }), getTxStatus: async (txid) => (isKnown ? { txid, confirmations: 1 } : unknown()),
  });
  const { getTransaction } = r.state.chainSource;
  r.state.chainSource = { ...r.state.chainSource, getHeight: async () => height, getTransaction: async (txid) => (txid === TXID ? null : getTransaction(txid)) };
  const listed = () => require('../src/lists/refunds').collect({ dir: DIR }).items.find((i) => i.key === 'job-late');
  await r.round();
  await r.round();
  assert.deepEqual([r.sentAgain.length, r.marker().isOver], [1, undefined], r.said);
  assert.match(listed().text, /sent again by itself/);
  height = LAST + 10;
  for (let round = 0; round < 3; round++) {
    await r.round();
    assert.deepEqual([r.signed, r.sentAgain.length, r.isOwed(), r.isRefunded(), r.marker().isOver], [1, 1, true, false, true], r.said);
    assert.match(r.said, /it can't be mined any more, so the buyer has nothing of it\. It isn't sent again\./);
    assert.match(r.said, /Send the refund anew: j41-dispatcher refunds unblock job-late/);
    assert.doesNotMatch(r.said, /sent again at each round|records it by itself/);
  }
  const { text, do: command, isYours } = listed();
  assert.match(text, /can't be mined any more, so it isn't sent again\. Unblock it, and the refund is sent anew\./);
  assert.deepEqual([command, isYours], ['j41-dispatcher refunds unblock job-late', true]);
  isKnown = true; // both were wrong about it
  await r.round();
  assert.deepEqual([r.sentAgain.length, r.isRefunded(), r.marker()], [1, true, null], r.said);
});

test('it can be unblocked once it can\'t be mined any more and nobody knows it, and not before', async (t) => {
  let [height, source] = [LAST + 10, null];
  const r = refund(t, 'job-old', async () => { throw alone(); }, [async () => { throw refusedForGood(); }], { getChainInfo: async () => ({ blockHeight: height }) });
  await r.round();
  const isOver = () => cli.isRefundOver({ ...r.state, chainSource: { getHeight: async () => height, getTransaction: async () => source } }, 'job-old', r.marker(), TXID);
  assert.equal(await isOver(), true);
  source = { txid: TXID };
  assert.equal(await isOver(), false, 'our own node has it');
  [source, height] = [null, LAST + 9];
  assert.equal(await isOver(), false, 'a block too early');
  const { spawnSync } = require('node:child_process');
  const { status, stdout, stderr } = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'refunds', 'unblock', 'job-old'], { env: { ...process.env, HOME, NODE_ENV: 'production' }, encoding: 'utf8', timeout: 60_000, input: '' });
  assert.equal(status, 1, stdout + stderr);
  assert.match(stderr, new RegExp(`After block ${LAST} it can't be mined any more, and a little later this command unblocks it`));
  assert.equal(r.marker().txid, TXID);
});

test('something else spent its money: that is said at the first round, with the command, which works ten blocks later', async (t) => {
  const [FIRST, COINS] = [LAST - 40, coinsOf(RAW)];
  const w = { height: FIRST, spent: () => false, mined: () => true, isKnown: false };
  const r = refund(t, 'job-spent', async () => { throw alone(); }, [async () => { throw refusedForGood(); }], {
    getChainInfo: async () => ({ blockHeight: w.height }), getTxStatus: async (txid) => (w.isKnown ? { txid, confirmations: 1 } : unknown()),
  });
  const { getTransaction } = r.state.chainSource;
  r.state.chainSource = {
    ...r.state.chainSource, getHeight: async () => w.height, isUnspent: async (txid, n) => !w.spent(`${txid}:${n}`),
    getTransaction: async (txid) => (txid === TXID ? (w.isOurs ? { txid, confirmations: 1 } : null) : { ...await getTransaction(txid), confirmations: w.mined() ? 100 : 0 }),
  };
  const listed = () => require('../src/lists/refunds').collect({ dir: DIR }).items.find((i) => i.key === 'job-spent');
  const isOver = () => cli.isRefundOver(r.state, 'job-spent', r.marker(), TXID);
  await r.round();
  await r.round();
  assert.match(r.said, /was sent again, and it didn't work: missing inputs/, 'a no is never kept quiet');
  assert.doesNotMatch(r.said, /unblock/, 'its coins are there, so it can still go through');

  w.spent = (coin) => coin === COINS.at(-1);
  for (const [what, change] of [
    ['the coin comes from a transaction that no block has', { mined: () => false }], ['it is what spent the coin, by our own node', { isOurs: true }],
    ['nobody answers', { spent: () => { throw new Error('ECONNREFUSED'); } }],
  ]) {
    const before = { ...w };
    Object.assign(w, change);
    await r.round();
    assert.deepEqual([r.marker().spentAt, await isOver()], [undefined, false], what);
    Object.assign(w, { isOurs: false }, before);
  }

  await r.round();
  assert.equal(r.marker().spentAt, FIRST);
  assert.match(r.said, /Something else spent the money that its transaction [0-9a-f]{64} was to pay with/);
  assert.match(r.said, new RegExp(`From block ${FIRST + 10} on[^\n]*: j41-dispatcher refunds unblock job-spent`));
  assert.match(listed().text, new RegExp(`Something else spent the money .*From block ${FIRST + 10} on`));
  assert.equal(listed().do, 'j41-dispatcher refunds unblock job-spent');
  w.height = FIRST + 9;
  await r.round();
  assert.deepEqual([r.marker().spentAt, r.marker().isOver, await isOver()], [FIRST, undefined, false], 'its block could still be replaced');
  const { spent } = w;
  w.spent = () => { throw new Error('ECONNREFUSED'); };
  await r.round();
  assert.equal(r.marker().spentAt, FIRST, 'no answer takes nothing back');
  w.spent = spent;

  w.spent = () => false; // and was
  await r.round();
  assert.equal(r.marker().spentAt, undefined);
  w.spent = (coin) => coin === COINS.at(-1);
  await r.round();
  const times = r.sentAgain.length;
  w.height = FIRST + 19;
  assert.equal(await isOver(), true, 'the command asks the chain by itself');
  await r.round();
  assert.deepEqual([r.marker().isOver, r.sentAgain.length, r.signed, r.isOwed(), r.isRefunded()], [true, times, 1, true, false], r.said);
  assert.match(r.said, /It isn't sent again\.[^]*Send the refund anew: j41-dispatcher refunds unblock job-spent/);
});

test('its transaction can\'t be kept: it doesn\'t leave, and the next round begins anew', async (t) => {
  let left = 0;
  const r = refund(t, 'job-disk', async () => { left += 1; return TXID; });
  const { renameSync } = fs;
  let isFull = true;
  t.mock.method(fs, 'renameSync', (from, to) => { if (isFull && String(to).endsWith('.inflight.json')) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); return renameSync(from, to); });
  await r.round();
  assert.deepEqual([r.signed, left, r.isOwed(), r.isRefunded(), r.marker()], [1, 0, true, false, null], r.said);
  assert.match(r.said, /Nothing was sent\. It is tried again at the next round\./);
  isFull = false;
  await r.round();
  assert.deepEqual([r.signed, left, r.isRefunded()], [2, 1, true], r.said);
});
