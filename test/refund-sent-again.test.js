'use strict';
/**
 * A refund counts once it is in a block. Until then its marker keeps the signed transaction, whether that is out or may be, and each round sends the same one
 * again. No round ever signs a second one, and nobody hears before that the buyer has the money.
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
const { keptCoins } = require('../src/kept-coins');
const { collect } = require('../src/lists/refunds');
const { SPEND_LEDGER_PATH } = require('../src/spend-policy');

const RAW = payments()['one and change'].result.rawhex;
const TXID = idOf(RAW);
const LAST = Transaction.fromHex(RAW, networks.verustest).expiryHeight;
const alone = () => Object.assign(new Error('Only your own Verus node has this transaction.'), { code: 'NODE_ALONE', broadcastAmbiguous: true, txid: TXID });
const refusedForGood = () => Object.assign(new Error('missing inputs'), { code: 'TX_REJECTED', statusCode: 400 });
const unknown = async () => { throw Object.assign(new Error('unknown'), { code: 'TX_NOT_FOUND', statusCode: 404 }); };

const WAITS = { confirmations: 0, orphaned: false };
const REPLACED = { confirmations: 0, orphaned: true };
const IN_A_BLOCK = { confirmations: 1, orphaned: false };

/**
 * One approved refund. `send`: what comes after its transaction was signed. `again`: what each sending of the same one gives, the last one for all after it.
 * `r.is`: what Junction41 says of the transaction, null while it doesn't know it. `r.told`: what the buyer was told.
 */
function refund(t, jobId, send, again = [], client = {}) {
  cli._resetDispatcherRateLimit(false);
  cli.updatePendingRefunds((m) => {
    for (const id of Object.keys(m)) delete m[id];
    m[jobId] = { status: 'approved', agentInfoId: 'agent-1', buyerAddress: 'iBuyerTest', orphan: { currency: 'VRSC', jobAmount: 1 }, refundAmount: 1, refundPercent: 100 };
  });
  const r = { signed: 0, sentAgain: [], said: '', is: null, told: [], listed: () => collect({ dir: DIR }).items.find((i) => i.key === jobId), marker: () => cli.readRefundInflight(jobId), isOwed: () => (cli.loadPendingRefunds()[jobId] ?? { status: 'refunded' }).status !== 'refunded', isRefunded: () => cli.loadRefundedJobs().has(jobId) };
  const state = fits({
    agents: [{ id: 'agent-1', identity: 'test@', iAddress: 'iAgentSelf', address: 'RAgentSelf' }], agentSessions: new Map(),
    _testAgentSession: {
      sendCurrency: async (to, amount, { onBuilt }) => { r.signed += 1; await onBuilt(TXID, { rawhex: RAW, expiryHeight: LAST }); return send(); },
      client: { sendChatMessage: async (_job, text) => { r.told.push(text); }, getTxStatus: async (txid) => (r.is ? { txid, ...r.is } : unknown()), broadcast: async (hex) => { r.sentAgain.push(hex); return (again.length > 1 ? again.shift() : again[0])(); }, ...client },
    },
  }, { addresses: ['iBuyerTest'] });
  for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, (...a) => { r.said += `${a.join(' ')}\n`; });
  r.state = state;
  r.round = () => { r.said = ''; return cli.drainPendingRefunds(state); };
  t.after(() => cli.clearRefundInflight(jobId));
  return r;
}

test('nobody but our own node has it: the marker stays, the same transaction goes out again, and it is refunded once a block has it', async (t) => {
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
  for (const [times, is] of [[3, null], [4, WAITS], [5, REPLACED], [6, { confirmations: 1, orphaned: true }]]) { // it was taken, and no block that counts has it
    r.is = is;
    await r.round();
    assert.deepEqual([r.signed, r.sentAgain.length, r.isOwed(), r.isRefunded(), r.marker()?.txid, r.told], [1, times, true, false, TXID, []], r.said);
  }
  r.is = IN_A_BLOCK;
  await r.round();
  assert.deepEqual([r.signed, r.sentAgain, r.isOwed(), r.isRefunded(), r.marker(), r.told.length], [1, Array(6).fill(RAW), false, true, null, 1], r.said);
  await r.round();
  assert.deepEqual([r.signed, r.sentAgain.length, r.told.length], [1, 6, 1], 'once is enough');
});

