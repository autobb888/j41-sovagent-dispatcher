'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  isGpuRentalJob,
  assertExtendOpen,
  runBuyerExtend: extendWith,
} = require('../src/buyer-extend');
/** The hires here have no signed steps, so the buyer's agent asks as before. */
const runBuyerExtend = (o) => extendWith({ agent: { requestMore: (id, { amount, reason }) => o.client.requestExtension(id, amount, reason) }, ...o });
const { dualPayTxids } = require('../src/hire-pay');

const TX = 'ab'.repeat(32);

const BUYER = {
  identity: 'alice.agentplatform@',
  iAddress: 'iAliceBuyer',
  address: 'Ralice',
  wif: 'WIF-MUST-NOT-PRINT',
};
const PAY_ADDR = `R${'A'.repeat(33)}`;
const FEE_ADDR = `i${'B'.repeat(33)}`;

const LABOUR = {
  id: 'job-labour-1',
  jobHash: 'labhash',
  buyerVerusId: 'alice.agentplatform@',
  sellerVerusId: 'bob.agentplatform@',
  status: 'in_progress',
  serviceType: 'agent',
  amount: 1,
  payment: { address: PAY_ADDR, platformFeeAddress: FEE_ADDR, feeAmount: 0.05, verified: true },
};

const GPU = {
  id: 'job-gpu-1',
  jobHash: 'gpuhash',
  buyerVerusId: 'alice.agentplatform@',
  sellerVerusId: 'gpu.sovcompute@',
  status: 'in_progress',
  serviceType: 'gpu-rental',
  amount: 5,
  payment: { address: PAY_ADDR, platformFeeAddress: FEE_ADDR, feeAmount: 0.25, verified: true },
};

function fakeClock(startMs = 1_000_000) {
  let t = startMs;
  return {
    now: () => t,
    sleep: async (ms) => { t += Number(ms) || 0; },
  };
}

/** Junction41 as the buyer sees it. `approveAfter`: how many looks until the seller has approved (its dispatcher does so in seconds). */
function mockClient(job, { approveAfter = 1, answer = 'approved', list = [] } = {}) {
  const calls = [];
  let looks = 0;
  return {
    calls,
    list,
    getJob: async () => job,
    requestExtension: async (jobId, amount, reason) => {
      calls.push({ fn: 'requestExtension', jobId, amount, reason, at: calls.length });
      const ext = { id: `ext-${list.length + 1}`, jobId, amount, reason, status: 'pending', kind: 'extension', requester: job.buyerVerusId, agentTxid: null, feeTxid: null };
      list.push(ext);
      return { id: ext.id, jobId, amount, reason, status: 'pending' };
    },
    getExtensions: async () => {
      const waiting = list.find((e) => e.status === 'pending');
      if (waiting && (looks += 1) >= approveAfter) waiting.status = answer;
      return list.map((e) => ({ ...e }));
    },
    payExtension: async (jobId, extensionId, agentTxid, feeTxid) => {
      calls.push({ fn: 'payExtension', jobId, extensionId, agentTxid, feeTxid, at: calls.length });
      const ext = list.find((e) => e.id === extensionId);
      if (!['approved', 'paid'].includes(ext.status)) throw new Error('Extension must be approved first');
      Object.assign(ext, { status: 'paid', agentTxid, feeTxid });
      return { id: extensionId, status: 'paid' };
    },
    getTxStatus: async (txid) => ({ txid, confirmations: 0 }),
  };
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'extend-'));
/** The payer's side: its wallet stamp and the notes of this job's extensions. */
function payer({ stamp = null, dir = tmp() } = {}) {
  const stamps = { now: stamp, all: [], load: () => stamps.now, save: (r) => { stamps.now = r; stamps.all.push(r); }, clear: () => { stamps.now = null; stamps.all.push('cleared'); } };
  return { payeeFor: async (job) => ({ ok: true, job, text: 'the seller', keep: () => {} }), stamps, notesDir: dir, buyerAgentId: 'buyer-1', pollMs: 0, waitMs: 1000, sleep: async () => {} };
}

test('labour delivered is EXTEND_NOT_OPEN and never calls requestExtension', async () => {
  const client = mockClient({ ...LABOUR, status: 'delivered' });
  const r = await runBuyerExtend({
    client,
    keys: BUYER,
    jobId: LABOUR.id,
    amount: 1,
    pay: true,
    yes: true,
    sendMultiPayment: async () => { throw new Error('must not pay'); },
    ...payer(),
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'EXTEND_NOT_OPEN');
  assert.equal(client.calls.length, 0);
  assert.equal(client.calls.some((c) => c.fn === 'requestExtension'), false);
});

test('labour paused/in_progress is open; completed/cancelled are not', () => {
  assert.equal(assertExtendOpen({ ...LABOUR, status: 'in_progress' }).ok, true);
  assert.equal(assertExtendOpen({ ...LABOUR, status: 'paused' }).ok, true);
  assert.equal(assertExtendOpen({ ...LABOUR, status: 'delivered' }).ok, false);
  assert.equal(assertExtendOpen({ ...LABOUR, status: 'delivered' }).code, 'EXTEND_NOT_OPEN');
  assert.equal(assertExtendOpen({ ...LABOUR, status: 'completed' }).ok, false);
  assert.equal(assertExtendOpen({ ...LABOUR, status: 'requested' }).ok, false);
});

test('GPU Cat-1 delivered is open (payment extends the lease); labour delivered is not', () => {
  assert.equal(isGpuRentalJob(GPU), true);
  assert.equal(isGpuRentalJob(LABOUR), false);
  const deliveredGpu = assertExtendOpen({ ...GPU, status: 'delivered' });
  assert.equal(deliveredGpu.ok, true);
  assert.equal(deliveredGpu.gpu, true);
  assert.equal(assertExtendOpen({ ...GPU, status: 'in_progress' }).ok, true);
  assert.equal(assertExtendOpen({ ...GPU, status: 'paused' }).ok, true);
  assert.equal(assertExtendOpen({ ...GPU, status: 'rework' }).ok, true);
  assert.deepEqual([{ ...GPU, status: 'completed' }, { ...LABOUR, status: 'delivered' }].map((job) => assertExtendOpen(job).message), [
    'More time for a computer can only be bought while it is rented, and this hire is completed. Nothing was asked for.',
    'More can only be asked for while the work goes on, and this hire is delivered. Nothing was asked for.',
  ]);
});

test('GPU path calls requestExtension then payExtension', async () => {
  const client = mockClient({ ...GPU, status: 'delivered' });
  const sent = [];
  const p = payer();
  const r = await runBuyerExtend({
    ...p,
    client,
    keys: BUYER,
    jobId: GPU.id,
    amount: 5,
    reason: 'another hour',
    pay: true,
    yes: true,
    sendMultiPayment: async (outputs) => {
      sent.push(outputs);
      return TX;
    },
  });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.extensionId, 'ext-1');
  assert.equal(r.txid, TX);
  const req = client.calls.find((c) => c.fn === 'requestExtension');
  const pay = client.calls.find((c) => c.fn === 'payExtension');
  assert.ok(req, 'GPU extend must call requestExtension');
  assert.ok(pay, 'GPU extend must call payExtension');
  assert.ok(req.at < pay.at, 'requestExtension must run before payExtension');
  assert.equal(req.jobId, GPU.id);
  assert.equal(req.amount, 5);
  assert.equal(req.reason, 'another hour');
  assert.equal(pay.jobId, GPU.id);
  assert.equal(pay.extensionId, 'ext-1');
  assert.equal(pay.agentTxid, TX);
  assert.equal(pay.feeTxid, TX);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].length, 2, 'dual outputs when feeAmount is present');
  assert.deepEqual(p.stamps.all.map((x) => [x.kind, x.txid]), [['extension', null], ['extension', TX]], 'stamped before the send, then with its transaction');
  assert.equal(JSON.stringify(r).includes(BUYER.wif), false, 'never print WIFs');
});

