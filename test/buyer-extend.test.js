'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  isGpuRentalJob,
  assertExtendOpen,
  runBuyerExtend: runBuyerExtendRaw,
} = require('../src/buyer-extend');
const { unrecordedStore } = require('../src/unrecorded-payments');

// Fix round 1: an extension payment's intent goes into the unrecorded-payments store before the
// send, so runBuyerExtend needs one. Each call here gets a fresh one unless the test passes its own.
const freshStore = () => unrecordedStore(fs.mkdtempSync(path.join(os.tmpdir(), 'j41-ext-store-')));
const runBuyerExtend = (opts) => runBuyerExtendRaw({ store: freshStore(), ...opts });
const { dualPayTxids } = require('../src/hire-pay');

const BUYER = {
  identity: 'alice.agentplatform@',
  iAddress: 'iAliceBuyer',
  address: 'Ralice',
  wif: 'WIF-MUST-NOT-PRINT',
};
const PAY_ADDR = `R${'A'.repeat(33)}`;
const FEE_ADDR = `i${'B'.repeat(33)}`;
// Real txids are 64 hex: since item 20 anything else from the send is not a txid.
const TXC = 'c0'.repeat(32);
const TXW = 'e0'.repeat(32);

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

function mockClient(job, { extensionId = 'ext-1' } = {}) {
  const calls = [];
  const requested = []; // fix round 2: the extension is read again before its send
  return {
    calls,
    getJob: async () => job,
    requestExtension: async (jobId, amount, reason) => {
      calls.push({ fn: 'requestExtension', jobId, amount, reason, at: calls.length });
      requested.push({ id: extensionId, jobId, amount, status: 'pending', agentTxid: null });
      return { id: extensionId, jobId, amount, reason, status: 'pending' };
    },
    getExtensions: async () => requested.map((x) => ({ ...x })),
    payExtension: async (jobId, extensionId, agentTxid, feeTxid) => {
      calls.push({ fn: 'payExtension', jobId, extensionId, agentTxid, feeTxid, at: calls.length });
      return { id: extensionId, status: 'paid' };
    },
  };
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
  assert.equal(assertExtendOpen({ ...GPU, status: 'completed' }).ok, false);
});

test('GPU path calls requestExtension then payExtension', async () => {
  const client = mockClient({ ...GPU, status: 'delivered' });
  const sent = [];
  const stamps = [];
  const r = await runBuyerExtend({
    client,
    keys: BUYER,
    jobId: GPU.id,
    amount: 5,
    reason: 'another hour',
    pay: true,
    yes: true,
    pending: null,
    now: 1_000_000,
    sendMultiPayment: async (outputs) => {
      sent.push(outputs);
      return TXC;
    },
    savePending: (rec) => { stamps.push(rec); },
  });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.extensionId, 'ext-1');
  assert.equal(r.txid, TXC);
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
  assert.equal(pay.agentTxid, TXC);
  assert.equal(pay.feeTxid, TXC);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].length, 2, 'dual outputs when feeAmount is present');
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].kind, 'extension');
  assert.equal(stamps[0].txid, TXC);
  assert.equal(JSON.stringify(r).includes(BUYER.wif), false, 'never print WIFs');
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
    pending: { txid: 'old', at: 1_000_000, kind: 'hire-pay' },
    now: 1_000_000 + 60_000,
    sendMultiPayment: async () => { throw new Error('must not pay'); },
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'PAY_PENDING');
  assert.equal(client.calls.length, 0);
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
    client,
    keys: BUYER,
    jobId: GPU.id,
    amount: 5,
    pay: true,
    wait: true,
    yes: true,
    pending: null,
    now: clock.now,
    sleep: clock.sleep,
    sendMultiPayment: async () => TXW,
    savePending: () => {},
    waitUnlink: async () => ({ cleared: false, pending: { txid: TXW, at: clock.now() } }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.pending, true);
  assert.equal(r.txid, TXW);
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

// ── Item 20 (Task 5b): the extension payment, from broadcast to the platform's record ──

const EXT_TX = 'ab'.repeat(32);
const EXT_TX2 = 'cd'.repeat(32);

function recordingClient(job, { pay = [], landsOn = [] } = {}) {
  const calls = [];
  let paidWith = null;
  const plan = pay.slice();
  return {
    calls,
    getJob: async () => job,
    requestExtension: async (jobId, amount) => ({ id: 'ext-1', jobId, amount, status: 'pending' }),
    getAgentPaymentAddress: async () => ({ address: PAY_ADDR }),
    payExtension: async (jobId, extensionId, agentTxid, feeTxid) => {
      calls.push({ fn: 'payExtension', agentTxid, feeTxid });
      const step = plan.length ? plan.shift() : 'ok';
      if (step === 'ok') { paidWith = agentTxid; return { id: extensionId, status: 'paid' }; }
      if (landsOn.includes(calls.length)) paidWith = agentTxid;
      throw step;
    },
    getExtensions: async () => [{ id: 'ext-1', status: paidWith ? 'paid' : 'approved', agentTxid: paidWith }],
  };
}

