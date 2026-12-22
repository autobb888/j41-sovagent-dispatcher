'use strict';
// Item 18 (Task 5b): a buyer's job payment, from the broadcast to the platform's record of it.
//
// The bugs: recordPaymentCombined was tried once, so a lost answer left a paid job unpaid on the
// platform and the next `pay` paid it again; the spend-ledger line came after that record, so a
// failed record left the spend out of the ledger (and out of the per-job cap that stops a second
// autonomous payment); and a send that threw was taken as "nothing left".
//
// Errors of the next SDK are faked here (err.broadcastAmbiguous, err.txid): the dispatcher pins
// 2.16.1, which has neither, and both shapes must work.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { payJobAndRecord, recordPayment } = require('../src/buyer-pay');
const { sendFailure, submitSameTxid } = require('../src/money-outcome');
const { unrecordedStore } = require('../src/unrecorded-payments');

/** A fresh unrecorded-payments store (fix round 1: payJobAndRecord writes its intent there). */
const freshStore = () => unrecordedStore(fs.mkdtempSync(path.join(os.tmpdir(), 'j41-unrec-')));

const TX = 'ab'.repeat(32);
const TX2 = 'cd'.repeat(32);
const noSleep = async () => {};

function httpError(statusCode, code, message = code) {
  return Object.assign(new Error(message), { statusCode, code });
}

function fakeClient({ record = [], landsOn = [] } = {}) {
  const calls = [];
  let recorded = null;
  const plan = record.slice();
  return {
    calls,
    async recordPaymentCombined(jobId, txid) {
      calls.push({ call: 'record', jobId, txid });
      const step = plan.length ? plan.shift() : 'ok';
      if (step === 'ok') { recorded = txid; return {}; }
      if (landsOn.includes(calls.filter((c) => c.call === 'record').length)) recorded = txid;
      throw step;
    },
    async getJob(id) { calls.push({ call: 'getJob', id }); return { id, payment: recorded ? { txid: recorded } : {} }; },
  };
}

function run(over = {}) {
  const stamps = [];
  const spends = [];
  const sends = [];
  const recorded = [];
  const client = over.client || fakeClient();
  const store = over.store || freshStore();
  const p = payJobAndRecord({
    client,
    store,
    jobId: 'job-1',
    outputs: [{ address: 'RSeller', amount: 1 }],
    amount: 1,
    toAddress: 'RSeller',
    send: async (o) => { sends.push(o); if (over.sendThrows) throw over.sendThrows; return over.sendReturns !== undefined ? over.sendReturns : TX; },
    savePending: (s) => stamps.push(s),
    recordSpend: (l) => spends.push(l),
    onRecorded: (r) => recorded.push(r),
    now: () => 1000,
    sleep: noSleep,
  });
  return p.then((out) => ({ out, stamps, spends, sends, recorded, client, store }));
}

// ── the record ──

test('a record whose answer was lost is confirmed with getJob, not sent twice', async () => {
  const client = fakeClient({ record: [httpError(503, 'BAD_GATEWAY')], landsOn: [1] });
  const r = await run({ client });
  assert.equal(r.out.ok, true);
  assert.deepEqual(client.calls.filter((c) => c.call === 'record').map((c) => c.txid), [TX]);
  assert.equal(r.sends.length, 1);
  assert.equal(r.recorded.length, 1, 'the unrecorded entry is dropped once the platform has it');
});

test('a transient record failure is retried with the SAME txid', async () => {
  const client = fakeClient({ record: [httpError(503, 'X'), httpError(429, 'RATE')] });
  const r = await run({ client });
  assert.equal(r.out.ok, true);
  assert.deepEqual(client.calls.filter((c) => c.call === 'record').map((c) => c.txid), [TX, TX, TX]);
  assert.equal(r.sends.length, 1, 'never a second payment');
});