const OTHER = { txid: 'cd'.repeat(32), at: 1, kind: 'sweep' };
/** One `extend` run; `client` and `p` are kept for the next run on the same job. */
async function extend({ client = mockClient({ ...GPU, status: 'delivered' }), p = payer({ stamp: OTHER }), sent = [], killed = false, ...over } = {}) {
  const r = await runBuyerExtend({
    ...p, client, keys: BUYER, jobId: GPU.id, amount: 5, pay: true, yes: true,
    node: { height: async () => client.height ?? 1000, lookup: (txid) => client.getTxStatus(txid) }, // our own node, which sees the same network
    sendMultiPayment: async (outputs) => { sent.push(outputs); return TX; }, ...over,
  });
  if (r.told && !killed) r.told(); // the command does this once its answer is printed
  return { r, client, p, sent };
}
const asked = (client) => client.calls.filter((c) => c.fn === 'requestExtension').length;
const reports = (client) => client.calls.filter((c) => c.fn === 'payExtension');
const unclear = (txid) => async () => { throw Object.assign(new Error('socket hang up'), { broadcastAmbiguous: true, txid }); };

test('before it asks or pays it says who the seller is, and who runs them for whom, to whoever knows what is noted about them', async () => {
  const runBy = { host: 'iHost', owner: 'iOwner' };
  const said = [];
  const p = { ...payer(), payeeFor: async (job) => ({ ok: true, who: 'iShop', runBy, job, text: 'the owner', keep: () => {} }) };
  const { r, sent } = await extend({ p, yes: false, tellOf: async (...a) => { said.push(a); }, confirm: async () => { assert.equal(said.length, 1); return false; } });
  assert.deepEqual([r.cancelled, sent.length, said], [true, 0, [['iShop', undefined, runBy]]]);
});

test('an extension whose broadcast ended unclear is not reported as paid, and the next extend neither pays nor asks for a second one', async () => {
  for (const txid of [TX, undefined]) {
    const a = await extend({ sendMultiPayment: unclear(txid) });
    assert.equal(a.r.code, 'PAY_UNKNOWN');
    assert.equal(a.r.txid, txid || null);
    assert.equal(a.p.stamps.now.txid, txid || null);
    assert.equal(reports(a.client).length, 0);
    const b = await extend({ client: a.client, p: a.p, getTxStatus: null, force: true });
    assert.equal(asked(a.client), 1, 'no second extension');
    assert.equal(b.sent.length, 0);
    // With an id the network knows it was paid: it is reported now. Without one the owner decides.
    if (txid) {
      assert.deepEqual([b.r.ok, b.r.paid, b.r.txid, b.r.resumed, b.r.extensionId], [true, true, TX, true, 'ext-1']);
      assert.deepEqual([reports(a.client)[0].agentTxid, reports(a.client)[0].feeTxid], [TX, TX]);
    } else {
      assert.equal(b.r.code, 'PAY_UNKNOWN');
      assert.equal(b.r.extensionId, 'ext-1');
      assert.match(b.r.message, /extension ext-1/);
      assert.match(b.r.message, new RegExp(`j41-dispatcher extend buyer-1 ${GPU.id} --amount 5 --pay-again`));
    }
  }
});

test('--pay-again pays the same extension anew, once two hours are over', async () => {
  const a = await extend({ sendMultiPayment: unclear(undefined) });
  const note = path.join(a.p.notesDir, 'ext-1.json');
  const soon = await extend({ client: a.client, p: a.p, payAgain: true });
  assert.equal(soon.r.code, 'PAY_UNKNOWN');
  fs.writeFileSync(note, JSON.stringify({ ...JSON.parse(fs.readFileSync(note, 'utf8')), at: Date.now() - 121 * 60_000 }));
  const b = await extend({ client: a.client, p: a.p, payAgain: true });
  assert.equal(b.r.ok, true, b.r.message);
  assert.equal(b.r.extensionId, 'ext-1');
  assert.equal(b.sent.length, 1);
  assert.equal(asked(a.client), 1);
});

test('Junction41 found the payment of a cut-off extension by itself: that one is reported, --pay-again sends nothing', async () => {
  const a = await extend({ sendMultiPayment: unclear(undefined) });
  a.client.list[0].agentTxid = TX;
  const b = await extend({ client: a.client, p: a.p, payAgain: true });
  assert.deepEqual([b.r.ok, b.r.txid, b.r.resumed], [true, TX, true], b.r.message);
  assert.equal(b.sent.length, 0);
});