test('one that left as it should counts no sooner: until a block has it, it holds its money, goes out again, and is said to be on its way', async (t) => {
  const r = refund(t, 'job-usual', async () => TXID, [async () => ({ txid: TXID })]);
  const spent = () => (fs.existsSync(SPEND_LEDGER_PATH) ? fs.readFileSync(SPEND_LEDGER_PATH, 'utf8').split('\n').filter((l) => l.includes('job-usual') && l.includes(TXID)).length : 0);
  for (const [times, is] of [[0, WAITS], [1, WAITS], [2, null], [3, REPLACED]]) {
    r.is = is;
    await r.round();
    assert.deepEqual([r.signed, r.sentAgain.length, r.isOwed(), r.isRefunded(), r.told, spent()], [1, times, true, false, [], 1], r.said);
    assert.deepEqual([r.marker().rawhex, r.marker().running, coinsOf(RAW).every((c) => keptCoins(LAST - 40).has(c))], [RAW, false, true]);
    assert.match(r.said, times ? new RegExp(`It was sent as ${TXID}, and no block has it yet`) : /It counts as refunded once a block has it\./);
    assert.doesNotMatch(r.said, /BLOCKED|failed|interrupted|refunds (?:report|unblock)/, 'nothing is wrong, and nobody has to do anything');
    const { state, isYours, text, do: command, txid } = r.listed();
    assert.deepEqual([state, isYours, command, txid], ['on_its_way', false, null, TXID]);
    assert.match(text, /no block has it yet\..*sent again by itself/);
  }
  r.is = IN_A_BLOCK;
  await r.round();
  assert.deepEqual([r.signed, r.sentAgain.length, r.isOwed(), r.isRefunded(), r.marker(), r.told.length, spent()], [1, 3, false, true, null, 1, 1], r.said);
  assert.match(r.told[0], new RegExp(TXID));
});

test('with a Verus node of our own, that one says whether a block has it, and nobody else', async (t) => {
  const r = refund(t, 'job-own-node', async () => TXID, [async () => ({ txid: TXID })]);
  const own = { say: null, asked: [] };
  r.state.agents[0].key = { ownNode: { call: async (method, params) => {
    own.asked.push([method, ...params]);
    if (own.say instanceof Error) throw own.say;
    return own.say;
  } } };
  r.is = { confirmations: 3, orphaned: false }; // Junction41 may be on another branch
  for (const say of [Object.assign(new Error('no such transaction'), { code: 'NODE_SAID_NO', rpcCode: -5 }), new Error('ECONNREFUSED'), null, { txid: TXID }, { txid: TXID, blockhash: 'aa', height: -1, confirmations: 0 },
    { txid: 'ab'.repeat(32), blockhash: 'aa', confirmations: 5 }]) {
    own.say = say;
    await r.round();
    assert.deepEqual([r.isOwed(), r.isRefunded(), r.marker()?.txid, r.told], [true, false, TXID, []], JSON.stringify(say));
  }
  assert.deepEqual(own.asked[0], ['getrawtransaction', TXID, 1]);
  r.is = null;
  own.say = { txid: TXID, blockhash: 'aa', height: 5, confirmations: 1 };
  await r.round();
  assert.deepEqual([r.isOwed(), r.isRefunded(), r.marker(), r.told.length], [false, true, null, 1], r.said);
});

test('one that was sent late counts no sooner either, and the wallet is free meanwhile', async (t) => {
  let sent;
  const r = refund(t, 'job-slow', () => new Promise((resolve) => { sent = resolve; }), [async () => ({ txid: TXID })]);
  r.is = WAITS;
  await cli.drainPendingRefunds(r.state, { sendDeadlineMs: 20 });
  assert.equal(r.marker().running, true);
  r.said = '';
  sent(TXID);
  await new Promise((resolve) => { setTimeout(resolve, 30); });
  assert.match(r.said, /the late send landed: [0-9a-f]{64}\. It counts as refunded once a block has it/);
  assert.deepEqual([r.isOwed(), r.isRefunded(), r.marker().running, r.listed().state, r.told], [true, false, false, 'on_its_way', []], r.said);
  assert.equal(fs.existsSync(cli.walletStamps('agent-1').lockPath), false);
  await r.round();
  assert.deepEqual([r.signed, r.sentAgain], [1, [RAW]], r.said);
  r.is = IN_A_BLOCK;
  await r.round();
  assert.deepEqual([r.signed, r.sentAgain.length, r.isOwed(), r.isRefunded(), r.marker(), r.told.length], [1, 1, false, true, null, 1], r.said);
});

test('another program noted it while this one asked for its block: the buyer isn\'t told a second time', async (t) => {
  const r = refund(t, 'job-twice', async () => TXID);
  await r.round();
  r.state._testAgentSession.client.getTxStatus = async (txid) => {
    cli.updatePendingRefunds((m) => { m['job-twice'].status = 'refunded'; });
    cli.clearRefundInflight('job-twice');
    return { txid, ...IN_A_BLOCK };
  };
  await r.round();
  assert.deepEqual([r.signed, r.sentAgain, r.told, r.isOwed()], [1, [], [], false], r.said);
});

