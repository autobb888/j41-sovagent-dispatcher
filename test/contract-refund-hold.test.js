'use strict';
// Fix batch W3 (I1 d): a refund for an access contract is Junction41's word that a buyer paid this seller. Before money
// leaves, the Verus node that the seller's computer asks must show that the contract received it. Every way the report can be false or
// mistaken is tried here on every path that sends (approve, approve --all --yes, the drain of an approved entry), through
// the real cli.js functions: nothing is sent unless the node shows the money, or the owner says so for that one refund.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('node:module');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-refund-hold-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';
const dispDir = path.join(TEST_HOME, '.j41', 'dispatcher');
fs.mkdirSync(dispDir, { recursive: true });

const {
  handleWebhookEvent, loadAgentCapabilities, sweepStrandedRefunds, refundsList, refundsApprove, refundsApproveAll, drainPendingRefunds,
  _resetDispatcherRateLimit, STRANDED_REPORTS_PATH, DISPATCHER_INSTANCE_PATH, NATIVE_COIN,
} = require('../src/cli.js');

const BUYER = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const OTHER = 'iG711VyeYrRLBWoH88yMQuB6XFrB6TY2Km';
const SELLER = 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D';
const PAY = 'RSELFAGENTADDRESSXXXXXXXXXXXXXXXXXX';
const BUYER_R = 'RBUYERPRIMARYADDRESSXXXXXXXXXXXXXXX';
const OTHER_R = 'ROTHERPRIMARYADDRESSXXXXXXXXXXXXXXX';
const CID = '0b9d3c1e-1111-4222-8333-444455556666';
const CID2 = '0b9d3c1e-2222-4222-8333-444455556666';
const NONCE = 'a1'.repeat(32);
const NONCE2 = 'a2'.repeat(32);
const T = (c) => c.repeat(64).slice(0, 64);
const PAID = T('1'); const TOPUP = T('2'); const LATE = T('3');
const SATS = (v) => Math.round(v * 1e8);
const AT = 1_790_000_000; // the accept's Ts
const LEDGER = path.join(dispDir, 'pending-refunds.json');
const CONTRACTS = path.join(dispDir, 'agents', 'agent-1', 'contracts');

/** A transaction as the seller's node holds it. */
const tx = (txid, amount, { to = PAY, confirmations = 20, from = [BUYER_R], blocktime = AT + 300, ...over } = {}) => ({
  txid, confirmations, ...(confirmations > 0 ? { blockhash: T('b'), blocktime } : {}), vin: from.map((a) => ({ txid: T('e'), vout: 0, address: a })),
  vout: [{ n: 0, value: amount, valueSat: SATS(amount), scriptPubKey: { hex: `76a914${'1'.repeat(40)}88ac`, addresses: [to] } }], ...over,
});
/** The seller's own node. */
function fakeNode(txs = []) {
  const n = {
    txs: new Map(txs.map((x) => [x.txid, x])), asked: [], error: null,
    getTransaction: async (id) => { n.asked.push(id); if (n.error) throw n.error; return n.txs.get(id) || null; },
    getHeight: async () => 5000,
    getIdentityAt: async (i) => ({ [BUYER]: { primaryaddresses: [BUYER_R] }, [OTHER]: { primaryaddresses: [OTHER_R] } })[i] || null,
  };
  return n;
}
const leg = (over = {}) => ({ legId: `contract:${CID}`, kind: 'contract', jobId: null, contractId: CID, buyerVerusId: BUYER, payAddress: BUYER, amount: 1, currency: NATIVE_COIN,
  txid: PAID, createdAt: '2026-12-15T00:00:00.000Z', claimId: null, status: 'owed', ...over });
const lateLeg = (txid = LATE, over = {}) => leg({ legId: `contract:${CID}:late:${txid}`, txid, ...over });
/** A seller's contract record as the dispatcher keeps it. */
const sold = (over = {}) => ({
  role: 'seller', id: CID, nonce: NONCE, buyer: BUYER, listing: 'svc', kind: 'model', mode: 'metered_term', price: '1', currency: NATIVE_COIN, pay: PAY, pred: null, carry: '0',
  state: 'ended', settled: true, answer: { text: `J41-CONTRACT-ACCEPT|x|Ts:${AT}` }, keys: {}, windows: {}, ceilings: {}, counters: {},
  ...over, ledger: { creditedSats: '100000000', creditedTxids: [PAID], ...(over.ledger || {}) },
});
/** The seller ended it: the only end Junction41 owes a pass refund for. */
const ENDED = { why: 'owner', at: AT + 900, tries: 1, done: true, state: 'ended' };
const used = (price) => ({ checkpoint: { seq: 1, units: 1, price, final: true } });

/** The jobs that this dispatcher has read, and that Junction41 is asked for again before a contract's money goes back: by id, and their extensions. */
const jobsThere = new Map();
const extensionsThere = [];