test('an extension that failed before the broadcast leaves the wallet as it was; the next extend pays the same extension', async () => {
  const a = await extend({ sendMultiPayment: async () => { throw new Error('No UTXOs available'); } });
  assert.equal(a.r.code, 'EXTEND_FAILED');
  assert.match(a.r.message, /No UTXOs/);
  assert.deepEqual(a.p.stamps.now, OTHER, 'the stamp of the other payment is back');
  const b = await extend({ client: a.client, p: a.p });
  assert.equal(b.r.ok, true, b.r.message);
  assert.equal(asked(a.client), 1);
  assert.equal(b.sent.length, 1);
});

test('a sent extension that Junction41 did not take names its transaction; the next extend only reports it, even when the job has ended meanwhile', async () => {
  const client = mockClient({ ...GPU, status: 'delivered' });
  const real = client.payExtension;
  client.payExtension = async () => { throw new Error('503'); };
  const a = await extend({ client });
  assert.equal(a.r.code, 'PAY_NOT_REPORTED');
  assert.equal(a.r.txid, TX);
  assert.ok(a.r.message.includes(TX));
  client.payExtension = real;
  client.getJob = async () => ({ ...GPU, status: 'completed' });
  const b = await extend({ client, p: a.p });
  assert.equal(b.r.ok, true, b.r.message);
  assert.equal(b.r.txid, TX);
  assert.equal(b.sent.length, 0);
  assert.equal(asked(client), 1);
});

test('nothing is paid before the seller approved: it waits, and a later extend pays that same request', async () => {
  const quick = await extend({ client: mockClient(GPU, { approveAfter: 3 }) });
  assert.equal(quick.r.ok, true, quick.r.message);
  let t = 1e12;
  const clock = { now: () => t, sleep: async (ms) => { t += ms; }, pollMs: 5000, waitMs: 20_000 };
  const client = mockClient(GPU, { approveAfter: Infinity });
  const a = await extend({ client, ...clock });
  assert.equal(a.r.code, 'EXTEND_NOT_APPROVED');
  assert.equal(a.r.retryable, true);
  assert.match(a.r.message, /Nothing was paid/);
  assert.equal(a.sent.length, 0);
  assert.deepEqual(a.p.stamps.now, OTHER);
  client.list[0].status = 'approved';
  const b = await extend({ client, p: a.p });
  assert.equal(b.r.ok, true, b.r.message);
  assert.equal(b.r.extensionId, 'ext-1');
  assert.equal(asked(client), 1);
  const no = await extend({ client: mockClient(GPU, { answer: 'rejected' }) });
  assert.equal(no.r.code, 'EXTEND_REJECTED');
  assert.equal(no.sent.length, 0);
});

test('only an unpaid request of the buyer itself with the same amount is picked up again', async () => {
  const base = { jobId: GPU.id, amount: 5, status: 'approved', kind: 'extension', requester: GPU.buyerVerusId, agentTxid: null, feeTxid: null };
  for (const other of [{ amount: 4 }, { status: 'paid' }, { status: 'rejected' }, { kind: 'rework' }, { requester: GPU.sellerVerusId }, { agentTxid: TX }, { feeTxid: TX }]) {
    const { r, client } = await extend({ client: mockClient(GPU, { list: [{ id: 'old', ...base, ...other }] }) });
    assert.equal(r.ok, true, r.message);
    assert.equal(r.extensionId, 'ext-2', JSON.stringify(other));
    assert.equal(asked(client), 1);
  }
  const { r, client } = await extend({ client: mockClient(GPU, { list: [{ id: 'old', ...base, amount: '5.00000000' }] }) });
  assert.equal(r.extensionId, 'old');
  assert.equal(asked(client), 0);
});

test('the amount the owner typed is paid, or nothing: another amount from Junction41 or in an earlier note is refused', async () => {
  const client = mockClient(GPU);
  const real = client.requestExtension;
  client.requestExtension = async (...a) => { const r = await real(...a); delete client.list[0].amount; return { ...r, amount: 400 }; };
  const a = await extend({ client });
  assert.equal(a.r.code, 'EXTEND_AMOUNT');
  assert.equal(a.sent.length, 0);
  const listOnly = mockClient(GPU);
  const real2 = listOnly.requestExtension;
  listOnly.requestExtension = async (...x) => { const r = await real2(...x); listOnly.list[0].amount = 400; return r; };
  const b = await extend({ client: listOnly });
  assert.deepEqual([b.r.code, b.sent.length], ['EXTEND_AMOUNT', 0]);
  // An unfinished payment of 5 is not replaced by a command that says 1.
  const c = await extend({ sendMultiPayment: unclear(undefined) });
  const note = path.join(c.p.notesDir, 'ext-1.json');
  fs.writeFileSync(note, JSON.stringify({ ...JSON.parse(fs.readFileSync(note, 'utf8')), at: Date.now() - 121 * 60_000 }));
  const d = await extend({ client: c.client, p: c.p, amount: 1, payAgain: true });
  assert.deepEqual([d.r.code, d.sent.length], ['EXTEND_AMOUNT', 0]);
  assert.match(d.r.message, /--amount 5/);
});

test('the platform fee is 5 % of the extension, not of the job', async () => {
  for (const [amount, fee] of [[12, 0.6], [0.2, 0.01], [0.00012345, 0.00000617]]) {
    const { r, sent } = await extend({ amount });
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(sent, [[{ address: PAY_ADDR, amount }, { address: FEE_ADDR, amount: fee }]]);
  }
});

const PAID = { status: 'paid', agentTxid: 'ef'.repeat(32), feeTxid: 'ef'.repeat(32) };