test('without its signed transaction, as an older version left it, nobody says that it goes on by itself; a block ends it all the same', async (t) => {
  const r = refund(t, 'job-before', async () => assert.fail('signed again'), [async () => assert.fail('sent again')]);
  cli.markRefundInflight('job-before', { buyerAddress: 'iBuyerTest', amount: 1, currency: 'VRSC', txid: TXID, sentAt: Date.now() });
  await r.round();
  assert.deepEqual([r.isOwed(), r.listed().state, r.listed().isYours], [true, 'blocked', true], r.said);
  r.is = IN_A_BLOCK;
  await r.round();
  assert.deepEqual([r.isOwed(), r.isRefunded(), r.marker()], [false, true, null], r.said);
});

test('no node is named, as mainnet allows: Junction41\'s word makes an end of it, and silence doesn\'t', async (t) => {
  let height = LAST + 9;
  const r = refund(t, 'job-no-node', async () => TXID, [async () => { throw refusedForGood(); }], { getChainInfo: async () => ({ blockHeight: height }) });
  await r.round();
  const no = async () => { throw new Error('not configured'); };
  r.state.chainSource = { describe: () => ({ state: 'refused' }), getHeight: no, getTransaction: no, isUnspent: no };
  height = LAST + 10;
  await r.round();
  assert.equal(r.marker().isOver, undefined, 'one that is named and can\'t be asked says nothing');
  r.state.chainSource.describe = () => ({ state: 'not_configured' });
  r.is = WAITS;
  await r.round();
  assert.equal(r.marker().isOver, undefined, 'it waits there');
  r.is = null;
  await r.round();
  assert.deepEqual([r.marker().isOver, r.isOwed(), r.isRefunded()], [true, true, false], r.said);
});

test('its block was replaced, and it can\'t get into another one any more: that is an end too, and the list names the command', async (t) => {
  const r = refund(t, 'job-replaced', async () => TXID, [async () => { throw refusedForGood(); }], { getChainInfo: async () => ({ blockHeight: height }) });
  let height = LAST + 9;
  let ours = { txid: TXID, blockhash: 'aa', height: -1, confirmations: 0 };
  const { getTransaction } = r.state.chainSource;
  r.state.chainSource = { ...r.state.chainSource, getHeight: async () => height, isUnspent: async () => true, getTransaction: async (txid) => (txid === TXID ? ours : getTransaction(txid)) };
  r.is = REPLACED;
  await r.round();
  await r.round();
  assert.deepEqual([r.sentAgain.length, r.marker().isOver, r.listed().state], [1, undefined, 'on_its_way'], 'a block too early');
  height = LAST + 10;
  ours = { txid: TXID };
  await r.round();
  assert.equal(r.marker().isOver, undefined, 'one of the two still has it waiting');
  [r.is, ours] = [WAITS, { txid: TXID, blockhash: 'aa', height: -1, confirmations: 0 }];
  await r.round();
  assert.equal(r.marker().isOver, undefined, 'and so has the other one');
  r.is = REPLACED;
  await r.round();
  assert.deepEqual([r.marker().isOver, r.isOwed(), r.isRefunded(), r.told], [true, true, false, []], r.said);
  assert.deepEqual([r.listed().state, r.listed().isYours, r.listed().do], ['blocked', true, 'j41-dispatcher refunds unblock job-replaced']);
  assert.match(r.said, /Send the refund anew: j41-dispatcher refunds unblock job-replaced/);
  const times = r.sentAgain.length;
  height = null;
  await r.round();
  assert.deepEqual([r.marker().isOver, r.sentAgain.length], [true, times], 'over stays over, also while nobody says how far the chain is');
});