function extendWith(client, over = {}) {
  const stamps = [];
  const spends = [];
  let sends = 0;
  const store = over.store || freshStore();
  return runBuyerExtend({
    store,
    ...(over.opts || {}),
    client,
    keys: BUYER,
    jobId: GPU.id,
    amount: 5,
    pay: true,
    yes: true,
    autonomous: true,
    pending: null,
    now: 1_000_000,
    sleep: async () => {},
    gateExternalSend: () => ({ allowed: true }),
    sendMultiPayment: async () => { sends += 1; if (over.sendThrows) throw over.sendThrows; return over.sendReturns !== undefined ? over.sendReturns : EXT_TX; },
    savePending: (s) => stamps.push(s),
    recordSendOutcome: (l) => spends.push(l),
  }).then((r) => ({ r, stamps, spends, sends: () => sends, store }));
}

const httpErr = (statusCode, code) => Object.assign(new Error(code), { statusCode, code });

test('item 20: payExtension is retried with the SAME txid; the spend is ledgered first', async () => {
  const client = recordingClient(GPU, { pay: [httpErr(503, 'X'), httpErr(504, 'Y')] });
  const { r, spends, sends } = await extendWith(client);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(client.calls.map((c) => c.agentTxid), [EXT_TX, EXT_TX, EXT_TX]);
  assert.equal(sends(), 1);
  assert.deepEqual(spends.map((l) => l.txid), [EXT_TX]);
});

test('item 20: a lost payExtension answer is confirmed from the job\'s extensions', async () => {
  // The platform answers a resubmission of a paid extension with 400 INVALID_STATE, so only the
  // extensions list can tell that the first call landed.
  const client = recordingClient(GPU, { pay: [httpErr(502, 'BAD_GATEWAY'), httpErr(400, 'INVALID_STATE')], landsOn: [1] });
  const { r } = await extendWith(client);
  assert.equal(r.ok, true, r.message);
  assert.equal(client.calls.length, 1, 'confirmed after the first failure, no second call');
});

test('item 20: a record that fails for good keeps the ledger line and reports the txid', async () => {
  const client = recordingClient(GPU, { pay: [httpErr(409, 'TXID_ALREADY_USED')] });
  const { r, spends, stamps } = await extendWith(client);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'EXTEND_REFUSED', 'fix round 2, N1 (c): a non-retryable answer is a refusal, kept on file');
  assert.equal(r.refused, true);
  assert.equal(r.txid, EXT_TX);
  assert.equal(r.retryable, false);
  assert.equal(client.calls.length, 1);
  assert.equal(spends.length, 1);
  assert.equal(stamps[0].txid, EXT_TX);
  assert.equal(stamps[0].extensionId, 'ext-1');
});

test('item 20: a next-SDK ambiguous send is recorded by err.txid', async () => {
  const client = recordingClient(GPU);
  const err = Object.assign(new Error('Broadcast outcome unknown'), { broadcastAmbiguous: true, txid: EXT_TX2, statusCode: 0 });
  const { r, stamps, spends } = await extendWith(client, { sendThrows: err });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.txid, EXT_TX2);
  assert.deepEqual(client.calls.map((c) => [c.agentTxid, c.feeTxid]), [[EXT_TX2, EXT_TX2]]);
  assert.equal(stamps[0].ambiguous, true);
  assert.equal(spends[0].txid, EXT_TX2);
});

test('item 20: a 2.16.1 throw or a non-hex result is ambiguous: stamped, ledgered, never recorded or resent', async () => {
  for (const over of [{ sendThrows: new Error('socket hang up') }, { sendReturns: '{"error":"x"}' }]) {
    const client = recordingClient(GPU);
    const { r, stamps, spends, sends } = await extendWith(client, over);
    assert.equal(r.code, 'EXTEND_PAY_AMBIGUOUS');
    assert.equal(r.txid, null);
    assert.equal(stamps[0].txid, null);
    assert.equal(stamps[0].ambiguous, true);
    assert.equal(spends.length, 1);
    assert.equal(client.calls.length, 0);
    assert.equal(sends(), 1);
  }
});

test('item 20: a pre-broadcast failure leaves no stamp and no ledger line', async () => {
  const client = recordingClient(GPU);
  const { r, stamps, spends } = await extendWith(client, { sendThrows: new Error('Insufficient funds') });
  assert.equal(r.code, 'EXTEND_FAILED');
  assert.equal(stamps.length, 0);
  assert.equal(spends.length, 0);
});