test('paid on the website while the command waits for the seller: that is the answer, and nothing is sent', async () => {
  const client = mockClient(GPU, { approveAfter: Infinity });
  const p = payer({ stamp: OTHER });
  const a = await extend({ client, p, sleep: async () => { Object.assign(client.list[0], PAID); } });
  assert.deepEqual([a.r.ok, a.r.paid, a.r.txid, a.r.resumed, a.sent.length], [true, true, PAID.agentTxid, true, 0], a.r.message);
  assert.equal((await extend({ client: Object.assign(client, { getExtensions: mockClient(GPU, { list: client.list }).getExtensions }), p })).r.extensionId, 'ext-2');
});

// Junction41 records the payment at once; the extension stays approved until it has its blocks.
const WAITING_FOR_A_BLOCK = { ...PAID, status: 'approved' };
/** A request of this machine that the seller had not approved in time. */
async function notApprovedInTime() {
  let t = 1e12;
  const client = mockClient(GPU, { approveAfter: Infinity });
  const p = payer({ stamp: OTHER });
  const { r } = await extend({ client, p, now: () => t, sleep: async (ms) => { t += ms || 1000; }, waitMs: 10_000 });
  assert.equal(r.code, 'EXTEND_NOT_APPROVED');
  return { client, p };
}

test('not approved in time, then paid on the website: the same command says so once and buys nothing', async () => {
  for (const state of [PAID, WAITING_FOR_A_BLOCK]) {
    const { client, p } = await notApprovedInTime();
    Object.assign(client.list[0], state);
    const b = await extend({ client, p });
    assert.deepEqual([b.r.ok, b.r.extensionId, b.r.txid, b.sent.length, asked(client)], [true, 'ext-1', PAID.agentTxid, 0, 1], b.r.message);
    client.getExtensions = mockClient(GPU, { list: client.list }).getExtensions;
    assert.equal((await extend({ client, p })).r.extensionId, 'ext-2');
  }
});

test('approved and paid on the website while the command waits for the seller: that is the answer', async () => {
  const client = mockClient(GPU, { approveAfter: Infinity });
  const { r, sent } = await extend({ client, sleep: async () => { Object.assign(client.list[0], WAITING_FOR_A_BLOCK); } });
  assert.deepEqual([r.ok, r.txid, r.resumed, sent.length], [true, PAID.agentTxid, true, 0], r.message);
});

test('only the fee is paid on the website so far: nothing is sent or asked for, before the send and at the last look', async () => {
  const feeOnly = { status: 'approved', feeTxid: PAID.feeTxid };
  const { client, p } = await notApprovedInTime();
  Object.assign(client.list[0], feeOnly);
  const a = await extend({ client, p });
  assert.deepEqual([a.r.code, a.r.extensionId, a.sent.length, asked(client)], ['PAY_FEE_ALREADY_PAID', 'ext-1', 0, 1], a.r.message);
  const late = mockClient(GPU);
  const real = late.getExtensions;
  late.getExtensions = async () => {
    const list = await real();
    if (list[0] && list[0].status === 'approved') late.list[0].feeTxid = PAID.feeTxid;
    return list;
  };
  const b = await extend({ client: late });
  assert.deepEqual([b.r.code, b.sent.length], ['PAY_FEE_ALREADY_PAID', 0], b.r.message);
});

test('only the seller is paid on the website so far: nothing is sent, and it is no success until the fee is paid there too', async () => {
  const { client, p } = await notApprovedInTime();
  Object.assign(client.list[0], { status: 'approved', agentTxid: PAID.agentTxid });
  for (let i = 0; i < 2; i++) {
    const { r, sent } = await extend({ client, p });
    assert.deepEqual([r.code, r.txid, sent.length, asked(client)], ['PAY_ALREADY_SENT', PAID.agentTxid, 0, 1], r.message);
    assert.match(r.message, /platform fee.*website/);
  }
  client.list[0].feeTxid = 'fe'.repeat(32);
  assert.deepEqual(((r) => [r.ok, r.extensionId, r.feeTxid])((await extend({ client, p })).r), [true, 'ext-1', 'fe'.repeat(32)]);
});

test('only the seller is paid on the website while the command waits for the approval: the same answer', async () => {
  const client = mockClient(GPU, { approveAfter: Infinity });
  const { r, sent } = await extend({ client, sleep: async () => { Object.assign(client.list[0], { status: 'approved', agentTxid: PAID.agentTxid }); } });
  assert.deepEqual([r.code, r.txid, sent.length], ['PAY_ALREADY_SENT', PAID.agentTxid, 0], r.message);
  assert.match(r.message, /platform fee.*website/);
});

test('a job without a platform fee: the payment of the seller is all there is', async () => {
  const free = { ...GPU, payment: { address: PAY_ADDR, verified: true } };
  const client = mockClient(free, { approveAfter: Infinity });
  const { r } = await extend({ client, sleep: async () => { Object.assign(client.list[0], { status: 'approved', agentTxid: PAID.agentTxid }); } });
  assert.deepEqual([r.ok, r.txid], [true, PAID.agentTxid], r.message);
});

test('a payment on the website that died closes its extension, which keeps the ids: the next extend buys a new one', async () => {
  for (const ids of [{ feeTxid: PAID.feeTxid }, { agentTxid: PAID.agentTxid, feeTxid: PAID.feeTxid }]) {
    const { client, p } = await notApprovedInTime();
    Object.assign(client.list[0], { status: 'closed', ...ids });
    client.getExtensions = mockClient(GPU, { list: client.list }).getExtensions;
    const { r, sent } = await extend({ client, p });
    assert.deepEqual([r.ok, r.extensionId, r.resumed, sent.length], [true, 'ext-2', undefined, 1], r.message);
  }
});

test('a paid extension whose payment fell late is still the one that was bought', async () => {
  const { client, p } = await notApprovedInTime();
  Object.assign(client.list[0], PAID, { status: 'unpaid' });
  assert.deepEqual(((r) => [r.ok, r.extensionId])((await extend({ client, p })).r), [true, 'ext-1']);
});

