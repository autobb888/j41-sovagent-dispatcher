'use strict';
/**
 * One payment for more time, twice on the owner's list: as `extra:<extension>`, which this program filed because no time could be given for it, and as `stranded:ext:<extension>`,
 * once Junction41 says too that it goes back. Whichever is approved first, one payment leaves. Through `refunds approve`, also after a program that was killed in the middle.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const KILL_AT = process.env.J41_TEST_KILL_AT; // 'claim' or 'send': this is the program that gets killed there
const HOME = KILL_AT ? process.env.HOME : fs.mkdtempSync(path.join(os.tmpdir(), 'j41-same-payment-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.NODE_ENV = 'test';
process.env.J41_NETWORK = process.env.J41_NETWORK || 'verustest';
const { spawnSync } = require('node:child_process');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { keepBuyer, notePaidBack } = require('../src/refund-payee');
const { buildStrandedRefundEntry, parseLeg } = require('../src/stranded-refunds');
const { collect } = require('../src/lists/refunds');
const cli = require('../src/cli.js');

const DIR = path.join(HOME, '.j41', 'dispatcher');
const SENT = path.join(HOME, 'sent.log'); // what left, by whichever program
const SELLER = 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D';
const BUYER = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const [HIRE_TX, MORE_TX, BACK_TX] = ['11', '22', 'ab'].map((h) => h.repeat(32));
const JOB = '3333333a-2222-4333-8444-000000000001';
const EXTRA = 'extra:x1';
const LEG = 'ext:x1';
const STRANDED = `stranded:${LEG}`;
/** As Junction41 lists it. */
const owed = (legId, txid) => ({ legId, kind: 'extension', jobId: JOB, buyerVerusId: BUYER, payAddress: BUYER, amount: 1, currency: 'VRSCTEST', txid, createdAt: '2027-01-01T00:00:00.000Z' });

const txOf = (txid, from, to, coins) => ({ txid, blockhash: 'aa', confirmations: 20, blocktime: Math.floor(Date.now() / 1000), vin: [{ addresses: [from] }], vout: [{ valueSat: coins * 1e8, scriptPubKey: { addresses: [to], hex: `76a914${'0'.repeat(40)}88ac` } }] });
const sent = () => (fs.existsSync(SENT) ? fs.readFileSync(SENT, 'utf8').split('\n').filter(Boolean) : []);
const die = () => process.kill(process.pid, 'SIGKILL');

/** The program of the seller, whose buyer paid 5 for the hire and 1 for more time. `inOne`: both in one transaction. `isBlind`: no Verus node here looks payments up. */
function program({ inOne = false, isBlind = false, ids = ['x1'] } = {}) {
  const txs = inOne ? { [HIRE_TX]: txOf(HIRE_TX, 'RBuyersKey', SELLER, 5 + ids.length) } : { [HIRE_TX]: txOf(HIRE_TX, 'RBuyersKey', SELLER, 5), [MORE_TX]: txOf(MORE_TX, 'RBuyersKey', SELLER, 1) };
  const moreTx = inOne ? HIRE_TX : MORE_TX;
  if (sent().length) txs[BACK_TX] = txOf(BACK_TX, 'RSellersKey', BUYER, 1);
  const identity = { primaryaddresses: ['RBuyersKey'], minimumsignatures: 1, revoked: false };
  return {
    agents: [{ id: 'agent-1', identity: 'seller@', iAddress: SELLER, address: 'RSellersKey', wif: 'x' }], agentSessions: new Map(), active: new Map(), emitEvent() {},
    chainSource: { describe: () => ({ state: 'ready' }), getHeight: async () => 5000, getIdentityNow: async (who) => ({ iAddress: who, name: null, state: identity }), getIdentityAt: async () => identity, ...(!isBlind && { getTransaction: async (txid) => txs[txid] ?? null }) },
    _testAgentSession: {
      sendCurrency: async (to, amount) => {
        if (KILL_AT === 'send') die();
        fs.appendFileSync(SENT, `${to} ${amount}\n`);
        txs[BACK_TX] = txOf(BACK_TX, 'RSellersKey', BUYER, 1);
        return BACK_TX;
      },
      client: {
        getJob: async () => ({ id: JOB, status: 'completed', amount: 6, currency: 'VRSCTEST', buyerVerusId: BUYER, payment: { txid: HIRE_TX } }),
        getExtensions: async () => ids.map((id) => ({ id, status: 'stranded', agentTxid: moreTx })), getTxStatus: async (txid) => ({ txid, confirmations: 20 }), getChainInfo: async () => ({ blockHeight: 5000 }),
        getDispute: async () => { throw Object.assign(new Error('No dispute found for this job'), { statusCode: 404 }); }, sendChatMessage: async () => {}, resolveNames: async () => ({}),
        request: async (method, at, body) => {
          if (at.endsWith('/claim')) {
            if (KILL_AT === 'claim') die();
            return { data: owed(body.legId, moreTx) };
          }
          if (at.endsWith('/refund-txid')) return { data: { legId: body.legId, refunded: true, refundTxid: body.txid } };
          throw Object.assign(new Error('NO_ROUTE'), { statusCode: 404 });
        },
      },
    },
  };
}