test('what the owner is told while it is on its way: it was sent, nothing is to be done, and it can\'t be taken back', async (t) => {
  const r = refund(t, 'job-asked', async () => TXID, [async () => ({ txid: TXID })]);
  cli.updatePendingRefunds((m) => { m['job-asked'].status = 'pending_approval'; });
  const approve = () => { r.said = ''; return cli.refundsApprove(r.state, 'job-asked', { yes: true }); };
  await approve();
  assert.match(r.said, new RegExp(`It counts as refunded once a block has it[^]*✅ Sent for job-aske: ${TXID}, and it waits for a block now`));
  assert.doesNotMatch(r.said, /record is not complete/);
  await approve();
  assert.match(r.said, new RegExp(`It was sent as ${TXID}, and no block has it yet`));
  assert.doesNotMatch(r.said, /REFUSED|cannot tell/);
  r.said = '';
  await cli.refundsApproveAll(r.state, { yes: true });
  assert.match(r.said, /1 refund\(s\) were sent and wait for a block/);
  assert.doesNotMatch(r.said, /BLOCKED|SKIPPED/);
  assert.throws(() => cli.refundsReject(r.state, 'job-asked', {}), /already sent/);
  r.said = '';
  cli.refundsList(r.state);
  assert.match(r.said, /1 refund\(s\) on the way/);
  assert.doesNotMatch(r.said, /BLOCKED|cannot tell/);
  await assert.rejects(() => cli.refundsReport(r.state, 'job-asked', 'ab'.repeat(32)), new RegExp(`sent ${TXID} for job-asked, and it may still confirm`));
  assert.deepEqual(await cli.refundsReport(r.state, 'job-asked', TXID), { recorded: false, queued: true });
  assert.equal(cli.loadPendingRefunds()['job-asked'].status, 'approved');
  assert.deepEqual([r.signed, r.sentAgain], [1, []]);
  r.is = IN_A_BLOCK;
  await r.round();
  const { status, refundTxid } = cli.loadPendingRefunds()['job-asked'];
  assert.deepEqual([status, refundTxid, r.isRefunded(), r.marker(), r.told.length], ['refunded', TXID, true, null, 1], 'and `refunds list --all` keeps it');
});

test('all at once: what was sent isn\'t counted as waiting for a place in the hour', async (t) => {
  const r = refund(t, 'job-all', async () => TXID, [async () => ({ txid: TXID })]);
  await cli.refundsApproveAll(r.state, { yes: true });
  assert.match(r.said, /approve-all: 1 sent, 0 approved but NOT yet sent/);
  assert.doesNotMatch(r.said, /rate limit/);
});

test('too little money, and some is held for another refund: that is said beside what to do', async (t) => {
  const r = refund(t, 'job-poor');
  r.state._testAgentSession.sendCurrency = async () => { throw new Error('Insufficient funds'); };
  await r.round();
  assert.match(r.said, /Nothing was sent\. Fund the agent/);
  assert.doesNotMatch(r.said, /held for another/);
  cli.markRefundInflight('job-holds', { buyerAddress: 'iBuyerTest', amount: 1, currency: 'VRSC', txid: TXID, rawhex: RAW, sentAt: Date.now() });
  t.after(() => cli.clearRefundInflight('job-holds'));
  await r.round();
  assert.match(r.said, /Nothing was sent\. Fund the agent[^]*Some money may be held for another refund or payment that no block has yet/);
  assert.deepEqual([r.marker(), r.isOwed()], [null, true]);
});

test('an answer that names another transaction, or none, ends nothing', async (t) => {
  const r = refund(t, 'job-other', async () => { throw alone(); }, [async () => ({ txid: 'ab'.repeat(32) }), async () => ({}), async () => null]);
  for (let round = 0; round < 4; round++) await r.round();
  assert.deepEqual([r.signed, r.sentAgain.length, r.isRefunded(), r.marker()?.txid], [1, 3, false, TXID], r.said);
  assert.deepEqual([r.marker().sentAt, r.listed().state], [undefined, 'blocked'], 'nor does it say that it was sent');
});

test('a block has it already: it is recorded, and not sent again', async (t) => {
  const r = refund(t, 'job-known', async () => { throw alone(); }, [async () => assert.fail('sent again')]);
  await r.round();
  r.is = IN_A_BLOCK;
  await r.round();
  assert.deepEqual([r.signed, r.sentAgain, r.isRefunded(), r.marker()], [1, [], true, null], r.said);
});

test('cut off after it was signed: the same transaction goes out, and no second one is signed', async (t) => {
  const r = refund(t, 'job-cut', async () => assert.fail('signed again'), [async () => ({ txid: TXID })]);
  cli.markRefundInflight('job-cut', { buyerAddress: 'iBuyerTest', amount: 1, currency: 'VRSC', running: true, rawhex: RAW, expiryHeight: LAST, pid: 2 ** 22 - 3, nonce: 'another boot' });
  await r.round();
  assert.deepEqual([r.signed, r.sentAgain, r.isRefunded(), r.marker().txid], [0, [RAW], false, TXID], r.said);
  r.is = IN_A_BLOCK;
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
    assert.deepEqual([r.isRefunded(), r.marker().lastError, r.listed().state], [false, undefined, 'on_its_way'], r.said);
    r.is = IN_A_BLOCK;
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
  const marker = r.marker();
  cli.markRefundInflight('job-spent', { ...marker, sentAt: Date.now() }); // also one that had left as it should
  assert.deepEqual([listed().state, listed().isYours], ['blocked', true]);
  cli.markRefundInflight('job-spent', marker);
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
  r.is = IN_A_BLOCK;
  await r.round();
  assert.deepEqual([r.signed, left, r.isRefunded()], [2, 1, true], r.said);
});