function world({ legs = [leg()], records = [sold()], txs = [tx(PAID, 1)], node = null } = {}) {
  for (const f of [LEDGER, path.join(dispDir, 'refunded-jobs.json'), STRANDED_REPORTS_PATH, DISPATCHER_INSTANCE_PATH]) fs.rmSync(f, { force: true });
  fs.rmSync(path.join(dispDir, 'refund-locks'), { recursive: true, force: true });
  fs.rmSync(CONTRACTS, { recursive: true, force: true });
  fs.mkdirSync(CONTRACTS, { recursive: true });
  _resetDispatcherRateLimit(false);
  for (const r of records) fs.writeFileSync(path.join(CONTRACTS, `${r.nonce}.json`), JSON.stringify(r));
  const j = new Map(legs.map((l) => [l.legId, { ...l }]));
  const w = { node: node || fakeNode(txs), sends: [], events: [], said: '', reported: [] };
  const err = (statusCode, code) => Object.assign(new Error(code), { statusCode, code });
  const client = { getJob: async (id) => jobsThere.get(id) ?? { id }, getExtensions: async (id) => extensionsThere.filter((e) => e.jobId === id), getChainInfo: async () => ({ blockHeight: 5000 }), getTxStatus: async (txid) => ({ txid, confirmations: 1 }), request: async (method, p, body) => {
    if (method === 'GET') return { data: [...j.values()].filter((l) => l.status === 'owed'), meta: { nextCursor: null } };
    const l = j.get(body.legId);
    if (!l) throw err(404, 'NOT_FOUND');
    if (p.endsWith('/claim')) { if (l.status === 'refunded') throw err(409, 'ALREADY_REFUNDED'); l.claimId = body.claimId; return { data: l }; }
    l.status = 'refunded'; w.reported.push(body.txid);
    return { data: {} };
  } };
  w.state = () => ({
    agents: [{ id: 'agent-1', identity: 's@', iAddress: SELLER, address: PAY, wif: 'x' }], agentSessions: new Map(), chainSource: w.node,
    emitEvent: (t, d) => w.events.push({ t, d }),
    _testAgentSession: { client, sendCurrency: async (to, amount) => { w.sends.push([to, amount]); const txid = T(String.fromCharCode(96 + w.sends.length)); w.node.txs?.set(txid, tx(txid, amount, { to })); return txid; } },
  });
  const saying = async (fn) => {
    const { log, error } = console;
    console.log = console.error = (...a) => { w.said += `${a.join(' ')}\n`; };
    try { return await fn(); } finally { Object.assign(console, { log, error }); }
  };
  w.sweep = () => saying(() => sweepStrandedRefunds(w.state()));
  w.approve = (key, o = {}) => saying(() => refundsApprove(w.state(), key, { yes: true, ...o }));
  w.approveAll = (o = {}) => saying(() => refundsApproveAll(w.state(), { yes: true, ...o }));
  w.drain = () => saying(() => drainPendingRefunds(w.state()));
  w.list = async () => { w.said = ''; await saying(() => refundsList(w.state())); return w.said; };
  w.ledger = () => (fs.existsSync(LEDGER) ? JSON.parse(fs.readFileSync(LEDGER, 'utf8')) : {});
  w.edit = (fn) => { const l = w.ledger(); fn(l); fs.writeFileSync(LEDGER, JSON.stringify(l)); };
  return w;
}
const key = (l) => `stranded:${l.legId}`;

/** On every path that sends: nothing leaves, `refunds list` says why, and only the owner's word for this refund sends it. */
async function neverSent(setup, why) {
  const w = world(setup);
  const k = key((setup.legs || [leg()])[0]);
  await w.sweep();
  assert.match(await w.list(), why, 'the list gives the reason');
  assert.match(w.said, /HELD/);
  w.said = '';
  await w.approve(k);
  assert.match(w.said, /is held\. No funds sent[^]*refunds approve \S+ --pay-unconfirmed/, 'and how to send it anyway');
  await w.approveAll();
  assert.deepEqual(w.sends, [], 'approve and approve --all --yes');
  // Approved earlier (by an older version, or before the report turned out false): the drain is the last door.
  w.edit((l) => { l[k].status = 'approved'; delete l[k].held; });
  await w.drain(); await w.drain();
  assert.deepEqual(w.sends, [], 'the drain');
  assert.equal(w.ledger()[k].status, 'approved', 'it stays, and flows once the node shows the payment');
  const e = w.ledger()[k];
  await w.approveAll({ payUnconfirmed: true });
  assert.deepEqual(w.sends, [], 'the owner\'s word is for one refund, never for all');
  await w.approve(k, { payUnconfirmed: true });
  assert.deepEqual(w.sends, [[e.buyerAddress, e.refundAmount]], 'the owner\'s explicit word sends it, once');
  assert.ok(w.ledger()[k].payUnconfirmed.at, 'and it is kept with the refund');
  return w;
}