test('TX_NOT_FOUND (the platform cannot see it yet) is retried; a 409 is not retried in this run', async () => {
  const c1 = fakeClient({ record: [httpError(400, 'TX_NOT_FOUND'), 'ok'] });
  assert.equal((await run({ client: c1 })).out.ok, true);
  assert.equal(c1.calls.filter((c) => c.call === 'record').length, 2);

  const c2 = fakeClient({ record: [httpError(409, 'PAYMENT_ALREADY_RECORDED')] });
  const r2 = await run({ client: c2 });
  assert.equal(r2.out.ok, false);
  // Fix round 3, N-R2-1: PAYMENT_ALREADY_RECORDED with no payment on the job (a lost status CAS)
  // is "not yet": kept, resubmitted by a rerun, never refused (round 2 said PAY_REFUSED).
  assert.equal(r2.out.code, 'PAY_RECORD_FAILED');
  assert.equal(r2.out.txid, TX);
  assert.equal(r2.out.retryable, true);
  assert.equal(r2.out.later, true);
  assert.equal(c2.calls.filter((c) => c.call === 'record').length, 1, 'a 409 is the platform\'s answer: no retry');
  assert.equal(r2.recorded.length, 0, 'still unrecorded');
});

test('the spend reaches the ledger even when the record fails for good', async () => {
  const client = fakeClient({ record: [httpError(500, 'E'), httpError(500, 'E'), httpError(500, 'E')] });
  const r = await run({ client });
  assert.equal(r.out.code, 'PAY_RECORD_FAILED');
  assert.equal(r.out.retryable, true);
  assert.deepEqual(r.spends, [{ kind: 'payment', jobId: 'job-1', toAddress: 'RSeller', amount: 1, txid: TX }]);
  assert.deepEqual(r.stamps, [{ txid: TX, at: 1000, kind: 'hire-pay', amount: 1, jobId: 'job-1' }]);
});

// ── the send ──

test('next SDK: an ambiguous broadcast with err.txid is stamped, ledgered and recorded by that txid', async () => {
  const err = Object.assign(new Error('Broadcast outcome unknown: socket hang up'), {
    code: 'NETWORK_ERROR', statusCode: 0, broadcastAmbiguous: true, txid: TX2,
  });
  const r = await run({ sendThrows: err });
  assert.equal(r.out.ok, true);
  assert.equal(r.out.txid, TX2);
  assert.equal(r.out.ambiguous, true);
  assert.equal(r.stamps[0].txid, TX2);
  assert.equal(r.stamps[0].ambiguous, true);
  assert.equal(r.spends[0].txid, TX2);
  assert.deepEqual(r.client.calls.filter((c) => c.call === 'record').map((c) => c.txid), [TX2]);
});

test('next SDK: BROADCAST_RESPONSE_INVALID (a 2xx without a txid) is ambiguous, recorded by err.txid', async () => {
  const err = Object.assign(new Error('Broadcast answered 2xx without a valid txid'), {
    code: 'BROADCAST_RESPONSE_INVALID', statusCode: 200, broadcastAmbiguous: true, txid: TX2,
  });
  const r = await run({ sendThrows: err });
  assert.equal(r.out.ok, true);
  assert.equal(r.out.txid, TX2);
});

test('2.16.1: a send that throws without the new fields may have left: stamped, never paid again', async () => {
  const r = await run({ sendThrows: new Error('Request to POST /v1/tx/broadcast timed out after 30000ms') });
  assert.equal(r.out.ok, false);
  assert.equal(r.out.code, 'PAY_AMBIGUOUS');
  assert.equal(r.out.txid, null);
  assert.deepEqual(r.stamps, [{ txid: null, at: 1000, kind: 'hire-pay', amount: 1, jobId: 'job-1', ambiguous: true }]);
  assert.equal(r.spends.length, 1, 'counted against the job, so the spend gate refuses a second payment');
  // Fix round 2, I6 (iii): the one getJob is the re-read before the send.
  assert.deepEqual(r.client.calls.map((c) => c.call), ['getJob'], 'nothing to record without a txid');
});