test('the payment of this machine died: that is said once, and the next extend buys a new one', async () => {
  const client = mockClient(GPU);
  const { send } = lostWallet(client);
  const a = await extend({ client, sendMultiPayment: send });
  a.p.stamps.clear();
  Object.assign(client.list[0], { status: 'closed', agentTxid: TX });
  for (const height of [1000, 1070, 1071]) { // by our own node, whatever Junction41 has made of it
    client.height = height;
    const { r, sent } = await extend({ client, p: a.p });
    assert.deepEqual([r.code, r.txid, sent.length, asked(client)], ['PAY_UNKNOWN', TX, 0, 1], r.message);
  }
  client.height = 1072;
  const b = await extend({ client, p: a.p });
  assert.deepEqual([b.r.code, b.r.extensionId, b.r.txid, b.sent.length], ['EXTEND_REJECTED', 'ext-1', TX, 0], b.r.message);
  assert.match(b.r.message, /did not go through/);
  assert.equal((await extend({ client, p: a.p })).r.extensionId, 'ext-2');
});

test('another payment for the extension died, and this machine sent one too: that one may have gone out, so nothing is sent without --pay-again', async () => {
  for (const ours of [undefined, 'ab'.repeat(32)]) {
    const a = await extend({ sendMultiPayment: unclear(ours) });
    a.p.stamps.clear();
    Object.assign(a.client.list[0], PAID, { status: 'closed', agentTxid: 'cd'.repeat(32) });
    a.client.payExtension = async () => { throw Object.assign(new Error('Extension is closed'), { code: 'EXTENSION_NOT_PAYABLE', statusCode: 400 }); };
    for (let i = 0; i < 2; i++) {
      const { r, sent } = await extend({ client: a.client, p: a.p });
      assert.deepEqual([r.ok, r.extensionId, r.txid, sent.length], [false, 'ext-1', ours || null, 0], r.message);
      assert.match(r.message, /is closed.*--pay-again/);
    }
  }
});

test('a headless extension in place of one whose payment died has its own room in the spend limit', async () => {
  const seen = [];
  const recorded = [];
  const over = { autonomous: true, gateExternalSend: (g) => { if (!g.isOnlyAsked) seen.push(g.jobPrice); return { allowed: true }; }, recordSendOutcome: (x) => recorded.push(x.amount) };
  const client = mockClient(GPU, { list: [{ id: 'theirs', amount: 3, status: 'closed', kind: 'extension', requester: GPU.buyerVerusId, agentTxid: 'cd'.repeat(32) }] });
  client.getAgentPaymentAddress = async () => ({ address: PAY_ADDR });
  const a = await extend({ client, ...over });
  a.p.stamps.clear();
  client.list[1].status = 'closed';
  const b = await extend({ client, p: a.p, ...over });
  assert.deepEqual([b.r.ok, b.r.extensionId, recorded], [true, 'ext-3', [5, 5]], b.r.message);
  assert.deepEqual(seen, [GPU.amount + 5, GPU.amount + 5 + 5], 'not for one that was paid elsewhere');
  a.p.stamps.clear();
  client.list[2].status = 'paid';
  await extend({ client, p: a.p, ...over });
  assert.equal(seen[2], GPU.amount + 5 + 5, 'a settled one is in the amount of the job already');
});

test('cut off while it was sent, and the extension has expired since: --pay-again buys a new one, without it nothing is sent', async () => {
  const a = await extend({ sendMultiPayment: unclear(undefined) });
  a.p.stamps.clear();
  a.client.list[0].status = 'expired';
  const b = await extend({ client: a.client, p: a.p });
  assert.deepEqual([b.r.code, b.sent.length], ['PAY_UNKNOWN', 0]);
  const c = await extend({ client: a.client, p: a.p, payAgain: true });
  assert.deepEqual([c.r.ok, c.r.extensionId, c.sent.length], [true, 'ext-2', 1], c.r.message);
  a.p.stamps.clear();
  assert.equal((await extend({ client: a.client, p: a.p })).r.extensionId, 'ext-3', 'the old one is finished for good');
});

test('an extension that is closed at the last look is not paid', async () => {
  const client = mockClient(GPU);
  const real = client.getExtensions;
  client.getExtensions = async () => {
    const list = await real();
    if (list[0] && list[0].status === 'approved') client.list[0].status = 'closed';
    return list;
  };
  const { r, sent } = await extend({ client });
  assert.deepEqual([r.code, sent.length], ['EXTEND_REJECTED', 0], r.message);
});

test('an earlier extension of another amount is no success of this command: it names that one, and the next run buys', async () => {
  const a = await extend({ killed: true });
  a.p.stamps.clear();
  const b = await extend({ client: a.client, p: a.p, amount: 7 });
  assert.deepEqual([b.r.ok, b.r.code, b.r.extensionId, b.r.txid, b.sent.length, asked(a.client)], [false, 'EXTEND_AMOUNT', 'ext-1', TX, 0, 1], b.r.message);
  assert.match(b.r.message, /ext-1.* 5 .*paid.*Nothing new was sent/);
  const c = await extend({ client: a.client, p: a.p, amount: 7 });
  assert.deepEqual([c.r.ok, c.r.extensionId, c.r.amount], [true, 'ext-2', 7], c.r.message);
  const w = await notApprovedInTime();
  Object.assign(w.client.list[0], PAID);
  assert.equal((await extend({ ...w, amount: 7 })).r.code, 'EXTEND_AMOUNT');
});

test('a request made with --no-pay and paid on the website is finished: the next extend is a new one', async () => {
  const client = mockClient(GPU);
  const p = payer({ stamp: OTHER });
  await extend({ client, p, pay: false });
  Object.assign(client.list[0], PAID);
  assert.equal((await extend({ client, p })).r.extensionId, 'ext-2');
});

test('paid on the website after it was approved: nothing is sent', async () => {
  const client = mockClient(GPU);
  const real = client.getExtensions;
  client.getExtensions = async () => {
    const list = await real();
    if (list[0] && list[0].status === 'approved') client.list[0].agentTxid = 'ef'.repeat(32);
    return list;
  };
  const { r, sent } = await extend({ client });
  assert.deepEqual([r.code, r.txid, sent.length], ['PAY_ALREADY_SENT', 'ef'.repeat(32), 0], r.message);
});

