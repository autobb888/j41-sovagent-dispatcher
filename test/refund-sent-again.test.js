'use strict';
/**
 * A refund counts once it is in a block. Until then its marker keeps the signed transaction, whether that is out or may be, and each round sends the same one
 * again. No round ever signs a second one, and nobody hears before that the buyer has the money. That block can still be replaced: what was signed is kept,
 * with the money that it needs, until it is ten blocks deep.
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
const { fits, pays } = require('./helpers/refund-fits');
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

const KEPT = (jobId) => path.join(DIR, 'refund-locks', `${jobId}.kept.json`);
const WAITS = { confirmations: 0, orphaned: false };
const REPLACED = { confirmations: 0, orphaned: true };
const IN_A_BLOCK = { confirmations: 1, orphaned: false };
const deep = (confirmations) => ({ confirmations, orphaned: false });

/**
 * One approved refund. `send`: what comes after its transaction was signed. `again`: what each sending of the same one gives, the last one for all after it.
 * `r.is`: what Junction41 says of the transaction, null while it doesn't know it. `r.told`: what the buyer was told.
 */
function refund(t, jobId, send, again = [], client = {}) {
  fs.rmSync(path.join(DIR, 'refund-locks'), { recursive: true, force: true });
  fs.rmSync(SPEND_LEDGER_PATH, { force: true }); // all of them are the same transaction here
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
      client: { getChainInfo: async () => ({ blockHeight: LAST - 40 }), sendChatMessage: async (_job, text) => { r.told.push(text); }, getTxStatus: async (txid) => (r.is ? { txid, ...r.is } : unknown()), broadcast: async (hex) => { r.sentAgain.push(hex); return (again.length > 1 ? again.shift() : again[0])(); }, ...client },
    },
  }, { addresses: ['iBuyerTest'] });
  const { getTransaction } = state.chainSource;
  state.chainSource.getHeight = async () => (await state._testAgentSession.client.getChainInfo()).blockHeight; // neither is behind the other
  r.chain = {}; // `txid`: what the seller's own look at the chain gives for it, an error too
  state.chainSource.getTransaction = async (txid) => {
    const asJunction41 = () => r.is && { txid, blockhash: 'aa', confirmations: r.is.orphaned ? 0 : r.is.confirmations };
    const is = Object.hasOwn(r.chain, txid) ? r.chain[txid] : txid === TXID ? asJunction41() : await getTransaction(txid);
    if (is instanceof Error) throw is;
    return is;
  };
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

test('without a Verus node of our own, Junction41 and the node that is named both have to say that a block has it', async (t) => {
  const r = refund(t, 'job-both-say', async () => TXID, [async () => ({ txid: TXID })]);
  const at = (confirmations) => ({ txid: TXID, blockhash: confirmations ? 'aa' : undefined, confirmations });
  r.is = deep(3);
  for (const [its, words] of [
    [null, /Junction41 shows [0-9a-f]{64} in a block, and your Verus node doesn't, since .* UTC\. Until both say the same it stays as it is here, and nothing else is sent for it\./], [at(0), /and your Verus node doesn't, since/], [at(-1), /and your Verus node doesn't, since/],
    [new Error('ECONNREFUSED'), /Your Verus node hasn't answered since/], [{ ...at(9), txid: 'ab'.repeat(32) }, /Your Verus node hasn't answered since/],
  ]) {
    r.chain[TXID] = its;
    await r.round();
    assert.deepEqual([r.isOwed(), r.isRefunded(), r.marker()?.txid, r.told], [true, false, TXID, []], JSON.stringify(its));
    assert.match(r.said, words);
  }
  [r.is, r.chain[TXID]] = [WAITS, at(3)];
  await r.round();
  assert.deepEqual([r.isRefunded(), r.told], [false, []], 'the other way round too');
  assert.doesNotMatch(r.said, /Junction41 shows/);
  r.is = deep(3);
  await r.round();
  assert.deepEqual([r.isOwed(), r.isRefunded(), r.marker(), r.told.length], [false, true, null, 1], r.said);

  const sent = r.sentAgain.length;
  for (const [j41, its, isSaid] of [[deep(50), at(9)], [deep(9), at(50)], [deep(50), new Error('ECONNREFUSED')], [deep(50), null, true], [null, at(50), true], [deep(9), at(9)]]) {
    [r.is, r.chain[TXID]] = [j41, its];
    await r.round();
    assert.deepEqual([fs.existsSync(KEPT('job-both-say')), r.listed()?.state, r.sentAgain.length], [true, isSaid && 'on_its_way', sent], `${JSON.stringify([j41, its])}: neither deep enough nor gone`);
  }
  [r.is, r.chain[TXID]] = [deep(10), at(11)];
  await r.round();
  assert.equal(fs.existsSync(KEPT('job-both-say')), false);
});

/** Time goes on for this program by `ms` more. */
function later(t) {
  const { now } = Date;
  let ahead = 0;
  t.mock.method(Date, 'now', () => now() + ahead);
  return (ms) => { ahead += ms; };
}
const MINUTE = 60_000;
const SINCE = 'since \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC';

test('Junction41 and the node don\'t agree, or the node is away: the list says so and since when, what helps, and one event comes', async (t) => {
  const pass = later(t);
  for (const [jobId, j41, its, words, helps] of [
    ['job-differs-1', deep(3), null, `Junction41 shows ${TXID} in a block, and your Verus node doesn't, ${SINCE}\\.`, /name another Verus node as rpc_url under \[chain\] in config\.toml, and start the dispatcher again/],
    ['job-differs-2', WAITS, { txid: TXID, blockhash: 'aa', confirmations: 3 }, `Your Verus node shows ${TXID} in a block, and Junction41 doesn't, ${SINCE}\\.`, /tell Junction41/],
    ['job-differs-3', WAITS, new Error('ECONNREFUSED'), `Your Verus node hasn't answered ${SINCE}, so nobody can say whether a block has ${TXID}\\.`, /name another Verus node as rpc_url/],
  ]) {
    const r = refund(t, jobId, async () => TXID, [async () => ({ txid: TXID })]);
    const heard = [];
    r.state.emitEvent = (type, data) => { heard.push([type, data]); };
    r.is = WAITS;
    await r.round();
    [r.is, r.chain[TXID]] = [j41, its];
    await r.round();
    const { since } = r.marker().differs;
    let item = r.listed();
    assert.deepEqual([item.state, item.isYours, item.do, heard], ['on_its_way', false, null, []], jobId);
    assert.match(item.text, new RegExp(`${words} Until both say the same it stays as it is here, and nothing else is sent for it\\. That is usual for a few minutes\\.`));
    assert.match(r.said, new RegExp(words), 'the log says it, whichever of them has it');
    pass(5 * MINUTE);
    const { renameSync } = fs;
    const full = t.mock.method(fs, 'renameSync', (from, to) => { if (String(to).endsWith('.inflight.json')) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); return renameSync(from, to); });
    await r.round();
    assert.deepEqual(heard, [], 'it couldn\'t be noted that it was told');
    full.mock.restore();
    for (const _round of [1, 2]) {
      await r.round();
      item = r.listed();
      assert.deepEqual([item.state, item.isYours, r.marker().differs.since, r.told, r.isOwed()], ['on_its_way', true, since, [], true]);
      assert.match(item.text, helps);
      assert.doesNotMatch(item.text, /usual|nothing for you to do/i);
      assert.deepEqual(heard.map(([type, is]) => [type, is.jobId, is.agentId, is.amount, is.buyerAddress, is.reason]), [['refund.needs_review', jobId, 'agent-1', 1, 'iBuyerTest', item.text]], 'once');
    }
    r.said = '';
    cli.refundsList(r.state);
    assert.match(r.said, new RegExp(`1 refund\\(s\\) that aren't settled[^]*${words}[^]*NOT-SETTLED`));
    assert.doesNotMatch(r.said, /nothing to do/i);
    const { client } = r.state._testAgentSession;
    const { getTxStatus } = client;
    client.getTxStatus = async () => { throw new Error('ECONNREFUSED'); };
    await r.round();
    assert.equal(r.marker().differs.since, since, 'Junction41 says nothing now: it stays as it was');
    client.getTxStatus = getTxStatus;
    r.said = '';
    assert.deepEqual(await cli.refundsReport(r.state, jobId, TXID), { recorded: false, queued: true });
    assert.match(r.said, new RegExp(words));
    await assert.rejects(() => cli.refundsReport(r.state, jobId, 'ab'.repeat(32)), (e) => new RegExp(`it may still confirm\\. .*${words}`).test(e.message) && !/about an hour/.test(e.message));
    const { stderr, status } = require('node:child_process').spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'refunds', 'unblock', jobId], { env: { ...process.env, HOME, NODE_ENV: 'production' }, encoding: 'utf8', timeout: 60_000, input: '' });
    assert.equal(status, 1);
    assert.match(stderr, new RegExp(words));

    r.is = WAITS;
    delete r.chain[TXID];
    await r.round();
    assert.deepEqual([r.marker().differs, r.listed().isYours], [undefined, false], 'both say that no block has it');
    [r.is, r.chain[TXID]] = [j41, its];
    await r.round();
    [r.is, r.chain[TXID]] = [deep(3), { txid: TXID, blockhash: 'aa', confirmations: 3 }];
    await r.round();
    assert.deepEqual([r.isRefunded(), r.told.length, r.listed(), heard.length, JSON.parse(fs.readFileSync(KEPT(jobId), 'utf8')).differs], [true, 1, undefined, 1, undefined]);
  }
});