test('honest refunds are not held: metered with a checkpoint, a pass\'s unused part, top-ups, late money, a renewal that carried', async () => {
  const cases = [
    [{ legs: [leg({ amount: 0.75 })], records: [sold({ ledger: used('0.25') })] }, 0.75],
    [{ legs: [leg({ amount: 0.6 })], records: [sold({ mode: 'pass', sellerEnd: ENDED })] }, 0.6],
    // Its answer was lost, and Junction41 settled before it was asked again.
    [{ legs: [leg({ amount: 0.6 })], records: [sold({ mode: 'pass', sellerEnd: { why: 'owner', at: AT + 900, tries: 1, done: false } })] }, 0.6],
    [{ legs: [leg({ amount: 2.5 })], records: [sold({ ledger: { ...used('0.5'), creditedTxids: [PAID, TOPUP] } })], txs: [tx(PAID, 1), tx(TOPUP, 2)] }, 2.5],
    [{ legs: [lateLeg(LATE, { amount: 2 })], txs: [tx(PAID, 1), tx(LATE, 2)] }, 2],
    [{ legs: [lateLeg(LATE, { amount: 2 })], records: [{ role: 'seller', id: CID, nonce: NONCE, buyer: BUYER, state: 'refused', ledger: {} }], txs: [tx(LATE, 2, { to: SELLER })] }, 2],
    [{ legs: [leg({ amount: 1.6, txid: TOPUP })], records: [
      sold({ pred: NONCE2, carry: 'all', ledger: { creditedTxids: [TOPUP], carriedSats: '70000000', ...used('0.1') } }),
      sold({ id: CID2, nonce: NONCE2, ledger: used('0.3') })], txs: [tx(PAID, 1), tx(TOPUP, 1)] }, 1.6],
    // A payment seen before it was mined, dropped by Junction41, and mined after the contract was over.
    [{ legs: [lateLeg(PAID)] }, 1],
    [{ txs: [tx(PAID, 1, { from: [] })] }, 1], // a node that does not say who paid
  ];
  for (const [setup, amount] of cases) {
    const w = world(setup);
    const k = key(setup.legs ? setup.legs[0] : leg());
    await w.sweep();
    assert.equal(w.ledger()[k].held, undefined, w.said);
    assert.deepEqual(w.events.map((e) => e.t), ['refund.pending_approval']);
    assert.deepEqual(w.sends, []);
    await w.approve(k);
    assert.deepEqual(w.sends, [[BUYER, amount]], w.said);
    assert.equal(w.ledger()[k].status, 'refunded');
  }
});

test('a first payment the seller\'s node never shows', () => neverSent({ txs: [] }, /the Verus node that this computer asks does not show the payment 1{64}/));

test('a payment only in the node\'s mempool, or not yet as deep as a refund needs', async () => {
  await neverSent({ txs: [tx(PAID, 1, { confirmations: 0 })] }, /1{64}.* 0 confirmations/);
  await neverSent({ txs: [tx(PAID, 1, { confirmations: 2 })] }, /2 confirmations/);
  await neverSent({ txs: [tx(PAID, 1, { confirmations: -1 })] }, /not on the chain|confirmations/);
});

test('a top-up that was never paid, on a contract whose first payment is real: listed by Junction41, or left out of what it lists', async () => {
  await neverSent({ legs: [leg({ amount: 3 })], records: [sold({ unconfirmed: [TOPUP] })] }, /does not show the payment 2{64}/);
  await neverSent({ legs: [leg({ amount: 3 })] }, /received 1 .*asks for 3/i);
});

test('a false top-up on a contract whose real money is used up: no more than what is left, though the amount was once received', () =>
  neverSent({ legs: [leg({ amount: 0.95 })], records: [sold({ ledger: used('0.9') })] }, /at most 0\.1/));

test('an amount carried in that the earlier contract never received, or had used, or was refunded for', async () => {
  const renewal = (ledger = {}) => sold({ pred: NONCE2, carry: 'all', ledger: { creditedTxids: [TOPUP], carriedSats: '500000000', ...ledger } });
  const two = [tx(PAID, 1), tx(TOPUP, 1)];
  await neverSent({ legs: [leg({ amount: 6, txid: TOPUP })], records: [renewal(), sold({ id: CID2, nonce: NONCE2, ledger: { creditedTxids: [LATE] } })], txs: two }, /does not show the payment 3{64}/);
  await neverSent({ legs: [leg({ amount: 6, txid: TOPUP })], records: [renewal(), sold({ id: CID2, nonce: NONCE2, ledger: used('0.4') })], txs: two }, /at most 1\.6/);
  await neverSent({ legs: [leg({ amount: 6, txid: TOPUP })], records: [renewal()], txs: two }, /no record of the contract it carried/);
  // The earlier contract's balance went back on its own refund: it is not carried as well.
  const w = world({ legs: [leg({ amount: 2, txid: TOPUP }), leg({ legId: `contract:${CID2}`, contractId: CID2, amount: 1 })],
    records: [renewal({ carriedSats: '100000000' }), sold({ id: CID2, nonce: NONCE2 })], txs: two });
  await w.sweep();
  await w.approveAll();
  assert.deepEqual(w.sends, [], 'neither: Junction41 says the one balance is both carried and owed');
});