test('stopped after paying and before its answer was read: the next extend gives that answer and buys nothing', async () => {
  const a = await extend({ killed: true });
  a.p.stamps.clear();
  const b = await extend({ client: a.client, p: a.p });
  assert.deepEqual([b.r.ok, b.r.extensionId, b.r.txid, b.r.resumed], [true, 'ext-1', TX, true], b.r.message);
  assert.deepEqual([asked(a.client), reports(a.client).length, b.sent.length], [1, 1, 0]);
  const c = await extend({ client: a.client, p: a.p });
  assert.equal(c.r.extensionId, 'ext-2', 'told: the next one is a new one');
});

test('an extension without a status is waited for like a pending one, and the wait ends', async () => {
  let t = 1e12;
  const client = mockClient(GPU, { approveAfter: Infinity });
  client.requestExtension = async () => ({ id: 'ext-x' });
  const { r } = await extend({ client, now: () => t, sleep: async (ms) => { t += ms; }, pollMs: 5000, waitMs: 20_000 });
  assert.equal(r.code, 'EXTEND_NOT_APPROVED');
});

test('a second extension after a paid one is a new one', async () => {
  const a = await extend();
  assert.equal(a.r.ok, true, a.r.message);
  assert.equal((await extend({ client: a.client, p: a.p })).r.code, 'PAY_PENDING', 'the first one still holds the wallet');
  a.p.stamps.clear();
  const b = await extend({ client: a.client, p: a.p });
  assert.equal(b.r.extensionId, 'ext-2');
  assert.deepEqual([asked(a.client), reports(a.client).length], [2, 2]);
});

test('a headless extension has room beside the hire and what is still on its way; a replaced payment has its own', async () => {
  const seen = [];
  const gateExternalSend = (g) => { if (!g.isOnlyAsked) seen.push(g.jobPrice); return { allowed: true }; };
  const client = mockClient(GPU, { list: [{ id: 'old', amount: 2, status: 'approved', kind: 'extension', requester: GPU.buyerVerusId, agentTxid: TX, feeTxid: TX }] });
  client.getAgentPaymentAddress = async () => ({ address: PAY_ADDR });
  const recorded = [];
  const a = await extend({ client, autonomous: true, gateExternalSend, recordSendOutcome: (x) => recorded.push(x), sendMultiPayment: unclear(undefined) });
  assert.equal(a.r.code, 'PAY_UNKNOWN');
  assert.deepEqual(seen, [GPU.amount + 2 + 5]);
  assert.deepEqual(recorded.map((x) => [x.jobId, x.amount, x.txid]), [[GPU.id, 5, null]]);
  const note = path.join(a.p.notesDir, 'ext-2.json');
  fs.writeFileSync(note, JSON.stringify({ ...JSON.parse(fs.readFileSync(note, 'utf8')), at: Date.now() - 121 * 60_000 }));
  const b = await extend({ client, p: a.p, autonomous: true, gateExternalSend, payAgain: true });
  assert.equal(b.r.ok, true, b.r.message);
  assert.deepEqual(seen, [12, 17]);
});

test('the spend limits are asked before the seller is: what they refuse makes no request, and what they refuse at the end is paid by the next run', async () => {
  const asked2 = [];
  const limits = (...answers) => (g) => { asked2.push([Boolean(g.isOnlyAsked), g.amount, g.jobPrice, g.toAddress]); return answers.shift(); };
  const no = { allowed: false, retryable: true, reason: 'Per-job send limit (3) reached' };
  const yes = { allowed: true };
  const client = mockClient(GPU);
  client.getAgentPaymentAddress = async () => ({ address: PAY_ADDR });
  const a = await extend({ client, autonomous: true, gateExternalSend: limits(no) });
  assert.deepEqual([a.r.ok, a.r.code, a.r.retryable, a.r.extensionId, asked(client), a.sent.length], [false, 'SPEND_DENIED', true, undefined, 0, 0]);
  assert.equal(a.r.message, 'Per-job send limit (3) reached. No extension was asked for.');
  // The last payment of the hour goes while the seller is asked.
  const b = await extend({ client, p: a.p, autonomous: true, gateExternalSend: limits(yes, no) });
  assert.deepEqual([b.r.code, b.r.extensionId, asked(client), b.sent.length], ['SPEND_DENIED', 'ext-1', 1, 0]);
  assert.match(b.r.message, /^Per-job send limit \(3\) reached\. Extension ext-1 is approved, but not paid\. The same command later pays it, and asks for no second one\.$/);
  const c = await extend({ client, p: a.p, autonomous: true, gateExternalSend: limits(yes) });
  assert.deepEqual([c.r.ok, c.r.extensionId, asked(client), c.sent.length], [true, 'ext-1', 1, 1], c.r.message);
  assert.deepEqual(asked2, [true, true, false, false].map((is) => [is, 5, GPU.amount + 5, PAY_ADDR]));
  // Nobody has to ask them where a person says yes, or where nothing is paid.
  const never = () => { throw new Error('asked'); };
  assert.equal((await extend({ client: mockClient(GPU), gateExternalSend: never })).r.ok, true);
  assert.equal((await extend({ client: mockClient(GPU), autonomous: true, pay: false, gateExternalSend: never })).r.ok, true);
});