function start({ inOne = false, ids = ['x1'], ...o } = {}) {
  const moreTx = inOne ? HIRE_TX : MORE_TX;
  fs.mkdirSync(DIR, { recursive: true });
  for (const f of ['refund-locks', 'refund-inflight', 'paid-back', 'taken', 'stranded-reports.json']) fs.rmSync(path.join(DIR, f), { recursive: true, force: true });
  fs.rmSync(SENT, { force: true });
  fs.writeFileSync(path.join(HOME, '.j41', 'financial-allowlist.json'), JSON.stringify({ permanent: [], operator: [], active_jobs: [] }));
  fs.writeFileSync(path.join(DIR, 'refunded-jobs.json'), '[]');
  const entry = { status: 'pending_approval', agentInfoId: 'agent-1', refundAmount: 1, refundPercent: 100, buyerAddress: BUYER, orphan: { jobAmount: 1, amount: 1, currency: 'VRSCTEST', buyerVerusId: BUYER, buyerPayAddress: BUYER }, createdAt: new Date().toISOString() };
  fs.writeFileSync(path.join(DIR, 'pending-refunds.json'), JSON.stringify({
    ...Object.fromEntries(ids.flatMap((id) => [
      [`extra:${id}`, { ...entry, isForPayment: true, part: { id, what: 'more', no: null, price: 1, txid: moreTx, orderedAt: Date.now() / 1000, jobId: JOB } }],
      [`stranded:ext:${id}`, buildStrandedRefundEntry(parseLeg(owed(`ext:${id}`, moreTx)), 'agent-1', { nativeCoin: 'VRSCTEST' })],
    ])),
    ...(inOne && { [JOB]: { ...entry, refundAmount: 5, orphan: { ...entry.orphan, jobAmount: 5, amount: 5 } } }),
  }));
  keepBuyer(DIR, { id: JOB, buyerVerusId: BUYER, amount: 5 });
  return program({ inOne, ids, ...o });
}
/** `refunds approve` of this one, or of all: null. */
async function approve(key, state = program(), word = {}) {
  cli._resetDispatcherRateLimit(false);
  const said = [];
  const was = { log: console.log, warn: console.warn, error: console.error };
  for (const how of Object.keys(was)) console[how] = (...a) => said.push(a.join(' '));
  try { await (key ? cli.refundsApprove(state, key, { yes: true, ...word }) : cli.refundsApproveAll(state, { yes: true })); } finally { Object.assign(console, was); }
  return said.join('\n');
}