test('2.16.1: a 2xx body without a txid (sendMultiPayment returns JSON) is not recorded as a txid', async () => {
  const r = await run({ sendReturns: JSON.stringify({ error: 'weird' }) });
  assert.equal(r.out.code, 'PAY_AMBIGUOUS');
  assert.equal(r.stamps[0].txid, null);
  assert.deepEqual(r.client.calls.map((c) => c.call), ['getJob'], 'only the re-read before the send');
});

test('a failure from before the broadcast leaves nothing behind', async () => {
  const r = await run({ sendThrows: new Error('Insufficient funds: need 1.0001, have 0.2') });
  assert.equal(r.out.code, 'PAY_FAILED');
  assert.equal(r.out.broadcast, false);
  assert.equal(r.stamps.length, 0);
  assert.equal(r.spends.length, 0);
});

test('sendFailure: the flag decides, then the pre-broadcast words, else ambiguous', () => {
  assert.deepEqual(sendFailure({ broadcastAmbiguous: true, txid: TX }), { ambiguous: true, txid: TX });
  assert.deepEqual(sendFailure({ broadcastAmbiguous: true, txid: 'nothex' }), { ambiguous: true, txid: null });
  assert.deepEqual(sendFailure(new Error('No spendable UTXOs')), { ambiguous: false, txid: null });
  assert.deepEqual(sendFailure(new Error('ECONNRESET')), { ambiguous: true, txid: null });
});

test('submitSameTxid stops at the attempt limit and reports the last error', async () => {
  let n = 0;
  const out = await submitSameTxid({ submit: async () => { n += 1; throw httpError(502, 'E'); }, attempts: 3, sleep: noSleep });
  assert.equal(n, 3);
  assert.equal(out.ok, false);
  assert.equal(out.retryable, true);
});

test('recordPayment confirms with getJob only for the SAME txid', async () => {
  const client = {
    async recordPaymentCombined() { throw httpError(409, 'PAYMENT_ALREADY_RECORDED'); },
    async getJob(id) { return { id, payment: { txid: TX2 } }; },
  };
  const out = await recordPayment({ client, jobId: 'j', txid: TX, sleep: noSleep });
  assert.equal(out.ok, false, 'another txid recorded on the job is not this payment');
});

// ── the CLI, through commander (test/fixtures/buyer-cli-driver.js) ──

const DRIVER = path.join(__dirname, 'fixtures', 'buyer-cli-driver.js');
const NODE = process.execPath;

function buyerHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-buyer-pay-'));
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', 'buyer1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({
    identity: 'buyer1@', iAddress: 'iBuyer1111111111111111111111111', address: 'RBuyer1111111111111111111111111', wif: 'not-a-real-wif',
  }));
  return home;
}

const SELLER_R = 'RSe11erAddr1111111111111111111111';
const JOB = {
  id: 'job-1', status: 'requested', amount: 1, buyerVerusId: 'buyer1@', sellerVerusId: 'seller1@',
  payment: { address: SELLER_R },
};

function drive(home, argv, scenario) {
  const scen = path.join(home, `scenario-${Date.now()}-${Math.random()}.json`);
  const calls = path.join(home, `calls-${Date.now()}-${Math.random()}.jsonl`);
  fs.writeFileSync(scen, JSON.stringify({ job: JOB, payInfo: { address: SELLER_R }, ...scenario }));
  fs.writeFileSync(calls, '');
  const r = spawnSync(NODE, [DRIVER, ...argv], {
    encoding: 'utf8',
    input: '',
    timeout: 60_000,
    env: { ...process.env, HOME: home, J41_DRIVER_SCENARIO: scen, J41_DRIVER_CALLS: calls, J41_HEADLESS_MAINNET_PAY: '' },
  });
  const lines = fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  let out = null;
  const t = (r.stdout || '').trim();
  const at = t.lastIndexOf('\n{');
  try { out = JSON.parse(at >= 0 ? t.slice(at + 1) : t); } catch { out = null; }
  return { status: r.status, out, calls: lines, stdout: r.stdout, stderr: r.stderr };
}