test('late money that never arrived, or arrived smaller, or was credited as well', async () => {
  await neverSent({ legs: [lateLeg()] }, /does not show the payment 3{64}/);
  await neverSent({ legs: [lateLeg(LATE, { amount: 5 })], txs: [tx(PAID, 1), tx(LATE, 0.5)] }, /pays 0\.5 .*asks for 5/i);
  const w = world({ legs: [lateLeg(PAID), leg()] });
  await w.sweep(); await w.approveAll(); await w.approve(key(leg())); await w.approve(key(lateLeg(PAID)));
  assert.deepEqual(w.sends, [], 'one payment is not returned twice: as the balance and as late money');
});

test('the payment is another contract\'s, or another refund names it', async () => {
  await neverSent({ records: [sold(), sold({ id: CID2, nonce: NONCE2 })] }, new RegExp(`the payment 1{64} .*${CID2}`));
  await neverSent({ legs: [lateLeg()], records: [sold(), sold({ id: CID2, nonce: NONCE2, ledger: { creditedTxids: [LATE] } })], txs: [tx(PAID, 1), tx(LATE, 1)] }, new RegExp(CID2));
  const hire = { legId: 'hire:job-9', kind: 'hire', jobId: 'job-9', contractId: null, buyerVerusId: OTHER, payAddress: OTHER_R, amount: 1, currency: NATIVE_COIN, txid: LATE, createdAt: null, claimId: null, status: 'owed' };
  const w = world({ legs: [lateLeg(), hire], txs: [tx(PAID, 1), tx(LATE, 1)] });
  await w.sweep(); await w.approve(key(lateLeg()));
  assert.deepEqual(w.sends, []);
  assert.match(w.said, /hire:job-9/);
});