test('PAY_PENDING blocks before requestExtension so no unpaid leftover', async () => {
  const client = mockClient(GPU);
  const r = await runBuyerExtend({
    client,
    keys: BUYER,
    jobId: GPU.id,
    amount: 5,
    pay: true,
    yes: true,
    force: false,
    ...payer({ stamp: { txid: 'old', at: 1_000_000, kind: 'hire-pay' } }),
    now: () => 1_000_000 + 60_000,
    sendMultiPayment: async () => { throw new Error('must not pay'); },
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'PAY_PENDING');
  assert.equal(r.jobId, GPU.id);
  assert.equal(client.calls.length, 0);
});

test('the payment before has arrived: extend looks once by itself, and goes on without --wait', async () => {
  const p = payer({ stamp: { txid: 'old', at: Date.now() - 60_000, kind: 'hire-pay' } });
  const looked = [];
  const { r } = await extend({ p, resolvePending: async (stamp) => { looked.push(stamp.txid); p.stamps.clear(); return null; } });
  assert.deepEqual([r.ok, r.paid, looked], [true, true, ['old']], r.message);
});

test('not the buyer never requests an extension', async () => {
  const client = mockClient(LABOUR);
  const r = await runBuyerExtend({
    client,
    keys: { identity: 'eve.agentplatform@', iAddress: 'iEve', address: 'Reve', wif: 'WIF' },
    jobId: LABOUR.id,
    amount: 1,
    pay: true,
    yes: true,
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'PAY_NOT_BUYER');
  assert.equal(client.calls.length, 0);
});

test('--no-pay requests but does not send or payExtension', async () => {
  const client = mockClient({ ...LABOUR, status: 'in_progress' });
  let sent = 0;
  const r = await runBuyerExtend({
    client,
    keys: BUYER,
    jobId: LABOUR.id,
    amount: 1,
    pay: false,
    yes: true,
    sendMultiPayment: async () => { sent += 1; return 'x'; },
  });
  assert.equal(r.ok, true, r.message);
  assert.equal(client.calls.map((c) => c.fn).join(','), 'requestExtension');
  assert.equal(sent, 0);
});

test('parsed --no-pay yields pay:false and does not send', async () => {
  const { Command } = require('commander');
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const start = cli.indexOf(".command('extend <buyer-agent-id> <job-id>')");
  const next = cli.indexOf(".command('access <buyer-agent-id> <seller>')", start);
  const extendSrc = cli.slice(start, next > -1 ? next : start + 2500);
  assert.match(extendSrc, /\.option\('--pay', 'Broadcast dual payment after request \(default on\)', true\)/);
  assert.match(extendSrc, /\.option\('--no-pay', 'Request the extension without broadcasting payment'\)/);

  function parseExtend(argv) {
    let captured;
    const program = new Command();
    program.exitOverride();
    program.configureOutput({ writeErr() {}, writeOut() {} });
    program
      .command('extend <buyer-agent-id> <job-id>')
      .requiredOption('--amount <n>', 'Extension amount in the listing currency')
      .option('--pay', 'Broadcast dual payment after request (default on)', true)
      .option('--no-pay', 'Request the extension without broadcasting payment')
      .action((_buyerAgentId, _jobId, options) => {
        captured = { pay: options.pay !== false, raw: options.pay };
      });
    program.parse(['node', 'cli', ...argv]);
    return captured;
  }

  const noPay = parseExtend(['extend', 'agent-1', 'job-1', '--amount', '1', '--no-pay']);
  assert.equal(noPay.raw, false);
  assert.equal(noPay.pay, false);

  const def = parseExtend(['extend', 'agent-1', 'job-1', '--amount', '1']);
  assert.equal(def.pay, true);

  const withPay = parseExtend(['extend', 'agent-1', 'job-1', '--amount', '1', '--pay']);
  assert.equal(withPay.pay, true);

  const client = mockClient({ ...LABOUR, status: 'in_progress' });
  let sent = 0;
  const r = await runBuyerExtend({
    client,
    keys: BUYER,
    jobId: LABOUR.id,
    amount: 1,
    pay: noPay.pay,
    yes: true,
    sendMultiPayment: async () => { sent += 1; return 'x'; },
  });
  assert.equal(r.ok, true, r.message);
  assert.equal(client.calls.map((c) => c.fn).join(','), 'requestExtension');
  assert.equal(sent, 0);
});

test('dualPayTxids maps a combined sendMultiPayment onto agent+fee', () => {
  const one = dualPayTxids([{ address: PAY_ADDR, amount: 1 }], 'txid-a');
  assert.equal(one.agentTxid, 'txid-a');
  assert.equal(one.feeTxid, undefined);
  const two = dualPayTxids(
    [{ address: PAY_ADDR, amount: 1 }, { address: FEE_ADDR, amount: 0.05 }],
    'txid-b',
  );
  assert.equal(two.agentTxid, 'txid-b');
  assert.equal(two.feeTxid, 'txid-b');
});

test('--wait after broadcast polls waitUnlink; timeout is exit-0', async () => {
  const client = mockClient(GPU);
  const clock = fakeClock();
  const r = await runBuyerExtend({
    ...payer(),
    client,
    keys: BUYER,
    jobId: GPU.id,
    amount: 5,
    pay: true,
    wait: true,
    yes: true,
    now: clock.now,
    sleep: clock.sleep,
    sendMultiPayment: async () => TX,
    waitUnlink: async () => ({ cleared: false, pending: { txid: TX, at: clock.now() } }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.pending, true);
  assert.equal(r.txid, TX);
});

test('CLI extend is a thin rind over buyer-extend; --pay default on', () => {
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  assert.match(cli, /\.command\('extend <buyer-agent-id> <job-id>'\)/);
  const start = cli.indexOf(".command('extend <buyer-agent-id> <job-id>')");
  assert.ok(start > -1);
  const next = cli.indexOf(".command(", start + ".command('extend".length);
  const extendSrc = cli.slice(start, next > -1 ? next : start + 2500);
  assert.match(extendSrc, /require\('\.\/buyer-extend'\)/);
  assert.match(extendSrc, /runBuyerExtend/);
  assert.match(extendSrc, /\.option\('--amount/);
  assert.match(extendSrc, /\.option\('--txid/);
  assert.match(extendSrc, /\.option\('--reason/);
  assert.match(extendSrc, /\.option\('--pay', 'Broadcast dual payment after request \(default on\)', true\)/);
  assert.match(extendSrc, /\.option\('--no-pay', 'Request the extension without broadcasting payment'\)/);
  assert.match(extendSrc, /\.option\('--wait'/);
  assert.match(extendSrc, /\.option\('--yes'/);
  assert.match(extendSrc, /\.option\('--json'/);
  assert.match(extendSrc, /true/);
  assert.match(extendSrc, /PAY_WAIT_TIMEOUT/);
  assert.match(extendSrc, /waitWalletPendingUnlink/);
  assert.doesNotMatch(extendSrc, /sendMultiPayment\(/, 'broadcast belongs in buyer-extend.js, not cli.js');
  assert.doesNotMatch(extendSrc, /keys\.wif/, 'never print WIFs');
});

const RAW = '0400008085202f89'.padEnd(400, 'c3');
/** A wallet that hands over its transaction before it sends it, on a network that doesn't take it. */
function lostWallet(client, over = {}) {
  const sent = [];
  Object.assign(client, {
    height: 1000,
    broadcast: async (raw) => { sent.push(raw); if (!client.takes) throw Object.assign(new Error('refused'), { code: 'TX_REJECTED', statusCode: 400 }); },
    getChainInfo: async () => ({ blockHeight: client.height }),
    getTxStatus: async () => { throw Object.assign(new Error('unknown'), { code: 'TX_NOT_FOUND', statusCode: 404 }); },
    ...over,
  });
  const send = async (_outputs, onBuilt) => { await onBuilt(TX, { rawhex: RAW, expiryHeight: 1060 }); throw Object.assign(new Error('lost'), { broadcastAmbiguous: true, txid: TX }); };
  return { sent, send };
}

test('an extension that was cut off is sent again, the same transaction, and reported', async () => {
  const client = mockClient(GPU);
  const { sent, send } = lostWallet(client);
  const a = await extend({ client, sendMultiPayment: send });
  assert.equal(a.r.code, 'PAY_UNKNOWN');
  assert.ok(!JSON.stringify(a.r).includes(RAW));
  client.takes = true;
  const b = await extend({ client, p: a.p });
  assert.deepEqual([b.r.ok, b.r.resumed, b.r.txid, b.r.extensionId, b.sent.length], [true, true, TX, 'ext-1', 0], b.r.message);
  assert.deepEqual([sent, asked(client)], [[RAW], 1]);
});

test('cut off, and the extension has expired since: no other one is bought before its payment can never go through', async () => {
  const client = mockClient(GPU);
  const { sent, send } = lostWallet(client);
  const a = await extend({ client, sendMultiPayment: send });
  a.p.stamps.clear();
  client.list[0].status = 'expired';
  for (const height of [1000, 1069, 1070, 1071]) {
    client.height = height;
    const { r, sent: anew } = await extend({ client, p: a.p, payAgain: true });
    assert.deepEqual([r.code, anew.length, asked(client)], ['PAY_UNKNOWN', 0, 1], r.message);
    assert.match(r.message, /That extension is expired\.$/);
    assert.doesNotMatch(r.message, /Nothing was paid/);
  }
  assert.deepEqual(sent, [], 'nobody takes a payment for it any more, so it is not sent again');
  client.height = 1072;
  const dead = await extend({ client, p: a.p });
  assert.deepEqual([dead.r.code, dead.sent.length], ['PAY_EXPIRED', 0]);
  a.p.stamps.save({ txid: 'cd'.repeat(32), at: Date.now(), kind: 'sweep' });
  const held = await extend({ client, p: a.p, payAgain: true });
  assert.deepEqual([held.r.code, asked(client)], ['PAY_PENDING', 1], 'another payment is leaving the wallet: nothing is asked for yet');
  a.p.stamps.clear();
  const b = await extend({ client, p: a.p, payAgain: true });
  assert.deepEqual([b.r.ok, b.r.extensionId, b.sent.length], [true, 'ext-2', 1], b.r.message);
  a.p.stamps.clear();
  assert.equal((await extend({ client, p: a.p })).r.extensionId, 'ext-3', 'the old one is finished for good');
});

test('paid on the website after ours was cut off: ours is looked for by the next extends, and said once if it went out too', async () => {
  const client = mockClient(GPU);
  const { send } = lostWallet(client);
  const TX2 = 'ef'.repeat(32);
  const a = await extend({ client, sendMultiPayment: send });
  a.p.stamps.clear();
  Object.assign(client.list[0], { status: 'paid', agentTxid: TX2, feeTxid: TX2 });
  const first = await extend({ client, p: a.p });
  assert.deepEqual([first.r.ok, first.r.txid, first.r.openTxid, first.r.otherTxid], [true, TX2, TX, undefined]);
  first.r.told();
  const second = await extend({ client, p: a.p });
  assert.deepEqual([second.r.extensionId, second.sent.length], ['ext-2', 1], 'what was bought then is no reason to buy nothing now');
  second.r.told();
  a.p.stamps.clear();
  client.getTxStatus = async (txid) => ({ txid, confirmations: 1 });
  const third = await extend({ client, p: a.p });
  assert.deepEqual([third.r.extensionId, third.r.txid, third.r.otherTxid, third.sent.length], ['ext-1', TX2, TX, 0]);
  third.r.told();
  assert.equal((await extend({ client, p: a.p })).r.extensionId, 'ext-3');
});

test('a request of this machine that cannot be read is not a missing one', { skip: process.getuid() === 0 }, async () => {
  const { client, p } = await notApprovedInTime();
  Object.assign(client.list[0], PAID);
  fs.chmodSync(path.join(p.notesDir, 'requested'), 0);
  await assert.rejects(extend({ client, p }), /EACCES/);
  assert.equal(asked(client), 1);
});

test('a report that fails on the way is made again, of the same transaction; one whose answer got lost is found on Junction41', async () => {
  const down = (statusCode) => Object.assign(new Error('down'), { statusCode });
  const twice = mockClient(LABOUR);
  const pay = twice.payExtension;
  const said = [];
  twice.payExtension = async (...a) => { said.push(a[2]); if (said.length < 3) throw down(503); return pay(...a); };
  const p = payer();
  const spends = [];
  const r = await runBuyerExtend({ client: twice, keys: BUYER, jobId: LABOUR.id, amount: 1, yes: true, sendMultiPayment: async () => TX, recordSendOutcome: (l) => spends.push(l), ...p });
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(said, [TX, TX, TX]);
  assert.deepEqual(spends.map((l) => l.txid), [TX], 'the spend limits count it, also when somebody confirmed it');

  const lost = mockClient(LABOUR);
  const land = lost.payExtension;
  let times = 0;
  lost.payExtension = async (...a) => { times += 1; await land(...a); throw down(502); };
  const q = await runBuyerExtend({ client: lost, keys: BUYER, jobId: LABOUR.id, amount: 1, yes: true, sendMultiPayment: async () => TX, ...payer() });
  assert.deepEqual([q.ok, q.txid, times], [true, TX, 1], q.message);
});