test('a refund that counts, and one of them doesn\'t show it any more: that is said too, and an absent node says nothing against it', async (t) => {
  const pass = later(t);
  const r = refund(t, 'job-counts-2', async () => TXID, []);
  const heard = [];
  r.state.emitEvent = (type, data) => { heard.push(data.reason); };
  r.is = IN_A_BLOCK;
  await r.round();
  const at = { txid: TXID, blockhash: 'aa', confirmations: 3 };
  [r.is, r.chain[TXID]] = [deep(3), new Error('ECONNREFUSED')];
  await r.round();
  assert.equal(r.listed(), undefined);
  for (const [j41, its, words] of [[deep(3), null, 'Junction41 shows'], [null, at, 'Your Verus node shows'], [null, new Error('ECONNREFUSED'), 'Your Verus node hasn\'t answered']]) {
    [r.is, r.chain[TXID]] = [j41, its];
    pass(5 * MINUTE);
    await r.round();
    const { state, text } = r.listed();
    assert.equal(state, 'on_its_way');
    assert.ok(text.startsWith(words), text);
    assert.match(r.said, new RegExp(words));
    r.said = '';
    cli.refundsList(r.state);
    assert.match(r.said, new RegExp(`1 refund\\(s\\) that aren't settled[^]*${words}`));
    assert.equal(r.said.match(/job-counts-2/g).length, 1, 'in one group only');
  }
  assert.equal(heard.length, 1);
  await assert.rejects(() => cli.refundsReport(r.state, 'job-counts-2', 'ab'.repeat(32)), /it may still confirm\. .*Your Verus node hasn't answered/);
  fs.writeFileSync(KEPT('job-counts-2'), JSON.stringify({ ...JSON.parse(fs.readFileSync(KEPT('job-counts-2'), 'utf8')), goneAt: 1, isOver: true }));
  assert.equal(r.listed().state, 'lost');
  [r.is, r.chain[TXID]] = [null, at];
  await r.round();
  assert.equal(r.listed().state, 'on_its_way', 'one of them shows it in a block: so nobody pays it by hand');
  r.is = deep(3);
  await r.round();
  assert.deepEqual([r.listed(), fs.existsSync(KEPT('job-counts-2'))], [undefined, true]);
});

test('one that was noted as over, and one of them shows it in a block: so it isn\'t over. Where the node is only away, it stays over', async (t) => {
  const r = refund(t, 'job-over-or-not', async () => TXID, [async () => ({ txid: TXID })]);
  r.is = WAITS;
  await r.round();
  const marker = path.join(DIR, 'refund-locks', 'job-over-or-not.inflight.json');
  const is = r.marker();
  for (const [who, words] of [['junction41', /^Junction41 shows/], ['node', /^Your Verus node shows/], [null, /can't be mined any more.*Unblock it/]]) {
    fs.writeFileSync(marker, JSON.stringify({ ...is, isOver: true, differs: { who, node: 'your Verus node', since: Date.now() } }));
    assert.match(r.listed().text, words);
    r.said = '';
    cli.refundsList(r.state);
    assert.equal(/aren't settled/.test(r.said), who !== null);
    assert.equal(/can't be mined any more/.test(r.said), who === null);
  }
  fs.writeFileSync(marker, JSON.stringify({ ...is, differs: { who: 'junction41', node: 'your Verus node', since: Date.now() } }));
  cli.updatePendingRefunds((m) => { delete m['job-over-or-not']; });
  r.said = '';
  cli.refundsList(r.state);
  assert.match(r.said, /1 in-flight marker\(s\) with NO ledger entry/);
  assert.doesNotMatch(r.said, /Until both say the same/, 'no round looks at it any more');
});

test('the node that is asked is the dispatcher\'s own, and it is off: the list says how to start it', async (t) => {
  const pass = later(t);
  const r = refund(t, 'job-own-off', async () => TXID, [async () => ({ txid: TXID })]);
  r.is = WAITS;
  await r.round();
  r.state.chainSource = { describe: () => ({ state: 'configured', isOwn: true }), getTransaction: async () => { throw new Error('ECONNREFUSED'); } };
  r.is = deep(3);
  await r.round();
  pass(5 * MINUTE);
  const { isYours, text } = r.listed();
  assert.equal(isYours, true);
  assert.match(text, /Your Verus node hasn't answered since .* If it stays so, see how your own Verus node is: j41-dispatcher node status\. If it is off, start it: j41-dispatcher node start\.$/);
});

test('refunds report, while no dispatcher runs, and one of them shows no block of a refund that counts: it says that, and since when', async (t) => {
  const r = refund(t, 'job-at-terminal', async () => TXID, []);
  r.is = IN_A_BLOCK;
  await r.round();
  fs.writeFileSync(KEPT('job-at-terminal'), JSON.stringify({ ...JSON.parse(fs.readFileSync(KEPT('job-at-terminal'), 'utf8')), goneAt: 1 }));
  [r.is, r.chain[TXID]] = [WAITS, new Error('ECONNREFUSED')];
  r.said = '';
  assert.deepEqual(await cli.refundsReport(r.state, 'job-at-terminal', TXID), { recorded: false, queued: true });
  assert.match(r.said, new RegExp(`Your Verus node hasn't answered ${SINCE}`));
  assert.doesNotMatch(r.said, /can't be seen now/);
  [r.is, r.chain[TXID]] = [WAITS, null];
  await cli.refundsReport(r.state, 'job-at-terminal', TXID);
  assert.equal(JSON.parse(fs.readFileSync(KEPT('job-at-terminal'), 'utf8')).differs, undefined);
});

test('an rpc_url that can\'t be asked: the refund waits, and the list names what is wrong with it at once', async (t) => {
  const r = refund(t, 'job-bad-url', async () => TXID, [async () => ({ txid: TXID })]);
  r.is = WAITS;
  await r.round();
  const heard = [];
  r.state.emitEvent = (_type, { reason }) => { heard.push(reason); };
  r.state.chainSource = require('../src/access-contract-keycheck').chainSourceFromConfig({ platform: { network: 'verustest' }, chain: { rpc_url: 'ftp://127.0.0.1' } });
  r.is = deep(3);
  await r.round();
  const { isYours, text } = r.listed();
  assert.deepEqual([isYours, r.isOwed(), heard], [true, true, [text]]);
  assert.match(text, new RegExp(`Whether a block has ${TXID} can't be seen: \\[chain\\] rpc_url .*Mend that in config\\.toml, and start the dispatcher again\\.`));
});

test('a node that shows no transactions, or none at all: then Junction41\'s word counts, and the log says so once', async (t) => {
  const nodeSays = [];
  for (const [jobId, source] of [
    ['job-shows-none', { describe: () => ({ state: 'configured' }), getTransaction: async () => { throw Object.assign(new Error('Method not found'), { code: 'CHAIN_RPC_ERROR', rpcCode: -32601 }); } }],
    ['job-none-named', { describe: () => ({ state: 'not_configured' }) }],
    ['job-shows-none-2', { describe: () => ({ state: 'configured' }), getTransaction: async () => { throw Object.assign(new Error('Method not found'), { code: 'CHAIN_RPC_ERROR', rpcCode: -32601 }); } }],
  ]) {
    const r = refund(t, jobId, async () => TXID, []);
    r.is = WAITS;
    await r.round();
    r.state.chainSource = source;
    r.is = IN_A_BLOCK;
    await r.round();
    assert.deepEqual([r.isRefunded(), r.told.length], [true, 1], jobId);
    nodeSays.push(...r.said.split('\n').filter((line) => /shows no transactions/.test(line)));
  }
  assert.equal(nodeSays.length, 1, nodeSays.join('\n'));
  assert.match(nodeSays[0], /Your Verus node shows no transactions, so whether a block has a refund is Junction41's word alone\. If a second one is to look too, name another Verus node as rpc_url under \[chain\] in config\.toml, and start the dispatcher again\./);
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

test('only our own node has one whose send took longer than a round: the list says that too', async (t) => {
  let end;
  const r = refund(t, 'job-late-node', () => new Promise((_ok, no) => { end = no; }));
  await cli.drainPendingRefunds(r.state, { sendDeadlineMs: 20 });
  assert.equal(r.marker().running, true);
  end(alone());
  for (let i = 0; i < 200 && r.marker().running; i++) await new Promise((ok) => { setTimeout(ok, 5); });
  assert.deepEqual([r.isOwed(), r.marker().running, r.listed().isYours], [true, false, false], r.said);
  assert.match(r.listed().text, /^It is on its way from your own Verus node/);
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
  assert.deepEqual([r.isOwed(), r.isRefunded(), r.marker(), fs.existsSync(KEPT('job-before'))], [false, true, null, false], r.said);

  const other = refund(t, 'job-before-2', async () => assert.fail('signed again'));
  cli.markRefundInflight('job-before-2', { buyerAddress: 'iBuyerTest', amount: 1, currency: 'VRSC', txid: TXID });
  assert.equal(other.listed().do, 'j41-dispatcher refunds report job-before-2 <txid>');
  other.chain['ab'.repeat(32)] = pays('ab'.repeat(32), [['iBuyerTest', 1]]);
  assert.equal((await cli.refundsReport(other.state, 'job-before-2', 'ab'.repeat(32))).recorded, true, 'nobody could say when that one is over');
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

const sorted = (coins) => [...coins].sort();

/** What a transaction may look like that can't be noted as the refund of 1 VRSC to iBuyerTest, and what is said of it. */
const notYet = (txid) => [
  [Object.assign(new Error('ECONNREFUSED'), { code: 'CHAIN_RPC_UNREACHABLE' }), /doesn't answer.*Nothing was noted\./],
  [null, /doesn't know .*Nothing was noted\./],
  [pays('ef'.repeat(32), [['iBuyerTest', 1]]), /doesn't know /],
  [pays(txid, [['iBuyerTest', 1]], { blockhash: undefined, confirmations: undefined }), /No block has .* yet\./],
  [pays(txid, [['iBuyerTest', 1]], { confirmations: -1 }), /No block has .* yet\./],
  [pays(txid, [['iBuyerTest', 0.99999999]]), /pays iBuyerTest 0\.99999999 VRSC, and this refund is 1 VRSC\. Nothing was noted\./],
  [pays(txid, [['iSomebodyElse', 1]]), /pays iBuyerTest nothing, and this refund is 1 VRSC/],
];

test('its first block is replaced after it counted: its money was kept, the same one goes out again, and it is let go ten blocks deep', async (t) => {
  const r = refund(t, 'job-lost', async () => TXID, [async () => { throw refusedForGood(); }, async () => ({ txid: TXID })]);
  const COINS = sorted(coinsOf(RAW));
  r.is = IN_A_BLOCK;
  await r.round();
  assert.deepEqual([r.isRefunded(), r.isOwed(), r.marker(), r.told.length, r.listed()], [true, false, null, 1, undefined], 'it counts, and nothing is to be said of it');
  assert.deepEqual(sorted(keptCoins()), COINS, 'another write on the VerusID leaves them alone');
  const { getTxStatus } = r.state._testAgentSession.client;
  r.state._testAgentSession.client.getTxStatus = async () => { throw new Error('ECONNREFUSED'); };
  await r.round();
  r.state._testAgentSession.client.getTxStatus = async () => ({ txid: 'ab'.repeat(32), confirmations: 0, orphaned: true });
  await r.round();
  assert.deepEqual([r.sentAgain, r.listed(), r.said], [[], undefined, ''], 'nobody said that it is gone');
  r.state._testAgentSession.client.getTxStatus = getTxStatus;

  for (const [times, is] of [[1, null], [2, REPLACED], [3, WAITS]]) { // the block is gone, and with it the transaction
    r.is = is;
    await r.round();
    assert.deepEqual([r.signed, r.sentAgain, sorted(keptCoins())], [1, Array(times).fill(RAW), COINS], r.said);
    assert.deepEqual([r.isRefunded(), r.isOwed(), r.marker(), r.told.length], [true, false, null, 1], 'it still counts');
    assert.match(r.said, new RegExp(`job-lost: It was refunded as ${TXID}, and no block has that one now`));
    if (times === 1) assert.match(r.said, /was sent again, and it didn't work: missing inputs/);
  }
  const { state, isYours, do: command, text, txid, amount, agentId } = r.listed();
  assert.deepEqual([state, isYours, command, txid, amount, agentId], ['on_its_way', false, null, TXID, '1', 'agent-1']);
  assert.match(text, /The same transaction is sent again by itself until a block has it/);
  r.said = '';
  cli.refundsList(r.state);
  assert.match(r.said, /1 refund\(s\) whose block the chain replaced[^]*job-lost {2}1 VRSC → iBuyerTest\n.*no block has that one now/);
  await assert.rejects(() => cli.refundsReport(r.state, 'job-lost', 'ab'.repeat(32)), new RegExp(`sent ${TXID} for job-lost, and it may still confirm`));
  assert.deepEqual(await cli.refundsReport(r.state, 'job-lost', TXID), { recorded: false, queued: true });

  for (const depth of [1, 9]) {
    r.is = deep(depth);
    await r.round();
    assert.deepEqual([r.sentAgain.length, r.listed(), sorted(keptCoins()), fs.existsSync(KEPT('job-lost'))], [3, undefined, COINS, true], `${depth} deep`);
  }
  r.is = deep(10);
  await r.round();
  assert.deepEqual([r.signed, r.sentAgain.length, [...keptCoins()], fs.existsSync(KEPT('job-lost')), r.told.length], [1, 3, [], false, 1]);
});

test('with a Verus node of our own, that one says how deep it is', async (t) => {
  const r = refund(t, 'job-deep', async () => TXID, [async () => ({ txid: TXID })]);
  let say = { txid: TXID, blockhash: 'aa', confirmations: 1 };
  r.state.agents[0].key = { ownNode: { call: async () => { if (say instanceof Error) throw say; return say; } } };
  await r.round();
  assert.deepEqual([r.isRefunded(), fs.existsSync(KEPT('job-deep'))], [true, true]);
  r.is = deep(50); // Junction41 may be on another branch
  for (const [times, its] of [[0, new Error('ECONNREFUSED')], [0, Object.assign(new Error('it starts'), { code: 'NODE_SAID_NO', rpcCode: -28 })], [1, { txid: TXID, blockhash: 'aa', confirmations: 0 }], [2, { txid: TXID }],
    [3, Object.assign(new Error('no such transaction'), { code: 'NODE_SAID_NO', rpcCode: -5 })], [3, { txid: TXID, blockhash: 'bb', confirmations: 9 }]]) {
    say = its;
    await r.round();
    assert.deepEqual([r.sentAgain.length, fs.existsSync(KEPT('job-deep')), r.isRefunded()], [times, true, true], JSON.stringify(its));
  }
  say = { txid: TXID, blockhash: 'bb', confirmations: 10 };
  await r.round();
  assert.equal(fs.existsSync(KEPT('job-deep')), false);
});

test('its block was replaced, and no other one can have it any more: that is said, its money is free, and the seller notes what they paid instead', async (t) => {
  let height = LAST + 9;
  const r = refund(t, 'job-never', async () => TXID, [async () => { throw refusedForGood(); }], { getChainInfo: async () => ({ blockHeight: height }) });
  const heard = [];
  let isFull = false;
  r.state.emitEvent = (type, data) => { heard.push([type, data]); };
  Object.assign(r.state.chainSource, { getHeight: async () => height, isUnspent: async () => true });
  r.is = IN_A_BLOCK;
  await r.round();
  r.is = null;
  await r.round();
  assert.deepEqual([r.sentAgain.length, r.listed().state], [1, 'on_its_way'], 'a block too early');
  assert.deepEqual(heard, []);
  height = LAST + 10;
  const { renameSync } = fs;
  t.mock.method(fs, 'renameSync', (from, to) => { if (isFull && String(to).endsWith('.kept.json')) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); return renameSync(from, to); });
  isFull = true;
  await r.round();
  assert.deepEqual([r.listed().state, heard], ['on_its_way', []], 'it couldn\'t be noted, so the next round finds it out again');
  isFull = false;
  for (let round = 0; round < 2; round++) {
    await r.round();
    assert.deepEqual([r.signed, r.sentAgain.length, r.isRefunded(), r.isOwed(), [...keptCoins()]], [1, 1, true, false, []], r.said);
    assert.deepEqual(heard.map(([type, { jobId, agentId, amount, buyerAddress }]) => [type, jobId, agentId, amount, buyerAddress]), [['refund.needs_review', 'job-never', 'agent-1', 1, 'iBuyerTest']], 'once');
    assert.match(heard[0][1].reason, /First look on the chain whether the buyer has the money/);
    assert.match(r.said, /no other one can have it any more\. First look on the chain whether the buyer has the money\. If not, pay them yourself[^]*j41-dispatcher refunds report job-never <txid>/);
    assert.doesNotMatch(r.said, /buyer has nothing/, 'nobody here looked');
  }
  assert.deepEqual([r.listed().state, r.listed().isYours, r.listed().do], ['lost', true, 'j41-dispatcher refunds report job-never <txid>']);
  r.said = '';
  cli.refundsList(r.state);
  assert.match(r.said, /1 refund\(s\) that the chain lost[^]*First look on the chain[^]*refunds report job-never <txid>/);
  assert.doesNotMatch(r.said, /buyer has nothing/);
  await assert.rejects(() => cli.refundsReport(r.state, 'job-never', TXID), /can't get into a block any more\. Look on the chain whether the buyer has the money/);
  const theirs = 'ab'.repeat(32);
  for (const [is, words] of notYet(theirs)) {
    r.chain[theirs] = is;
    await assert.rejects(() => cli.refundsReport(r.state, 'job-never', theirs), words, String(words));
    assert.deepEqual([r.listed().state, fs.existsSync(KEPT('job-never'))], ['lost', true], 'nothing is noted');
  }
  r.chain[theirs] = pays(theirs, [['iBuyerTest', 1]]);
  assert.deepEqual(await cli.refundsReport(r.state, 'job-never', theirs), { recorded: true });
  assert.deepEqual([r.listed(), fs.existsSync(KEPT('job-never')), r.signed, r.isRefunded()], [undefined, false, 1, true]);
  await r.round();
  assert.deepEqual([r.signed, r.sentAgain.length], [1, 1], 'and nothing is sent');
});

test('a lost refund that was paid at another address or in two parts: what the chain shows is said, and the person\'s typed yes ends it', async (t) => {
  const theirs = 'ab'.repeat(32);
  const isOver = { goneAt: 1, isOver: true };
  for (const [jobId, to, sees, inQueue] of [
    ['job-word-1', [['RAnotherOfTheBuyer', 1]], `${theirs} pays iBuyerTest nothing, and this refund is 1 VRSC`, true],
    ['job-word-2', [['iBuyerTest', 0.4]], `${theirs} pays iBuyerTest 0.4 VRSC, and this refund is 1 VRSC`, false],
  ]) {
    const r = refund(t, jobId, async () => TXID, []);
    r.is = IN_A_BLOCK;
    await r.round();
    r.is = null;
    const kept = JSON.parse(fs.readFileSync(KEPT(jobId), 'utf8'));
    const keep = (more) => fs.writeFileSync(KEPT(jobId), JSON.stringify({ ...kept, ...more }));
    keep(isOver);
    if (!inQueue) cli.updatePendingRefunds((m) => { delete m[jobId]; });
    r.chain[theirs] = pays(theirs, to);
    const asked = [];
    const report = (yes) => cli.refundsReport(r.state, jobId, theirs, undefined, yes === undefined ? {} : { confirmPaid: async (is) => { asked.push(is); return yes; } });
    for (const yes of [undefined, false]) {
      await assert.rejects(() => report(yes), (e) => e.message === `${sees}. Nothing was noted.`, String(yes));
      assert.equal(r.listed().state, 'lost');
    }
    assert.deepEqual(asked, [sees]);
    for (const [is, words] of notYet(theirs).filter(([is]) => !(is?.vout && is.confirmations > 0))) { // nobody saw it in a block: then no yes counts
      r.chain[theirs] = is;
      await assert.rejects(() => report(true), words, String(words));
    }
    assert.equal(asked.length, 1);
    r.chain[theirs] = pays(theirs, to);
    keep({ goneAt: 1 });
    await assert.rejects(() => report(true), /it may still confirm/, 'a block may still take the first one, so nobody is asked');
    keep(isOver);
    const other = (more) => cli.updatePendingRefunds((m) => { if (more) m['job-first'] = { status: 'refunded', agentInfoId: 'agent-1', refundAmount: 0.4, refundTxid: theirs, ...more }; else delete m['job-first']; });
    other({ buyerAddress: 'iBuyerTest' });
    await assert.rejects(() => report(true), /is noted here for something else already/);
    assert.equal(asked.length, 1, 'it is the refund of another hire');
    other(null);

    r.said = '';
    assert.deepEqual(await report(true), { recorded: true });
    assert.match(r.said, new RegExp(`${theirs} is noted as the refund of ${jobId}, because you say so`));
    assert.deepEqual([r.listed(), fs.existsSync(KEPT(jobId)), r.signed, r.sentAgain], [undefined, false, 1, []]);
    const note = cli.loadPendingRefunds()[jobId];
    assert.deepEqual([note.status, note.refundTxid, note.replacedRefundTxid, note.onYourWord.sees, note.refundAmount, note.buyerAddress], ['refunded', theirs, TXID, sees, 1, 'iBuyerTest']);
    const { state, text } = collect({ dir: DIR, all: true }).items.find(({ key }) => key === jobId);
    assert.deepEqual([state, text], ['refunded', `You said that the buyer was paid with ${theirs}. What the chain shows: ${sees}.`]);
    await r.round();
    assert.deepEqual([r.signed, r.sentAgain], [1, []]);
  }
});

test('the command shows what the chain has, and notes it only for a typed "yes" at a terminal', async (t) => {
  const theirs = 'ab'.repeat(32);
  const r = refund(t, 'job-types', async () => TXID, []);
  r.is = IN_A_BLOCK;
  await r.round();
  fs.writeFileSync(KEPT('job-types'), JSON.stringify({ ...JSON.parse(fs.readFileSync(KEPT('job-types'), 'utf8')), goneAt: 1, isOver: true }));
  const node = require('node:http').createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const { id, method } = JSON.parse(body);
    const result = method === 'getinfo' ? { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', blocks: 5000 } : pays(theirs, [['RAnotherOfTheBuyer', 1]]);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id, result, error: null }));
  });
  await new Promise((ready) => { node.listen(0, '127.0.0.1', ready); });
  const config = path.join(DIR, 'config.toml');
  fs.writeFileSync(config, `[chain]\nrpc_url = "http://127.0.0.1:${node.address().port}"\n`);
  const terminal = path.join(HOME, 'terminal.js');
  fs.writeFileSync(terminal, 'process.stdin.isTTY = true;');
  t.after(() => { node.closeAllConnections(); node.close(); fs.rmSync(config); });
  const types = (typed) => new Promise((resolve, reject) => {
    const child = require('node:child_process').spawn(process.execPath, [...(typed === null ? [] : ['-r', terminal]), path.join(__dirname, '..', 'src', 'cli.js'), 'refunds', 'report', 'job-types', theirs], { env: { ...process.env, HOME, NODE_ENV: 'production' }, timeout: 60_000 });
    let out = '';
    for (const from of [child.stdout, child.stderr]) from.on('data', (c) => { out += c; });
    child.on('error', reject).on('close', (code) => resolve({ code, out }));
    child.stdin.end(typed === null ? '' : `${typed}\n`);
  });
  for (const [typed, code, words] of [[null, 2, /needs a terminal to confirm/], ['y', 1, /pays iBuyerTest nothing, and this refund is 1 VRSC\. Nothing was noted\./], ['yes', 0, /because you say so/]]) {
    assert.equal(r.listed().state, 'lost');
    const is = await types(typed);
    assert.equal(is.code, code, is.out);
    assert.match(is.out, /What the chain shows: (ab){32} pays iBuyerTest nothing, and this refund is 1 VRSC\.[^]*Only you can know/);
    assert.match(is.out, words);
  }
  assert.equal(r.listed(), undefined);
});

test('a blocked send, and the seller names what paid the buyer: it is noted once a block has it and it pays this address the whole amount', async (t) => {
  const theirs = 'cd'.repeat(32);
  const r = refund(t, 'job-named', async () => { throw Object.assign(new Error('socket hang up'), { broadcastAmbiguous: true }); });
  r.state._testAgentSession.sendCurrency = async () => { throw new Error('socket hang up'); }; // as an older version left it: nothing that was signed is here
  await r.round();
  assert.deepEqual([r.marker()?.rawhex, r.listed().state], [undefined, 'blocked']);
  for (const [is, words] of notYet(theirs)) {
    r.chain[theirs] = is;
    await assert.rejects(() => cli.refundsReport(r.state, 'job-named', theirs), words, String(words));
    assert.deepEqual([r.isRefunded(), r.listed().state, cli.loadPendingRefunds()['job-named'].status], [false, 'blocked', 'approved'], 'nothing is noted');
  }
  r.chain[theirs] = pays(theirs, [['RChange', 5], ['iBuyerTest', 0.25], ['iBuyerTest', 0.75]]);
  assert.deepEqual(await cli.refundsReport(r.state, 'job-named', theirs), { recorded: true });
  assert.deepEqual([r.isRefunded(), r.marker(), cli.loadPendingRefunds()['job-named'].refundTxid], [true, null, theirs]);
});

test('one transaction can be more than one refund, if it pays them all', async (t) => {
  const theirs = 'cd'.repeat(32);
  const r = refund(t, 'job-both');
  r.state._testAgentSession.sendCurrency = async () => { throw new Error('socket hang up'); };
  await r.round();
  const other = { status: 'refunded', agentInfoId: 'agent-1', buyerAddress: 'iBuyerTest', orphan: { currency: 'VRSC' }, refundAmount: 0.5, refundTxid: theirs };
  cli.updatePendingRefunds((m) => { m['job-first'] = other; });
  r.chain[theirs] = pays(theirs, [['iBuyerTest', 1.49999999]]);
  await assert.rejects(() => cli.refundsReport(r.state, 'job-both', theirs), /is noted here for something else already, and what is left of it isn't 1 VRSC/);
  r.chain[theirs] = pays(theirs, [['iBuyerTest', 1.5]]);
  const line = (jobId) => fs.appendFileSync(SPEND_LEDGER_PATH, `${JSON.stringify({ event: 'broadcast_outcome', kind: 'refund', jobId, toAddress: 'iBuyerTest', amountSats: '1', txid: theirs })}\n`);
  line('job-sent-long-ago'); // and is in no list any more
  await assert.rejects(() => cli.refundsReport(r.state, 'job-both', theirs), /is noted here for something else already/);
  r.chain[theirs] = pays(theirs, [['iBuyerTest', 1.50000001]]);
  line('job-both'); line('job-first'); // each counts once
  assert.deepEqual(await cli.refundsReport(r.state, 'job-both', theirs), { recorded: true });
});

test('a refund that names another currency: no payment is taken for it, and the same number in the chain\'s own coin least of all', async (t) => {
  const theirs = 'cd'.repeat(32);
  const r = refund(t, 'job-coin');
  r.state._testAgentSession.sendCurrency = async () => { throw new Error('socket hang up'); };
  await r.round();
  const marker = r.marker();
  r.chain[theirs] = pays(theirs, [['iBuyerTest', 1]]);
  for (const currency of ['Bridge.vETH', 'iCtawpxUiCc2sEupt7Z4u8SDAncGZpgSKm', 'VRSCTEST2']) {
    cli.markRefundInflight('job-coin', { ...marker, currency });
    await assert.rejects(() => cli.refundsReport(r.state, 'job-coin', theirs), new RegExp(`This refund is 1 ${currency.replace('.', '\\.')}, and only payments in the chain's own coin can be looked at here\\. Nothing was noted\\.`));
    assert.deepEqual([r.isRefunded(), r.listed().state], [false, 'blocked']);
  }
  for (const currency of ['vrsctest', ' VRSC ', undefined]) { // the same coin, as Junction41 takes its names
    cli.clearRefundInflight('job-coin');
    cli.markRefundInflight('job-coin', { ...marker, currency });
    fs.rmSync(path.join(DIR, 'refunded-jobs.json'), { force: true });
    assert.deepEqual(await cli.refundsReport(r.state, 'job-coin', theirs), { recorded: true }, String(currency));
  }
});

test('one transaction that pays two buyers is the refund of each: what it pays somebody else takes nothing away', async (t) => {
  const theirs = 'cd'.repeat(32);
  const r = refund(t, 'job-of-two');
  r.state._testAgentSession.sendCurrency = async () => { throw new Error('socket hang up'); };
  await r.round();
  const marker = r.marker();
  r.chain[theirs] = pays(theirs, [['iBuyerTest', 1], ['iAnotherBuyer', 1], ['iThirdBuyer', 2]]);
  const note = (more) => cli.updatePendingRefunds((m) => { m['job-first'] = { status: 'refunded', agentInfoId: 'agent-1', orphan: { currency: 'VRSC' }, refundAmount: 1, refundTxid: theirs, ...more }; });
  const sent = (jobId, toAddress) => fs.appendFileSync(SPEND_LEDGER_PATH, `${JSON.stringify({ event: 'broadcast_outcome', kind: 'refund', jobId, toAddress, amountSats: '200000000', txid: theirs })}\n`);
  sent('job-third', 'iThirdBuyer');
  for (const paid of [{ buyerAddress: 'iBuyerTest' }, { buyerAddress: 'iAnotherBuyer', payTo: 'iBuyerTest' }, {}]) { // to this one, or nobody knows to whom
    note(paid);
    await assert.rejects(() => cli.refundsReport(r.state, 'job-of-two', theirs), /is noted here for something else already/, JSON.stringify(paid));
  }
  for (const paid of [{ buyerAddress: 'iAnotherBuyer' }, { buyerAddress: 'iBuyerTest', payTo: 'iAnotherBuyer' }]) {
    note(paid);
    assert.deepEqual(await cli.refundsReport(r.state, 'job-of-two', theirs), { recorded: true });
    fs.rmSync(path.join(DIR, 'refunded-jobs.json'), { force: true });
    cli.markRefundInflight('job-of-two', marker);
  }
  sent('job-first', 'iBuyerTest');
  await assert.rejects(() => cli.refundsReport(r.state, 'job-of-two', theirs), /is noted here for something else already/, 'the list says another one, but it went to this one');
});

test('what else a transaction pays is on file without an amount: then nobody can say what is left of it', async (t) => {
  const theirs = 'cd'.repeat(32);
  const r = refund(t, 'job-left');
  r.state._testAgentSession.sendCurrency = async () => { throw new Error('socket hang up'); };
  await r.round();
  fs.writeFileSync(cli.DISPUTE_REPORTS_PATH, JSON.stringify({ 'job-elsewhere': { txid: theirs, agentInfoId: 'agent-1', queuedAt: new Date().toISOString() } }));
  t.after(() => fs.rmSync(cli.DISPUTE_REPORTS_PATH, { force: true }));
  r.chain[theirs] = pays(theirs, [['iBuyerTest', 100]]);
  await assert.rejects(() => cli.refundsReport(r.state, 'job-left', theirs), /is noted here for something else already/);
});

test('the refund goes on while the chain is looked at: nothing is noted over that', async (t) => {
  const theirs = 'cd'.repeat(32);
  const r = refund(t, 'job-moves');
  r.state._testAgentSession.sendCurrency = async () => { throw new Error('socket hang up'); };
  await r.round();
  const paid = pays(theirs, [['iBuyerTest', 1]]);
  const meanwhile = (change) => { r.state.chainSource.getTransaction = async () => { change(); return paid; }; };
  meanwhile(() => cli.markRefundInflight('job-moves', { ...r.marker(), rawhex: RAW, txid: TXID }));
  await assert.rejects(() => cli.refundsReport(r.state, 'job-moves', theirs), /went on while this looked at the chain\. Nothing was noted\./);
  assert.deepEqual([r.marker().rawhex, r.isRefunded()], [RAW, false]);

  const kept = { ...r.marker(), jobId: 'job-moves', goneAt: 1, isOver: true };
  cli.clearRefundInflight('job-moves');
  fs.writeFileSync(KEPT('job-moves'), JSON.stringify(kept));
  assert.equal(r.listed().state, 'lost');
  meanwhile(() => fs.writeFileSync(KEPT('job-moves'), JSON.stringify({ ...kept, goneAt: undefined, isOver: undefined })));
  await assert.rejects(() => cli.refundsReport(r.state, 'job-moves', theirs), new RegExp(`A block has ${TXID} after all.*Nothing was noted`));
  assert.ok(fs.existsSync(KEPT('job-moves')));
});

test('a marker that can\'t be read: what the refund is, the queue says', async (t) => {
  const theirs = 'cd'.repeat(32);
  const r = refund(t, 'job-torn');
  fs.mkdirSync(path.join(DIR, 'refund-locks'), { recursive: true });
  fs.writeFileSync(path.join(DIR, 'refund-locks', 'job-torn.inflight.json'), '{"at": 1,');
  r.chain[theirs] = pays(theirs, [['iBuyerTest', 0.5]]);
  await assert.rejects(() => cli.refundsReport(r.state, 'job-torn', theirs), /pays iBuyerTest 0\.5 VRSC, and this refund is 1 VRSC/);
  r.chain[theirs] = pays(theirs, [['iBuyerTest', 1]]);
  assert.deepEqual(await cli.refundsReport(r.state, 'job-torn', theirs), { recorded: true });
});

test('no dispatcher runs: refunds report with its own transaction notes it once a block has it, and sends nothing', async (t) => {
  for (const [jobId, send] of [['job-sent', async () => TXID], ['job-alone-2', async () => { throw alone(); }]]) {
    const r = refund(t, jobId, send, [async () => assert.fail('sent again')]);
    r.is = WAITS;
    await r.round();
    const report = () => { r.said = ''; return cli.refundsReport(r.state, jobId, TXID.toUpperCase()); };
    const { getTxStatus } = r.state._testAgentSession.client;
    if (r.marker().sentAt) {
      assert.deepEqual(await report(), { recorded: false, queued: true });
      assert.match(r.said, /no block has it yet/);
      r.state._testAgentSession.client.getTxStatus = async () => { throw new Error('ECONNREFUSED'); };
      assert.deepEqual(await report(), { recorded: false, queued: true });
      assert.match(r.said, new RegExp(`Whether a block has ${TXID} can't be seen now\\. Nothing was noted\\.`));
      assert.doesNotMatch(r.said, /no block has it yet/, 'nobody said that');
      r.state._testAgentSession.client.getTxStatus = getTxStatus;
      const session = r.state._testAgentSession;
      Object.defineProperty(r.state, '_testAgentSession', { configurable: true, get() { throw new Error('AUTH_BACKOFF'); } });
      assert.deepEqual(await report(), { recorded: false, queued: true });
      assert.match(r.said, /can't be seen now/, 'nor where this computer can\'t sign in');
      Object.defineProperty(r.state, '_testAgentSession', { value: session, writable: true });
    }
    assert.deepEqual([r.isRefunded(), r.told], [false, []]);
    r.is = IN_A_BLOCK;
    assert.deepEqual(await report(), { recorded: true });
    const { status, refundTxid } = cli.loadPendingRefunds()[jobId];
    assert.deepEqual([status, refundTxid, r.isRefunded(), r.marker(), r.told.length, r.signed, fs.existsSync(KEPT(jobId))], ['refunded', TXID, true, null, 1, 1, true], r.said);
    assert.match(r.said, new RegExp(`a block has ${TXID}, so it is refunded`));

    r.is = null;
    fs.writeFileSync(KEPT(jobId), JSON.stringify({ ...JSON.parse(fs.readFileSync(KEPT(jobId), 'utf8')), goneAt: 1 }));
    assert.deepEqual(await report(), { recorded: false, queued: true });
    assert.equal(r.listed().state, 'on_its_way');
    r.is = IN_A_BLOCK;
    assert.deepEqual(await report(), { recorded: true });
    assert.deepEqual([r.listed(), fs.existsSync(KEPT(jobId)), r.told.length], [undefined, true, 1], 'a block has it again, and that is all');
  }
});

test('no dispatcher runs: refunds report asks by itself whether a block can still take what was signed', async (t) => {
  const theirs = 'cd'.repeat(32);
  for (const [jobId, isKept] of [['job-ends', false], ['job-ends-2', true]]) {
    let height = LAST + 9;
    const r = refund(t, jobId, async () => TXID, [], { getChainInfo: async () => ({ blockHeight: height }) });
    r.state.chainSource.getHeight = async () => height;
    r.is = isKept ? IN_A_BLOCK : WAITS;
    await r.round();
    [r.is, r.chain[TXID]] = [null, null];
    if (isKept) fs.writeFileSync(KEPT(jobId), JSON.stringify({ ...JSON.parse(fs.readFileSync(KEPT(jobId), 'utf8')), goneAt: 1 }));
    r.chain[theirs] = pays(theirs, [['iBuyerTest', 1]]);
    r.state._testAgentSession.client.getTxStatus = async (txid) => (txid === theirs ? { txid, confirmations: 3 } : unknown());
    await assert.rejects(() => cli.refundsReport(r.state, jobId, theirs), /it may still confirm/);
    height = LAST + 10;
    assert.deepEqual(await cli.refundsReport(r.state, jobId, theirs), { recorded: true });
    assert.deepEqual([r.listed(), r.marker(), fs.existsSync(KEPT(jobId)), r.isRefunded()], [undefined, null, false, true]);
  }
});

test('a refund that is found lost at a terminal: the next round of the dispatcher tells it, once, and again if it is lost another time', async (t) => {
  const r = refund(t, 'job-found-lost', async () => TXID, []);
  r.is = IN_A_BLOCK;
  await r.round();
  const kept = (more) => fs.writeFileSync(KEPT('job-found-lost'), JSON.stringify({ ...JSON.parse(fs.readFileSync(KEPT('job-found-lost'), 'utf8')), ...more }));
  kept({ goneAt: 1, isOver: true }); // as `refunds report` notes it, in a process of its own
  [r.is, r.chain[TXID]] = [WAITS, null];
  await r.round(); // nobody listens to this one's events
  const heard = [];
  r.state.emitEvent = (type, { jobId, agentId, amount, buyerAddress, reason }) => { heard.push([type, jobId, agentId, amount, buyerAddress, reason]); };
  const { renameSync } = fs;
  const full = t.mock.method(fs, 'renameSync', (from, to) => { if (to === KEPT('job-found-lost')) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); return renameSync(from, to); });
  await r.round();
  assert.deepEqual(heard, [], 'it couldn\'t be noted that it was told');
  full.mock.restore();
  for (const _round of [1, 2, 3]) await r.round();
  const { state, text } = r.listed();
  assert.equal(state, 'lost');
  assert.deepEqual(heard, [['refund.needs_review', 'job-found-lost', 'agent-1', 1, 'iBuyerTest', text]]);
  [r.is, r.chain[TXID]] = [IN_A_BLOCK, { txid: TXID, blockhash: 'aa', confirmations: 1 }];
  await r.round();
  assert.equal(r.listed(), undefined);
  kept({ goneAt: 1, isOver: true });
  [r.is, r.chain[TXID]] = [WAITS, null];
  await r.round();
  assert.equal(heard.length, 2);
});

test('refunds reject, and a round of another process begins with that refund in the same moment: it is taken back or sent, never both', async (t) => {
  const r = refund(t, 'job-same-time', async () => TXID, []);
  const queue = path.join(DIR, 'pending-refunds.json');
  const { renameSync } = fs;
  let hasBegun = null;
  t.mock.method(fs, 'renameSync', (from, to) => {
    const is = renameSync(from, to);
    if (to === queue && hasBegun) { const begins = hasBegun; hasBegun = null; begins(); }
    return is;
  });
  const marker = path.join(DIR, 'refund-locks', 'job-same-time.inflight.json');
  const begins = (more) => () => { fs.mkdirSync(path.dirname(marker), { recursive: true }); fs.writeFileSync(marker, JSON.stringify({ jobId: 'job-same-time', at: Date.now(), pid: process.ppid, running: true, buyerAddress: 'iBuyerTest', amount: 1, currency: 'VRSC', ...more })); };
  for (const more of [{}, { running: false, txid: TXID, rawhex: 'aa', sentAt: Date.now() }]) {
    hasBegun = begins(more);
    assert.throws(() => cli.refundsReject(r.state, 'job-same-time', { reason: 'no' }), /can't be taken back/);
    const { status, rejectedReason, rejectedAt } = cli.loadPendingRefunds()['job-same-time'];
    assert.deepEqual([hasBegun, status, rejectedReason, rejectedAt], [null, 'approved', undefined, undefined]);
    fs.rmSync(marker);
  }
  hasBegun = () => { begins({ running: false, txid: TXID, rawhex: 'aa', sentAt: Date.now() })(); const all = JSON.parse(fs.readFileSync(queue, 'utf8')); Object.assign(all['job-same-time'], { status: 'refunded', refundTxid: TXID }); fs.writeFileSync(queue, JSON.stringify(all)); };
  assert.throws(() => cli.refundsReject(r.state, 'job-same-time', { reason: 'no' }), /already sent/);
  assert.equal(cli.loadPendingRefunds()['job-same-time'].status, 'refunded', 'what the round noted meanwhile stays');
  fs.rmSync(marker);
  cli.updatePendingRefunds((m) => { Object.assign(m['job-same-time'], { status: 'approved', refundTxid: undefined }); });
  assert.equal(cli.refundsReject(r.state, 'job-same-time', { reason: 'no' }).status, 'rejected');
  assert.equal(cli.loadPendingRefunds()['job-same-time'].status, 'rejected');
});

test('refunds reject takes no refund that is being sent, or that a block may still take', async (t) => {
  const r = refund(t, 'job-back-off', async () => { throw alone(); }, []);
  await r.round();
  const marker = r.marker();
  assert.equal(marker.sentAt, undefined);
  const reject = () => cli.refundsReject(r.state, 'job-back-off', { reason: 'no' });
  const status = () => cli.loadPendingRefunds()['job-back-off'].status;
  const isRunning = { running: true, pid: process.pid, nonce: require('../src/steal-gate').BOOT_NONCE };
  for (const [more, words] of [
    [{}, /is signed, and a block may still take it, so it can't be taken back/], [{ spentAt: LAST - 40 }, /is signed, and a block may still take it/], [{ sentAt: 1 }, /was already sent, so it can't be taken back/],
    [isRunning, /is being sent right now, so it can't be taken back/], [{ ...isRunning, rawhex: undefined, txid: undefined }, /is being sent right now/],
  ]) {
    cli.markRefundInflight('job-back-off', { ...marker, ...more });
    assert.throws(reject, words, JSON.stringify(more));
    assert.equal(status(), 'approved');
  }
  cli.markRefundInflight('job-back-off', marker);
  const { spawnSync } = require('node:child_process');
  const said = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'refunds', 'reject', 'job-back-off', '--yes'], { env: { ...process.env, HOME, NODE_ENV: 'production' }, encoding: 'utf8', timeout: 60_000, input: '' });
  assert.equal(said.status, 1, said.stdout + said.stderr);
  assert.match(said.stderr, /❌ The refund of job-back-off is signed, .*can't be taken back/);
  assert.doesNotMatch(said.stdout, /About to REJECT/, 'it says so before it asks');
  let height = LAST + 9;
  Object.assign(r.state._testAgentSession.client, { getChainInfo: async () => ({ blockHeight: height }) });
  r.state.chainSource.getHeight = async () => height;
  r.chain[TXID] = null;
  assert.match(await cli.refundsRejectRefusal(r.state, 'job-back-off'), /a block may still take it/);
  height = LAST + 10;
  assert.equal(await cli.refundsRejectRefusal(r.state, 'job-back-off'), null, 'no block can take that one any more, and the command finds that out');
  assert.equal(reject().status, 'rejected');

  const done = refund(t, 'job-counts', async () => TXID, []);
  done.is = WAITS;
  await done.round();
  done.is = IN_A_BLOCK;
  await done.round();
  assert.throws(() => cli.refundsReject(done.state, 'job-counts'), /was already sent, so it can't be taken back/);
  assert.equal(cli.loadPendingRefunds()['job-counts'].status, 'refunded');
});

test('refunds approve on a refund whose block was lost says how it is and what to do, also where the queue has it no more', async (t) => {
  const r = refund(t, 'job-gone-1', async () => TXID, []);
  r.is = IN_A_BLOCK;
  await r.round();
  assert.equal(cli.loadPendingRefunds()['job-gone-1'], undefined);
  const kept = { ...JSON.parse(fs.readFileSync(KEPT('job-gone-1'), 'utf8')), goneAt: 1 };
  const command = (...args) => require('node:child_process').spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'refunds', ...args], { env: { ...process.env, HOME, NODE_ENV: 'production' }, encoding: 'utf8', timeout: 60_000, input: '' });
  for (const inQueue of [false, true]) {
    if (inQueue) cli.updatePendingRefunds((m) => { m['job-gone-1'] = { status: 'refunded', refundTxid: TXID, agentInfoId: 'agent-1', buyerAddress: 'iBuyerTest', refundAmount: 1 }; });
    for (const [isOver, words] of [[true, /It was refunded as [^]*First look on the chain whether the buyer has the money[^]*j41-dispatcher refunds report job-gone-1 <txid>/], [undefined, /no block has that one now[^]*sent again by itself/]]) {
      fs.writeFileSync(KEPT('job-gone-1'), JSON.stringify({ ...kept, isOver }));
      r.said = '';
      await cli.refundsApprove(r.state, 'job-gone-1', { yes: true });
      assert.match(r.said, words);
      assert.doesNotMatch(r.said, /already refunded/);
      const { status, stdout, stderr } = command('approve', 'job-gone', '--yes'); // the beginning of its number is enough
      assert.equal(status, 0, stdout + stderr);
      assert.match(stdout, words);
    }
    assert.match(command('reject', 'job-gone', '--yes').stderr, /❌ The refund of job-gone-1 was already sent, so it can't be taken back/);
  }
  assert.deepEqual([r.signed, r.sentAgain], [1, []]);
  assert.match(command('approve', 'job-none', '--yes').stderr, /No pending refund entry for job job-none/);
});

test('where nobody can look, nothing is noted, and it says what helps', async (t) => {
  const theirs = 'cd'.repeat(32);
  const r = refund(t, 'job-dark');
  r.state._testAgentSession.sendCurrency = async () => { throw new Error('socket hang up'); };
  await r.round();
  const source = r.state.chainSource;
  for (const [is, words] of [
    [{ describe: () => ({ state: 'not_configured' }) }, /No Verus node is named that could look.*rpc_url under \[chain\] in config\.toml/],
    [{ ...source, getTransaction: async () => { throw Object.assign(new Error('Method not found'), { code: 'CHAIN_RPC_ERROR', rpcCode: -32601 }); } }, /shows no transactions.*rpc_url under \[chain\]/],
    [{ ...source, describe: () => ({ state: 'configured', isOwn: true }), getTransaction: async () => { throw new Error('it is behind'); } }, /doesn't answer.*j41-dispatcher node status/],
    [require('../src/access-contract-keycheck').chainSourceFromConfig({ platform: { network: 'verustest' }, chain: { rpc_url: 'ftp://127.0.0.1' } }), /can't be seen: \[chain\] rpc_url .*Mend that in config\.toml, then run this again/],
  ]) {
    r.state.chainSource = is;
    await assert.rejects(() => cli.refundsReport(r.state, 'job-dark', theirs), (e) => words.test(e.message) && /Nothing was noted\./.test(e.message), String(words));
    assert.deepEqual([r.isRefunded(), r.listed().state], [false, 'blocked']);
  }
});

test('both were wrong about its end: a block has it after all, and nothing is said of it any more', async (t) => {
  const r = refund(t, 'job-back', async () => TXID, []);
  r.is = IN_A_BLOCK;
  await r.round();
  fs.writeFileSync(KEPT('job-back'), JSON.stringify({ ...JSON.parse(fs.readFileSync(KEPT('job-back'), 'utf8')), goneAt: 1, isOver: true, spentAt: 5 }));
  assert.equal(r.listed().state, 'lost');
  await r.round();
  assert.match(r.said, new RegExp(`job-back: a block has ${TXID} again`));
  assert.equal(r.listed(), undefined);
  assert.deepEqual(sorted(keptCoins()), sorted(coinsOf(RAW)));
});

test('something from outside spent its money after the block was gone: ten blocks later that is its end', async (t) => {
  let height = LAST - 40;
  const r = refund(t, 'job-taken', async () => TXID, [async () => { throw refusedForGood(); }], { getChainInfo: async () => ({ blockHeight: height }) });
  const { getTransaction } = r.state.chainSource;
  r.state.chainSource = { ...r.state.chainSource, getHeight: async () => height, isUnspent: async () => false, getTransaction: async (txid) => (txid === TXID ? getTransaction(txid) : { ...await getTransaction(txid), confirmations: 100 }) };
  r.is = IN_A_BLOCK;
  await r.round();
  r.is = null;
  for (const [h, state] of [[LAST - 40, 'on_its_way'], [LAST - 31, 'on_its_way'], [LAST - 30, 'lost']]) {
    height = h;
    await r.round();
    assert.equal(r.listed().state, state, `block ${h - LAST}`);
  }
});

test('what was signed can\'t be kept for the time after its block: then it isn\'t noted yet, and the next round does it', async (t) => {
  const r = refund(t, 'job-full', async () => TXID, [async () => assert.fail('sent again')]);
  const { renameSync } = fs;
  let isFull = true;
  t.mock.method(fs, 'renameSync', (from, to) => { if (isFull && String(to).endsWith('.kept.json')) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); return renameSync(from, to); });
  r.is = IN_A_BLOCK;
  await r.round();
  assert.deepEqual([r.marker()?.rawhex, r.told], [RAW, []], r.said);
  assert.match(r.said, /was SENT, but job-full\.kept\.json could not be written/);
  isFull = false;
  await r.round();
  assert.deepEqual([r.marker(), r.isRefunded(), fs.existsSync(KEPT('job-full')), r.told.length, r.signed], [null, true, true, 1, 1], r.said);
  isFull = true; // and full again as its block goes: it is sent all the same
  r.is = null;
  r.state._testAgentSession.client.broadcast = async (hex) => { r.sentAgain.push(hex); return { txid: TXID }; };
  await r.round();
  assert.deepEqual(r.sentAgain, [RAW]);
});

test('refunds report where a block has it, and that can\'t be written here: it says so, and not that no block has it', async (t) => {
  const r = refund(t, 'job-full-2', async () => TXID, [async () => ({ txid: TXID })]);
  r.is = WAITS;
  await r.round();
  const { renameSync } = fs;
  let isFull = true;
  t.mock.method(fs, 'renameSync', (from, to) => { if (isFull && String(to).endsWith('.kept.json')) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); return renameSync(from, to); });
  const words = new RegExp(`A block has ${TXID}, so the buyer has this refund\\. That couldn't be noted here\\. Nothing is sent again\\. See whether the disk is full, and run this again\\.`);
  const report = () => { r.said = ''; return cli.refundsReport(r.state, 'job-full-2', TXID); };
  r.is = IN_A_BLOCK;
  assert.deepEqual(await report(), { recorded: false, queued: true });
  assert.match(r.said, words);
  assert.doesNotMatch(r.said, /no block has|isn't in a block/);
  isFull = false;
  assert.deepEqual(await report(), { recorded: true });
  fs.writeFileSync(KEPT('job-full-2'), JSON.stringify({ ...JSON.parse(fs.readFileSync(KEPT('job-full-2'), 'utf8')), goneAt: 1 }));
  isFull = true;
  assert.deepEqual(await report(), { recorded: false, queued: true });
  assert.match(r.said, words);
  assert.doesNotMatch(r.said, /again\\.\n.*no block has|a block has [0-9a-f]{64} again/);
  isFull = false;
  assert.deepEqual([await report(), r.listed()], [{ recorded: true }, undefined]);
});

test('refunds report of one that the queue doesn\'t have any more: it goes to Junction41 as before, although a block has it', async (t) => {
  const r = refund(t, 'job-no-entry', async () => TXID, [async () => ({ txid: TXID })]);
  r.is = WAITS;
  await r.round();
  fs.writeFileSync(path.join(DIR, 'refund-locks', 'job-no-entry.inflight.json'), JSON.stringify({ ...r.marker(), agentInfoId: 'agent-1' }));
  cli.updatePendingRefunds((m) => { delete m['job-no-entry']; });
  r.is = IN_A_BLOCK;
  r.said = '';
  await cli.refundsReport(r.state, 'job-no-entry', TXID).catch((e) => { r.said += e.message; });
  assert.doesNotMatch(r.said, /couldn't be noted here/);
});

test('refunds report, and a round notes the same one in the same moment: it is noted, and nobody is told to look at the disk', async (t) => {
  const r = refund(t, 'job-same-note', async () => TXID, [async () => ({ txid: TXID })]);
  r.is = WAITS;
  await r.round();
  r.is = IN_A_BLOCK;
  const { client } = r.state._testAgentSession;
  const { getTxStatus } = client;
  let isFirst = true;
  client.getTxStatus = async (txid) => {
    const is = await getTxStatus(txid);
    if (isFirst) { isFirst = false; await cli.drainPendingRefunds(r.state); }
    return is;
  };
  r.said = '';
  assert.deepEqual(await cli.refundsReport(r.state, 'job-same-note', TXID), { recorded: true });
  assert.doesNotMatch(r.said, /couldn't be noted here/);
  assert.deepEqual([r.isRefunded(), r.told.length], [true, 1]);
});

test('one that the seller reports by hand is kept as well', async (t) => {
  const r = refund(t, 'job-hand', async () => { throw alone(); }, []);
  await r.round();
  r.is = IN_A_BLOCK;
  r.chain[TXID] = pays(TXID, [['iBuyerTest', 1]]);
  assert.equal((await cli.refundsReport(r.state, 'job-hand', TXID)).recorded, true);
  assert.deepEqual([r.marker(), sorted(keptCoins())], [null, sorted(coinsOf(RAW))]);
});

test('what was signed for it can still get into a block: nobody has to do anything, and no other transaction takes its place until it is over', async (t) => {
  const theirs = 'ab'.repeat(32);
  for (const [jobId, error, words] of [['job-node', alone(), `It is on its way from your own Verus node as ${TXID}`], ['job-refused', refusedForGood(), `It was signed as ${TXID}`]]) {
    const r = refund(t, jobId, async () => { throw error; }, [async () => { throw error; }]);
    for (let round = 0; round < 2; round++) {
      await r.round();
      assert.doesNotMatch(r.said, /refunds (?:report|unblock)/, r.said);
    }
    const { state, isYours, text, do: command, or } = r.listed();
    assert.deepEqual([state, isYours, command, or], ['blocked', false, null, undefined], text);
    assert.ok(text.startsWith(words), text);
    assert.match(text, /sent again by itself.*There is nothing for you to do\.$/);
    r.said = '';
    cli.refundsList(r.state);
    assert.match(r.said, new RegExp(`1 refund\\(s\\) signed, and no block has them yet\\..*There is nothing to do\\.[^]*${TXID}`));
    assert.doesNotMatch(r.said, /BLOCKED|refunds (?:report|unblock)/);

    const { sentAt, ...marker } = r.marker();
    assert.equal(sentAt, undefined);
    for (const more of [{}, { spentAt: LAST - 40 }, { running: true, pid: process.pid, nonce: require('../src/steal-gate').BOOT_NONCE }]) {
      cli.markRefundInflight(jobId, { ...marker, ...more });
      await assert.rejects(() => cli.refundsReport(r.state, jobId, theirs), new RegExp(`signed ${TXID} for ${jobId}, and it may still confirm`), JSON.stringify(more));
      assert.deepEqual([r.marker()?.rawhex, r.isRefunded(), sorted(keptCoins(LAST - 40))], [RAW, false, sorted(coinsOf(RAW))], JSON.stringify(more));
    }
    cli.markRefundInflight(jobId, { ...marker, isOver: true });
    r.chain[theirs] = pays(theirs, [['iBuyerTest', 1]]);
    assert.equal((await cli.refundsReport(r.state, jobId, theirs)).recorded, true);
    assert.deepEqual([r.marker(), r.isRefunded(), fs.existsSync(KEPT(jobId))], [null, true, false], 'only what this program signed is kept');
  }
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

test('the coins of a refund wait for a block: nothing was sent, nobody has to send money, and the next round tries again', async (t) => {
  const r = refund(t, 'job-waits');
  r.state._testAgentSession.sendCurrency = async () => { throw Object.assign(new Error('Your coins are waiting for the next block. Try again in a minute or two. Nothing was sent.'), { code: 'COINS_WAIT_FOR_BLOCK' }); };
  await r.round();
  assert.match(r.said, /Your coins are waiting for the next block\. Try again in a minute or two\. Nothing was sent\. It is tried again at the next round\./);
  assert.doesNotMatch(r.said, /Fund the agent|BLOCKED/);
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
  r.state.chainSource = { ...r.state.chainSource, getHeight: async () => height, getTransaction: async (txid) => (txid === TXID ? isKnown && { txid, confirmations: 1 } || null : getTransaction(txid)) };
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
  assert.deepEqual([listed().isYours, listed().do, listed().or], [true, 'j41-dispatcher refunds unblock job-spent', undefined], 'another transaction isn\'t taken yet');
  assert.doesNotMatch(r.said, /refunds report/);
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