const ledgerLines = (home) => {
  const p = path.join(home, '.j41', 'dispatcher', 'spend-ledger.jsonl');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};
const unrecordedFile = (home) => path.join(home, '.j41', 'dispatcher', 'agents', 'buyer1', 'unrecorded-payments.json');
const walletPendingFile = (home) => path.join(home, '.j41', 'dispatcher', 'agents', 'buyer1', 'wallet-pending.json');

test('pay --json: a record that keeps failing is retried with one txid, ledgered, and kept for resubmission', () => {
  const home = buyerHome();
  const r = drive(home, ['pay', 'buyer1', 'job-1', '--yes', '--json'], {
    send: { txid: TX },
    record: [{ throws: { message: 'bad gateway', statusCode: 502 } }, { throws: { message: 'bad gateway', statusCode: 502 } }, { throws: { message: 'bad gateway', statusCode: 502 } }],
  });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.out && r.out.code, 'PAY_RECORD_FAILED', r.stdout);
  assert.equal(r.out.txid, TX);
  assert.equal(r.calls.filter((c) => c.call === 'sendMultiPayment').length, 1);
  assert.deepEqual(r.calls.filter((c) => c.call === 'recordPaymentCombined').map((c) => c.txid), [TX, TX, TX]);
  const outcome = ledgerLines(home).filter((l) => l.event === 'broadcast_outcome');
  assert.equal(outcome.length, 1, '--json mode must still ledger the spend');
  assert.equal(outcome[0].txid, TX);
  assert.equal(JSON.parse(fs.readFileSync(unrecordedFile(home), 'utf8'))['job-1'].txid, TX);
});

test('pay again resubmits the unrecorded txid and pays nothing, even after wallet-pending is gone', () => {
  const home = buyerHome();
  const first = drive(home, ['pay', 'buyer1', 'job-1', '--yes', '--json'], {
    send: { txid: TX },
    record: [{ throws: { message: 'x', statusCode: 409, code: 'TXID_ALREADY_USED' } }],
  });
  assert.equal(first.out && first.out.code, 'PAY_REFUSED', first.stdout); // fix round 2, N1 (c): kept, as refused
  // The stamp is unlinked once the tx confirms (resolveWalletPending) or overwritten by the next spend.
  fs.rmSync(walletPendingFile(home), { force: true });

  const again = drive(home, ['pay', 'buyer1', 'job-1', '--yes', '--json'], { send: { txid: TX2 }, record: ['ok'] });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.out && again.out.resubmitted, true, again.stdout);
  assert.equal(again.out.txid, TX);
  assert.equal(again.calls.filter((c) => c.call === 'sendMultiPayment').length, 0, 'never a second payment');
  assert.deepEqual(again.calls.filter((c) => c.call === 'recordPaymentCombined').map((c) => c.txid), [TX]);
  assert.equal(JSON.parse(fs.readFileSync(unrecordedFile(home), 'utf8'))['job-1'], undefined, 'dropped once recorded');
});

test('pay after an ambiguous send with no txid refuses instead of paying again', () => {
  const home = buyerHome();
  const first = drive(home, ['pay', 'buyer1', 'job-1', '--yes', '--json'], {
    send: { throws: { message: 'Request to POST /v1/tx/broadcast timed out after 30000ms', code: 'TIMEOUT', statusCode: 408 } },
  });
  assert.equal(first.out && first.out.code, 'PAY_AMBIGUOUS', first.stdout);
  fs.rmSync(walletPendingFile(home), { force: true });
  const again = drive(home, ['pay', 'buyer1', 'job-1', '--yes', '--json'], { send: { txid: TX2 } });
  assert.equal(again.out && again.out.code, 'PAY_AMBIGUOUS', again.stdout);
  assert.equal(again.calls.filter((c) => c.call === 'sendMultiPayment').length, 0);
});