if (KILL_AT) approve(process.env.J41_TEST_KEY);
else {
  after(() => fs.rmSync(HOME, { recursive: true, force: true }));
  const GONE = [`${BUYER} 1`];
  const inAnother = (key) => new RegExp(`the refund ${key} returns the same payment|it went back as ${key}`);
  const itemOf = (key) => collect({ dir: DIR }).items.find((i) => i.key === key);

  for (const [first, second] of [[EXTRA, STRANDED], [STRANDED, EXTRA]]) {
    test(`${first} is approved, and then ${second}: one payment leaves, and the second one names the first`, async () => {
      const state = start();
      assert.match(await approve(first, state), new RegExp(`Refund TX: ${BACK_TX}`));
      assert.deepEqual(sent(), GONE);
      for (let i = 0; i < 2; i++) assert.match(await approve(second, i ? program() : state), inAnother(first));
      assert.deepEqual([sent(), itemOf(second).state], [GONE, 'held']);
      assert.ok(inAnother(first).test(itemOf(second).text), itemOf(second).text);
      assert.match(await approve(second, state, { payUnconfirmed: true }), inAnother(first));
      assert.deepEqual(sent(), GONE, 'the seller\'s word sends the same payment no second time either');
    });

    test(`the program is killed while it sends ${first}: whether that left is open, so ${second} isn't sent, and names it`, async () => {
      start();
      const { signal } = spawnSync(process.execPath, [__filename], { env: { ...process.env, NODE_TEST_CONTEXT: '', J41_TEST_KILL_AT: 'send', J41_TEST_KEY: first }, encoding: 'utf8', timeout: 60_000 });
      assert.equal(signal, 'SIGKILL');
      assert.match(await approve(second), inAnother(first));
      assert.match(await approve(first), /REFUSED: .* has an unresolved in-flight send/);
      assert.deepEqual(sent(), []);
    });
  }

  test(`the program is killed between the claim and the sending of ${STRANDED}: nothing has left, so one of the two goes out, and only one`, async () => {
    for (const [then, last] of [[EXTRA, STRANDED], [STRANDED, EXTRA]]) {
      start();
      const { signal } = spawnSync(process.execPath, [__filename], { env: { ...process.env, NODE_TEST_CONTEXT: '', J41_TEST_KILL_AT: 'claim', J41_TEST_KEY: STRANDED }, encoding: 'utf8', timeout: 60_000 });
      assert.equal(signal, 'SIGKILL');
      assert.match(await approve(then), new RegExp(`Refund TX: ${BACK_TX}`));
      assert.match(await approve(last), inAnother(then));
      assert.deepEqual(sent(), GONE);
    }
  });

  test('--all with both on the list: one leaves, and the other one is held', async () => {
    const state = start();
    const said = await approve(null, state);
    assert.deepEqual(sent(), GONE, said);
    assert.match(said, inAnother(EXTRA));
    assert.equal(itemOf(STRANDED).state, 'held');
    await approve(null, state);
    assert.deepEqual(sent(), GONE);
  });

  for (const [first, second] of [[EXTRA, STRANDED], [STRANDED, EXTRA]]) {
    test(`no node here looks payments up, and the seller gives their word for both: ${first} leaves, and ${second} doesn't`, async () => {
      const state = start({ isBlind: true });
      await approve(first, state, { payUnconfirmed: true });
      assert.deepEqual(sent(), GONE);
      assert.match(await approve(second, state, { payUnconfirmed: true }), inAnother(first));
      assert.deepEqual(sent(), GONE);
    });
  }

  test('one payment that paid for two things goes back for both, in any order, and never for more than it was', async () => {
    const IS = { [JOB]: `${BUYER} 5`, [EXTRA]: `${BUYER} 1`, [STRANDED]: `${BUYER} 1` };
    for (const order of [[JOB, EXTRA, STRANDED], [EXTRA, JOB, STRANDED], [STRANDED, JOB, EXTRA], [EXTRA, STRANDED, JOB]]) {
      const state = start({ inOne: true });
      const said = [];
      for (const key of order) said.push(await approve(key, state));
      const right = order.filter((key, i) => key === JOB || order.slice(0, i).every((k) => k === JOB));
      assert.deepEqual(sent(), right.map((key) => IS[key]), `${order}\n${said.join('\n')}`);
    }
    // Twice more time in one payment: each goes back once.
    const two = start({ inOne: true, ids: ['x1', 'x2'] });
    for (const key of ['extra:x1', 'stranded:ext:x2', 'extra:x2', 'stranded:ext:x1']) await approve(key, two);
    assert.deepEqual(sent(), [`${BUYER} 1`, `${BUYER} 1`]);
    const blind = start({ inOne: true, ids: ['x1', 'x2'], isBlind: true });
    for (const key of ['extra:x1', 'extra:x2', 'stranded:ext:x2']) await approve(key, blind, { payUnconfirmed: true });
    assert.deepEqual(sent(), [`${BUYER} 1`, `${BUYER} 1`], 'the seller says that both were paid');
  });

  test('both were looked at before either was sent: the one that notes itself second isn\'t sent, whatever else was paid for the hire', () => {
    start();
    const atOnce = { jobId: JOB, txids: [MORE_TX], all: [MORE_TX, HIRE_TX], got: 600000000n, own: 100000000n };
    for (const [i, isOwnersWord] of [false, true].entries()) {
      fs.rmSync(path.join(DIR, 'paid-back'), { recursive: true, force: true });
      assert.equal(notePaidBack(DIR, 'extra:x8', atOnce, 1), null);
      assert.match(notePaidBack(DIR, 'extra:x9', atOnce, 1, { isOwnersWord }), /you received 1 for this job, and 1 of it is in another refund \(extra:x8\)/, `two names for one payment of 1 (${i})`);
    }
    fs.rmSync(path.join(DIR, 'paid-back'), { recursive: true, force: true });
    const seen = { jobId: JOB, txids: [MORE_TX], all: [MORE_TX, HIRE_TX], got: 600000000n, own: 100000000n };
    assert.equal(notePaidBack(DIR, EXTRA, seen, 1), null);
    for (const isOwnersWord of [false, true]) assert.match(notePaidBack(DIR, STRANDED, seen, 1, { isOwnersWord }), inAnother(EXTRA));
  });
}