test('a payment somebody else made, one made before the contract, and one to another address', async () => {
  await neverSent({ txs: [tx(PAID, 1, { from: [OTHER_R] })] }, /not sent by the contract's buyer/);
  await neverSent({ txs: [tx(PAID, 1, { blocktime: AT - 3600 })] }, /made before the contract/);
  await neverSent({ txs: [tx(PAID, 1, { to: OTHER_R })] }, /pays nothing to/);
});

test('a pass this seller never ended: Junction41 owes its buyer nothing back; late money it does', async () => {
  for (const sellerEnd of [undefined, { why: 'owner', at: AT + 900, tries: 0, done: false }]) {
    await neverSent({ legs: [leg({ amount: 0.6 })], records: [sold({ mode: 'pass', sellerEnd })] }, /no end of this pass by you/);
  }
  // LATE: never credited. PAID: credited, dropped by Junction41, and mined when the contract was over.
  for (const [txid, amount] of [[LATE, 2], [PAID, 1]]) {
    const w = world({ legs: [lateLeg(txid, { amount })], records: [sold({ mode: 'pass' })], txs: [tx(PAID, 1), tx(LATE, 2)] });
    await w.sweep(); await w.approve(key(lateLeg(txid)));
    assert.deepEqual(w.sends, [[BUYER, amount]], w.said);
  }
});

/** The notes as a process that has just started has them. */
function freshNotes() {
  const p = require.resolve('../src/job-payment-notes.js');
  const was = require.cache[p];
  delete require.cache[p];
  try { return require(p); } finally { require.cache[p] = was; }
}

/** What the dispatcher reads of its jobs, through the session it really opens (getAgentSession), with Junction41 faked. */
async function readsOf(jobs, extensions = []) {
  for (const job of jobs) jobsThere.set(job.id, job);
  extensionsThere.push(...extensions);
  const load = Module._load;
  const client = {
    getIdentityRaw: async () => ({ data: { identity: {} } }),
    getJob: async (id) => jobs.find((j) => j.id === id), getMyJobs: async () => ({ data: jobs }), getExtensions: async () => extensions,
  };
  Module._load = function (name, ...rest) {
    const real = load.call(this, name, ...rest);
    return name === '@junction41/sovagent-sdk/dist/index.js' ? { ...real, J41Agent: class { async authenticate() {} stop() {} get client() { return client; } } } : real;
  };
  const state = { agents: [], agentSessions: new Map(), capabilities: new Map() };
  const { log, warn, error } = console;
  console.log = console.warn = console.error = () => {};
  try { await loadAgentCapabilities(state, { id: 'agent-1', identity: 's@', iAddress: SELLER, wif: 'x' }); } finally { Module._load = load; Object.assign(console, { log, warn, error }); }
  return state.agentSessions.get('agent-1').agent.client;
}

test('Junction41 writes a job in capital letters: the seller\'s side knows it as the one that it has, in answers and in events', async () => {
  const id = '3f2a9c1e-aaaa-4bbb-8ccc-0123456789ab';
  const client = await readsOf([{ id: id.toUpperCase(), payment: { txid: T('a').toUpperCase() } }]);
  assert.deepEqual((await client.getMyJobs({ role: 'seller' })).data, [{ id, payment: { txid: T('a') } }]);
  const heard = [];
  const state = { agents: [{ id: 'agent-1' }], active: new Map(), seen: new Map([[id, {}]]), emitEvent: (type, data) => heard.push(data.jobId),
    agentSessions: { get() { throw new Error('it was taken for a new order'); } } };
  await handleWebhookEvent(state, 'agent-1', { event: 'job.requested', data: { jobId: id.toUpperCase() } });
  assert.deepEqual(heard, [id]);
});

test('a payment that the same buyer made for a job: never returned as late money, nor as a contract\'s balance', async () => {
  const notes = path.join(dispDir, 'job-payments');
  const late = (txid) => ({ legs: [lateLeg(txid)], txs: [tx(PAID, 1), tx(txid, 1)] });
  const real = world(late(LATE));
  await real.sweep(); await real.approve(key(lateLeg()));
  assert.deepEqual(real.sends, [[BUYER, 1]], 'the same money, not known from any job');
  const JOB = 'job-77';
  const reads = [
    async (t) => (await readsOf([{ id: JOB, payment: { txid: t.toUpperCase(), verified: true } }])).getJob(JOB),
    async (t) => (await readsOf([{ id: 'job-1', payment: null }, { id: JOB, payment: { txid: T('9'), platformFeeTxid: t } }])).getMyJobs({ role: 'seller' }),
    async (t) => (await readsOf([{ id: JOB, strandedReactivationPayments: [{ agentTxid: t, feeTxid: null }] }])).getJob(JOB),
    async (t) => (await readsOf([{ id: JOB, strandedExtensionPayments: [{ agentTxid: null, feeTxid: t }] }])).getJob(JOB),
    async (t) => (await readsOf([], [{ id: 'ext-1', jobId: JOB, agentTxid: t, feeTxid: T('8') }])).getExtensions(JOB),
  ];
  for (const [i, read] of reads.entries()) {
    const txid = T(`c${i}`);
    await read(txid);
    await neverSent(late(txid), new RegExp(`the payment ${txid} was made for job job-77`));
  }
  const first = T('c0');
  await reads[0](first);
  await neverSent({ records: [sold({ ledger: { creditedTxids: [first] } })], legs: [leg({ txid: first })], txs: [tx(first, 1)] }, /was made for job job-77/);
  const [file] = fs.readdirSync(notes);
  const lines = () => fs.readFileSync(path.join(notes, file), 'utf8').split('\n').filter(Boolean);
  const before = lines().length;
  await reads[0](first);
  await reads[0](first);
  assert.equal(lines().length, before, 'noted once, however often the job is read');
  // A torn line (a crash while it was written) spoils nothing after it.
  fs.appendFileSync(path.join(notes, file), `\n${T('d').slice(0, 40)}`);
  await reads[0](T('d1'));
  await neverSent(late(T('d1')), /was made for job job-77/);
  await reads[0](first);
  // Noted from the month before the contract on: read (the request, and a clock that is off, can be in the month before).
  // Earlier, it cannot be a payment of this contract.
  const month = (s) => `${new Date(s * 1000).toISOString().slice(0, 7)}.txt`;
  fs.renameSync(path.join(notes, file), path.join(notes, month(AT)));
  await neverSent(late(first), /was made for job job-77/);
  fs.renameSync(path.join(notes, month(AT)), path.join(notes, month(AT - 40 * 86400)));
  await neverSent(late(first), /was made for job job-77/);
  fs.renameSync(path.join(notes, month(AT - 40 * 86400)), path.join(notes, month(AT - 70 * 86400)));
  const w = world(late(first));
  await w.sweep(); await w.approve(key(lateLeg(first)));
  assert.deepEqual(w.sends, [[BUYER, 1]]);
  // It cannot be read: held.
  fs.rmSync(notes, { recursive: true });
  fs.mkdirSync(path.join(notes, month(AT)), { recursive: true });
  await neverSent(late(LATE), /job payments could not be read/);
  fs.rmSync(notes, { recursive: true });
});

test('a restart does not note the payments of this month again', async () => {
  const notes = path.join(dispDir, 'job-payments');
  fs.rmSync(notes, { recursive: true, force: true });
  const jobs = ['1', '2', '3'].map((c) => ({ id: `job-${c}`, payment: { txid: T(`e${c}`) } }));
  let at = Date.UTC(2026, 11, 15);
  const run = async (list) => {
    const client = { getMyJobs: async () => ({ data: list }) };
    freshNotes().noteJobPaymentsOf(client, { now: () => at });
    await client.getMyJobs(); await client.getMyJobs();
  };
  const lines = (file) => fs.readFileSync(path.join(notes, file), 'utf8').split('\n').filter(Boolean);
  await run(jobs.slice(0, 2));
  await run(jobs);
  await run([{ ...jobs[0], payment: { txid: jobs[0].payment.txid.toUpperCase() } }]);
  assert.deepEqual(lines('2026-12.txt'), jobs.map((j) => `${j.payment.txid} ${j.id}`));
  // In a new month each known payment is written once more: the refund check may read only that file.
  at = Date.UTC(2027, 0, 2);
  await run(jobs); await run(jobs);
  assert.equal(lines('2027-01.txt').length, 3);
  fs.rmSync(notes, { recursive: true });
});

/** Nodes that show no payment: none configured, and one without getrawtransaction. */
const NO_LOOKUP = [{ describe: () => ({}) }, { getTransaction: async () => { throw Object.assign(new Error('x'), { code: 'CHAIN_RPC_ERROR', rpcCode: -32601 }); } }];

test('what this dispatcher\'s own records show to be wrong needs no node: held with no chain source, one that looks up nothing, and before a node is asked', async () => {
  const noted = T('f1');
  await (await readsOf([{ id: 'job-79', payment: { txid: noted } }])).getJob('job-79');
  const cases = [
    [{ legs: [leg({ amount: 0.6 })], records: [sold({ mode: 'pass' })] }, /no end of this pass by you/],
    [{ legs: [leg({ txid: noted })], records: [sold({ ledger: { creditedTxids: [noted] } })] }, /f1.* was made for job job-79/],
    [{ legs: [leg({ amount: 2 })], records: [sold({ unconfirmed: [noted] })] }, /f1.* was made for job job-79/],
    [{ legs: [lateLeg(noted)] }, /f1.* was made for job job-79/],
    [{ legs: [lateLeg(noted)], records: [] }, /f1.* was made for job job-79/],
    // What the renewal carried in was never paid for the earlier contract.
    [{ legs: [leg({ amount: 2, txid: TOPUP })], records: [sold({ pred: NONCE2, carry: 'all', ledger: { creditedTxids: [TOPUP], carriedSats: '100000000' } }),
      sold({ id: CID2, nonce: NONCE2, ledger: { creditedTxids: [noted] } })] }, /f1.* was made for job job-79/],
    [{ legs: [leg({ payAddress: OTHER, buyerVerusId: OTHER })] }, /the contract's buyer is/],
    [{ records: [sold(), sold({ id: CID2, nonce: NONCE2 })] }, new RegExp(`the payment 1{64} .*${CID2}`)],
  ];
  for (const [setup, why] of cases) {
    for (const node of NO_LOOKUP) await neverSent({ ...setup, node }, why);
    const w = world(setup);
    w.node.error = Object.assign(new Error('refused'), { code: 'CHAIN_RPC_UNREACHABLE' });
    await w.sweep();
    assert.match(w.ledger()[key(setup.legs ? setup.legs[0] : leg())].held.reason, why);
    assert.deepEqual(w.node.asked, []);
  }
  // What the records do not contradict is Junction41's word, as before.
  const honest = [
    { legs: [leg({ amount: 0.6 })], records: [sold({ mode: 'pass', sellerEnd: ENDED })] },
    { legs: [leg({ amount: 5 })] },
    { legs: [lateLeg()] },
    { legs: [lateLeg()], records: [sold({ mode: 'pass' })] },
  ];
  for (const setup of honest) {
    for (const node of NO_LOOKUP) {
      const w = world({ ...setup, node });
      await w.sweep(); await w.approve(key(setup.legs[0]));
      assert.deepEqual(w.sends, [[BUYER, setup.legs[0].amount]], w.said);
    }
  }
});

test('fix 3: with no node to say when a payment was made, one made for a job is found however long before the contract it was', async () => {
  const notes = path.join(dispDir, 'job-payments');
  fs.rmSync(notes, { recursive: true, force: true });
  fs.mkdirSync(notes, { recursive: true });
  const old = T('f7');
  for (const month of ['2024-02', '2026-05']) {
    fs.writeFileSync(path.join(notes, `${month}.txt`), `\n${old} job-80`);
    jobsThere.set('job-80', { id: 'job-80', payment: { txid: old } });
    for (const node of NO_LOOKUP) {
      await neverSent({ legs: [lateLeg(old)], node }, /f7.* was made for job job-80/);
      await neverSent({ legs: [leg({ txid: old })], records: [sold({ ledger: { creditedTxids: [old] } })], node }, /f7.* was made for job job-80/);
      await neverSent({ legs: [leg({ amount: 2, txid: TOPUP })], records: [sold({ pred: NONCE2, carry: 'all', ledger: { creditedTxids: [TOPUP], carriedSats: '100000000' } }),
        sold({ id: CID2, nonce: NONCE2, ledger: { creditedTxids: [old] } })], node }, /f7.* was made for job job-80/);
    }
    // A node that says when it was made needs no more than the months that can hold a payment of the contract.
    await neverSent({ legs: [lateLeg(old)], txs: [tx(old, 1, { blocktime: AT - 100 * 86400 })] }, /was made before the contract/);
    fs.rmSync(path.join(notes, `${month}.txt`));
  }
  fs.mkdirSync(path.join(notes, '2024-02.txt'));
  for (const node of NO_LOOKUP) await neverSent({ legs: [lateLeg(old)], node }, /job payments could not be read/);
  fs.rmSync(notes, { recursive: true });
});

test('a payment that went back with the refund of a job isn\'t returned for a contract too, with or without a node', async () => {
  const again = T('d1');
  const { notePaidBack } = require('../src/refund-payee');
  assert.equal(notePaidBack(dispDir, 'job-90', { txids: [again], got: null }, 1), null);
  for (const more of [{ txs: [tx(PAID, 1), tx(again, 1)] }, { node: NO_LOOKUP[0] }]) {
    await neverSent({ legs: [lateLeg(again)], ...more }, /d1 goes back with the refund job-90 already/);
  }
  fs.rmSync(path.join(dispDir, 'paid-back'), { recursive: true });
});

test('a refund to somebody who is not the contract\'s buyer, and one for a contract this dispatcher never sold', async () => {
  await neverSent({ legs: [leg({ payAddress: OTHER, buyerVerusId: OTHER })] }, /the contract's buyer is/);
  await neverSent({ records: [] }, /no record of this contract/);
  await neverSent({ records: [sold({ role: 'buyer' })] }, /no record of this contract/);
});

test('a node that does not answer holds the refund, and it is released once the node shows the payment', async () => {
  const w = world();
  w.node.error = Object.assign(new Error('the chain source could not be reached (ECONNREFUSED)'), { code: 'CHAIN_RPC_UNREACHABLE' });
  const k = key(leg());
  await w.sweep();
  assert.match(w.ledger()[k].held.reason, /did not answer/);
  assert.deepEqual(w.events.map((e) => [e.t, e.d.jobId]), [['refund.held', k]]);
  await w.sweep();
  assert.equal(w.events.length, 1, 'said once');
  await w.approve(k);
  assert.deepEqual(w.sends, []);
  assert.equal(w.ledger()[k].status, 'pending_approval');
  w.node.error = null;
  w.edit((l) => { l[k].held.checkedAt = 0; });
  await w.sweep();
  assert.equal(w.ledger()[k].held, undefined);
  assert.deepEqual(w.events.map((e) => e.t), ['refund.held', 'refund.pending_approval'], 'back in the owner\'s queue, and said');
  assert.deepEqual(w.sends, [], 'the sweep never sends');
  await w.approve(k);
  assert.deepEqual(w.sends, [[BUYER, 1]]);
});

test('an approved refund that is held goes out by itself once the node shows the payment', async () => {
  const w = world({ txs: [] });
  const k = key(leg());
  await w.sweep();
  w.edit((l) => { l[k].status = 'approved'; });
  await w.drain();
  assert.deepEqual(w.sends, []);
  w.node.txs.set(PAID, tx(PAID, 1));
  w.edit((l) => { l[k].held.checkedAt = 0; });
  await w.drain();
  assert.deepEqual(w.sends, [[BUYER, 1]]);
});

test('a held refund is looked at less and less often, the owner\'s approve always asks', async () => {
  const w = world({ txs: [] });
  const k = key(leg());
  await w.sweep();
  const day = 24 * 3600e3;
  w.edit((l) => { l[k].held.since = Date.now() - 10 * day; l[k].held.checkedAt = Date.now() - 3600e3; });
  w.node.asked.length = 0;
  await w.sweep();
  w.edit((l) => { l[k].status = 'approved'; });
  await w.drain();
  assert.deepEqual(w.node.asked, []);
  await w.approve(k);
  assert.deepEqual(w.node.asked, [PAID]);
  w.edit((l) => { l[k].held.since = Date.now() - 10 * day; l[k].held.checkedAt = Date.now() - 7 * 3600e3; });
  w.node.asked.length = 0;
  await w.sweep();
  assert.deepEqual(w.node.asked, [PAID]);
});

test('one that was not held when it was filed is asked about again before it is sent', async () => {
  const w = world();
  const k = key(leg());
  await w.sweep();
  assert.equal(w.ledger()[k].held, undefined);
  w.node.txs.clear(); // a reorganisation
  await w.approve(k);
  assert.deepEqual(w.sends, []);
  assert.match(w.ledger()[k].held.reason, /does not show/);
});

test('the owner\'s word given while the rate limit holds the send is kept: the drain sends it, and nothing else that is held', async () => {
  const w = world({ legs: [leg(), leg({ legId: `contract:${CID2}`, contractId: CID2 })], records: [sold(), sold({ id: CID2, nonce: NONCE2, ledger: { creditedTxids: [TOPUP] } })], txs: [] });
  const k = key(leg()); const k2 = `stranded:contract:${CID2}`;
  await w.sweep();
  w.edit((l) => { l[k2].status = 'approved'; });
  _resetDispatcherRateLimit(true); // suspended: an outage
  require('../src/cli.js').setFinancialSuspended(true);
  await w.approve(k, { payUnconfirmed: true });
  assert.deepEqual(w.sends, []);
  assert.equal(w.ledger()[k].status, 'approved', w.said);
  require('../src/cli.js').setFinancialSuspended(false);
  _resetDispatcherRateLimit(false);
  await w.drain();
  assert.deepEqual(w.sends, [[BUYER, 1]]);
  assert.equal(w.ledger()[k2].status, 'approved');
});

test('the owner is asked with the reason before the word is taken, and a no leaves it held', async () => {
  const w = world({ txs: [] });
  const k = key(leg());
  await w.sweep();
  let asked = null;
  await w.approve(k, { yes: false, payUnconfirmed: true, confirmFn: async (e) => { asked = e.held.reason; return false; } });
  assert.match(asked, /does not show/);
  assert.deepEqual(w.sends, []);
  assert.equal(w.ledger()[k].payUnconfirmed, undefined);
  await w.drain(); await w.approve(k);
  assert.deepEqual(w.sends, []);
});

test('no chain source, or a node that does not look up transactions: Junction41\'s word, as before', async () => {
  for (const node of NO_LOOKUP) {
    const w = world({ records: [], node });
    await w.sweep();
    await w.approve(key(leg()));
    assert.deepEqual(w.sends, [[BUYER, 1]]);
  }
});

test('records that cannot be read hold the refund', async () => {
  const w = world();
  fs.writeFileSync(path.join(CONTRACTS, `${NONCE2}.json`), '{"role":');
  await w.sweep();
  await w.approve(key(leg()));
  assert.deepEqual(w.sends, []);
  assert.match(w.ledger()[key(leg())].held.reason, /could not be read/);
});

test('an entry filed before this rule is looked at by the next sweep, and shown held', async () => {
  const w = world({ txs: [] });
  const k = key(leg());
  await w.sweep();
  w.edit((l) => { delete l[k].held; delete l[k].nodeChecked; });
  w.events.length = 0;
  await w.sweep();
  assert.match(w.ledger()[k].held.reason, /does not show/);
  assert.deepEqual(w.events.map((e) => e.t), ['refund.held']);
});

test('the records a running dispatcher holds are read from its open store, not from files that may be behind', async () => {
  const w = world({ records: [sold({ ledger: used('0') })], legs: [leg({ amount: 0.9 })] });
  const live = [sold({ ledger: used('0.5') })];
  const base = w.state;
  w.state = () => ({ ...base(), contractContexts: { peek: (id) => (id === 'agent-1' ? { store: { list: () => live } } : null) } });
  await w.sweep();
  await w.approve(key(leg()));
  assert.deepEqual(w.sends, []);
  assert.match(w.said, /at most 0\.5/);
});

test('a refund another dispatcher of this seller already paid still counts against the contract', async () => {
  const w = world({ legs: [lateLeg(PAID)] });
  await w.sweep();
  w.edit((l) => { l[key(leg())] = { ...l[key(lateLeg(PAID))], legId: leg().legId, status: 'rejected', rejectedReason: 'J41 already records this stranded payment as refunded' }; });
  await w.approve(key(lateLeg(PAID)));
  assert.deepEqual(w.sends, []);
  w.edit((l) => { l[key(leg())].rejectedReason = 'owner-rejected'; });
  await w.approve(key(lateLeg(PAID)));
  assert.deepEqual(w.sends, [[BUYER, 1]], 'one the owner turned down took nothing');
});

test('the command: --pay-unconfirmed names one refund, never --all', async () => {
  const { program } = require('../src/cli.js');
  const { log, error } = console; const { exit } = process;
  let said = ''; let code = null;
  console.log = console.error = (...a) => { said += a.join(' '); };
  process.exit = (c) => { code = c; throw new Error('exit'); };
  try { await assert.rejects(program.parseAsync(['node', 'x', 'refunds', 'approve', '--all', '--yes', '--pay-unconfirmed']), /exit/); } finally { Object.assign(console, { log, error }); process.exit = exit; }
  assert.equal(code, 1);
  assert.match(said, /for one refund/);
});

// The last test: from here on this process holds every contract refund.
test('a job read that cannot be noted is still a job read; contract refunds are then held for as long as this process runs, with or without a node', async () => {
  const notes = path.join(dispDir, 'job-payments');
  fs.rmSync(notes, { recursive: true, force: true });
  fs.writeFileSync(notes, 'not a directory');
  const job = { id: 'job-78', payment: { txid: T('7') } };
  const { error } = console;
  let said = '';
  const client = await readsOf([job]);
  console.error = (...a) => { said += a.join(' '); };
  try {
    assert.equal(await client.getJob('job-78'), job);
    assert.deepEqual((await client.getMyJobs()).data, [job]);
  } finally { console.error = error; fs.rmSync(notes); }
  assert.match(said, /job payment.*not noted.*restart/is);
  // Nothing that was read since says whether LATE paid for a job: it may be the one that was not noted.
  for (const node of [null, { describe: () => ({}) }]) {
    for (let i = 0; i < 2; i += 1) {
      await neverSent({ legs: [lateLeg()], txs: [tx(PAID, 1), tx(LATE, 1)], node }, /job payment could not be written down.*restart/);
      await client.getJob('job-78'); // it is noted now; another may be missing all the same
    }
  }
  // Another process (the dispatcher after a restart, or one command) reads its jobs again.
  const r = freshNotes().jobPaymentReader(() => ({ getJob: async () => job }));
  assert.deepEqual([await r(T('7'), AT), await r(LATE, AT)], ['job-78', null]);
});