test('hire --pay --json: next-SDK ambiguous send is recorded by err.txid and ledgered', () => {
  const home = buyerHome();
  const r = drive(home, ['hire', 'buyer1', 'seller1@', '--amount', '1', '--service', 'svc-1', '--pay', '--yes', '--json', '--description', 'x'], {
    listing: { id: 'seller1@', kind: 'agent' },
    service: { id: 'svc-1', serviceType: 'labour', price: 1, currency: 'VRSCTEST', sellerVerusId: 'seller1@' },
    send: { throws: { message: 'Broadcast outcome unknown: socket hang up', code: 'NETWORK_ERROR', statusCode: 0, broadcastAmbiguous: true, txid: TX2 } },
    record: [{ throws: { message: 'gateway timeout', statusCode: 504 } }, 'ok'],
  });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.equal(r.out && r.out.txid, TX2, r.stdout);
  assert.deepEqual(r.calls.filter((c) => c.call === 'recordPaymentCombined').map((c) => c.txid), [TX2, TX2]);
  const outcome = ledgerLines(home).filter((l) => l.event === 'broadcast_outcome');
  assert.equal(outcome.length, 1);
  assert.equal(outcome[0].txid, TX2);
});

test('pay never resubmits another job\'s stamp as this job\'s payment', () => {
  const home = buyerHome();
  // An old stamp (past the 30-minute backstop) from a payment for a different job.
  fs.writeFileSync(walletPendingFile(home), JSON.stringify({
    txid: TX2, at: Date.now() - 2 * 3600_000, kind: 'hire-pay', amount: 1, jobId: 'job-OTHER',
  }));
  const r = drive(home, ['pay', 'buyer1', 'job-1', '--yes', '--json'], { send: { txid: TX }, record: ['ok'] });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.equal(r.out && r.out.txid, TX);
  assert.equal(r.calls.filter((c) => c.call === 'sendMultiPayment').length, 1);
  assert.deepEqual(r.calls.filter((c) => c.call === 'recordPaymentCombined').map((c) => c.txid), [TX]);
});

test('an unreadable unrecorded-payments.json refuses the payment (it may name this job)', () => {
  const home = buyerHome();
  fs.writeFileSync(unrecordedFile(home), '{not json');
  const r = drive(home, ['pay', 'buyer1', 'job-1', '--yes', '--json'], { send: { txid: TX } });
  assert.equal(r.status, 1);
  assert.equal(r.out && r.out.code, 'PAY_PENDING', r.stdout);
  assert.equal(r.calls.filter((c) => c.call === 'sendMultiPayment').length, 0);
});

test('unrecordedStore: only a missing file is empty; any other read failure throws', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-unrec-'));
  const store = unrecordedStore(dir);
  assert.deepEqual(store.load(), {});
  assert.equal(store.begin('job-a', { kind: 'hire-pay' }).ok, true);
  store.update('job-a', { txid: TX });
  assert.equal(store.get('job-a').txid, TX);
  store.drop('job-a');
  assert.equal(store.get('job-a'), null);
  fs.rmSync(store.file);
  fs.mkdirSync(store.file); // EISDIR: the file exists and cannot be read
  assert.throws(() => store.load());
});

test('extend --json: an unrecorded extension payment reports its txid (item 20)', () => {
  const home = buyerHome();
  const r = drive(home, ['extend', 'buyer1', 'job-1', '--amount', '1', '--yes', '--json'], {
    job: { ...JOB, status: 'in_progress', serviceType: 'agent' },
    send: { txid: TX },
    payExtension: [{ throws: { message: 'used', statusCode: 409, code: 'TXID_ALREADY_USED' } }],
  });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.out && r.out.code, 'EXTEND_REFUSED', r.stdout); // fix round 2, N1 (c)
  assert.equal(r.out.txid, TX);
  assert.equal(r.out.retryable, false);
  assert.equal(r.calls.filter((c) => c.call === 'sendMultiPayment').length, 1);
  const outcome = ledgerLines(home).filter((l) => l.event === 'broadcast_outcome');
  assert.equal(outcome.length, 1, 'the extension spend is ledgered in --json mode');
  assert.equal(outcome[0].txid, TX);
});
