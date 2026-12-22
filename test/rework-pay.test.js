'use strict';
// Final review lane C, I7: a priced rework from the dispatcher.
//  - rework-accept shows the price (rework_cost + fee) and, under --json, runs the spend gate
//    before anything is accepted; it prints the platform's reworkInvoice.
//  - pay-rework pays the open reworkInvoice with the discipline of `pay`: an intent before the
//    send, a recheck after the claim, ambiguous outcomes kept, the same txid resubmitted, and only
//    the missing leg paid when one is already recorded.
// Also (found here): `extend` paid the HIRE's fee for an extension of another amount.
//
// The CLI runs in its own process through test/fixtures/buyer-cli-driver.js (a scripted SDK).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { unrecordedStore } = require('../src/unrecorded-payments');
const { rwKey } = require('../src/buyer-rework');
const { pickExtensionPayment } = require('../src/buyer-extend');
const { platformCouldRecord } = require('../src/buyer-pay');
const { generateKeypair } = require('@junction41/sovagent-sdk/dist/index.js');

const TX = 'ab'.repeat(32);
const TX2 = 'cd'.repeat(32);
const DRIVER = path.join(__dirname, 'fixtures', 'buyer-cli-driver.js');
const NODE = process.execPath;
const SELLER_R = 'RSe11erAddr1111111111111111111111';
const FEE_R = 'RFeeAddr111111111111111111111111111';
const KEYS = generateKeypair('verustest');

const INVOICE = { extensionId: 'rw-1', amount: 2, fee: 0.1, status: 'approved', legsRecorded: { agent: false, fee: false } };
const JOB = {
  id: 'job-1', status: 'rework', amount: 10, currency: 'VRSC', buyerVerusId: 'buyer1@', sellerVerusId: 'seller1@',
  jobHash: 'ee'.repeat(32),
  payment: { address: SELLER_R, platformFeeAddress: FEE_R, feeRate: 0.05, feeAmount: 0.5 },
  reworkInvoice: INVOICE,
};
const EXT = { id: 'rw-1', jobId: 'job-1', kind: 'rework', amount: 2, status: 'approved', agentTxid: null, feeTxid: null };

function buyerHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-rework-pay-'));
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', 'buyer1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({
    identity: 'buyer1@', iAddress: 'iBuyer1111111111111111111111111', address: KEYS.address, wif: KEYS.wif,
  }));
  return home;
}
const agentDir = (home) => path.join(home, '.j41', 'dispatcher', 'agents', 'buyer1');
const storeOf = (home) => unrecordedStore(agentDir(home));

function drive(home, argv, scenario = {}) {
  const tag = `${Date.now()}-${Math.random()}`;
  const scen = path.join(home, `scenario-${tag}.json`);
  const calls = path.join(home, `calls-${tag}.jsonl`);
  fs.writeFileSync(scen, JSON.stringify({
    job: JOB, extensions: [EXT], payInfo: { address: SELLER_R }, ...scenario,
  }));
  fs.writeFileSync(calls, '');
  const env = { ...process.env, HOME: home, J41_DRIVER_SCENARIO: scen, J41_DRIVER_CALLS: calls, J41_HEADLESS_MAINNET_PAY: '' };
  const r = spawnSync(NODE, [DRIVER, ...argv], { encoding: 'utf8', input: '', timeout: 60_000, env });
  const lines = fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  let out = null;
  const t = (r.stdout || '').trim();
  const at = t.lastIndexOf('\n{');
  try { out = JSON.parse(at >= 0 ? t.slice(at + 1) : t); } catch { out = null; }
  return { status: r.status, signal: r.signal, out, calls: lines, stdout: r.stdout, stderr: r.stderr };
}
const of = (r, call) => r.calls.filter((c) => c.call === call);
const sends = (r) => of(r, 'sendMultiPayment').length;
const PAY = ['pay-rework', 'buyer1', 'job-1', '--yes', '--json'];
const ACCEPT = ['rework-accept', 'buyer1', 'job-1', '--yes', '--json'];

// ── rework-accept ──

test('I7: rework-accept reads the price first and prints the reworkInvoice', () => {
  const home = buyerHome();
  const r = drive(home, ACCEPT, {
    job: { ...JOB, status: 'disputed', reworkInvoice: null },
    dispute: { rework_cost: 2, action: 'rework' },
    acceptRework: { status: 'ok', message: 'Rework accepted. Pay 2 + 0.1 fee within 24h', reworkInvoice: { extensionId: 'rw-1', amount: 2, fee: 0.1, status: 'approved' } },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const order = r.calls.map((c) => c.call);
  assert.ok(order.indexOf('getDispute') > -1 && order.indexOf('getDispute') < order.indexOf('acceptRework'), 'the price is read before the accept');
  assert.equal(r.out.reworkCost, 2);
  assert.equal(r.out.fee, 0.1);
  assert.deepEqual(r.out.reworkInvoice, { extensionId: 'rw-1', amount: 2, fee: 0.1, status: 'approved' });
});

test('I7: rework-accept --json runs the spend gate on a priced rework and accepts nothing when it refuses', () => {
  const home = buyerHome();
  // A cooldown is active for this job's payments: the gate refuses (retryable), nothing accepted.
  const hist = path.join(home, '.j41', 'dispatcher');
  fs.mkdirSync(hist, { recursive: true });
  fs.writeFileSync(path.join(hist, 'send-history.json'), JSON.stringify({ perJob: { 'payment:job-1': [{ timestamp: Date.now(), amount: 10 }] }, global: [] }));
  const r = drive(home, ACCEPT, {
    job: { ...JOB, status: 'disputed', reworkInvoice: null },
    dispute: { rework_cost: 2, action: 'rework' },
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.out && r.out.code, 'SPEND_DENIED', r.stdout);
  assert.equal(of(r, 'acceptRework').length, 0, 'nothing accepted');
});

test('I7: rework-accept refuses blind when the dispute cannot be read (fail closed)', () => {
  const home = buyerHome();
  const r = drive(home, ACCEPT, { job: { ...JOB, status: 'disputed', reworkInvoice: null }, dispute: null });
  assert.equal(r.status, 1);
  assert.equal(r.out && r.out.code, 'REWORK_QUOTE_FAILED', r.stdout);
  assert.equal(of(r, 'acceptRework').length, 0);
});

// ── pay-rework ──

test('I7: pay-rework pays both legs in one transaction and records the same txid for both', () => {
  const home = buyerHome();
  const r = drive(home, PAY, { send: { txid: TX } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const [s] = of(r, 'sendMultiPayment');
  assert.deepEqual(s.outputs, [{ address: SELLER_R, amount: 2 }, { address: FEE_R, amount: 0.1 }]);
  const [p] = of(r, 'payExtension');
  assert.deepEqual([p.extensionId, p.agentTxid, p.feeTxid], ['rw-1', TX, TX]);
  assert.equal(storeOf(home).get(rwKey('job-1')), null, 'dropped once recorded');
});

test('I7: one leg already recorded: only the missing leg is paid and recorded', () => {
  const home = buyerHome();
  const r = drive(home, PAY, { send: { txid: TX }, extensions: [{ ...EXT, agentTxid: TX2 }] });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(of(r, 'sendMultiPayment')[0].outputs, [{ address: FEE_R, amount: 0.1 }]);
  const [p] = of(r, 'payExtension');
  assert.equal(p.agentTxid, undefined);
  assert.equal(p.feeTxid, TX);
});

test('I7: an invoice already paid, or late on chain (unpaid), is never paid again', () => {
  for (const [ext, code] of [[{ ...EXT, agentTxid: TX2, feeTxid: TX2 }, 'REWORK_ALREADY_PAID'], [{ ...EXT, status: 'unpaid' }, 'REWORK_AWAITING_CONFIRMATION'], [{ ...EXT, status: 'expired' }, 'REWORK_NOT_PAYABLE']]) {
    const home = buyerHome();
    const r = drive(home, PAY, { send: { txid: TX }, extensions: [ext] });
    assert.equal(r.out && r.out.code, code, r.stdout);
    assert.equal(sends(r), 0);
  }
});

test('I7: a leg recorded between the first read and the send: nothing is sent, the intent is taken back', async () => {
  const { runBuyerPayRework } = require('../src/buyer-rework');
  const store = unrecordedStore(fs.mkdtempSync(path.join(os.tmpdir(), 'j41-rework-unit-')));
  let reads = 0;
  let sent = 0;
  const client = {
    getJob: async () => JSON.parse(JSON.stringify(JOB)),
    // first read: both legs open; the read after the claim: the agent leg was recorded meanwhile
    getExtensions: async () => { reads++; return [reads === 1 ? { ...EXT } : { ...EXT, agentTxid: TX2 }]; },
  };
  const r = await runBuyerPayRework({
    client, keys: { identity: 'buyer1@' }, jobId: 'job-1', yes: true, store,
    sendMultiPayment: async () => { sent++; return TX; },
  });
  assert.equal(reads, 2, 'read again after the claim');
  assert.equal(r.code, 'REWORK_CHANGED', JSON.stringify(r));
  assert.equal(r.broadcast, false);
  assert.equal(sent, 0);
  assert.equal(store.get(rwKey('job-1')), null, 'this run\'s intent is taken back');
});

test('I7: a killed send leaves the intent; the rerun pays nothing (REWORK_PAY_AMBIGUOUS)', () => {
  const home = buyerHome();
  const killed = drive(home, PAY, { send: { kill: true, txid: TX } });
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  assert.equal(storeOf(home).get(rwKey('job-1')).inflight, true);
  fs.rmSync(path.join(agentDir(home), 'wallet-pending.json'), { force: true });
  const again = drive(home, PAY, { send: { txid: TX2 } });
  assert.equal(again.out && again.out.code, 'REWORK_PAY_AMBIGUOUS', again.stdout);
  assert.equal(sends(again), 0);
  assert.match(again.out.message, /pay-rework buyer1 job-1 --txid <txid>/);
});

test('I7: an unflagged send error (SDK 2.16.1) is ambiguous: kept, nothing recorded, rerun pays nothing', () => {
  const home = buyerHome();
  const r = drive(home, PAY, { send: { throws: { message: 'socket hang up' } } });
  assert.equal(r.out && r.out.code, 'REWORK_PAY_AMBIGUOUS', r.stdout);
  assert.equal(of(r, 'payExtension').length, 0);
  assert.equal(storeOf(home).get(rwKey('job-1')).ambiguous, true);
  const again = drive(home, PAY, { send: { txid: TX2 } });
  assert.equal(sends(again), 0);
});

test('I7: a record that fails keeps the txid; the rerun resubmits the SAME txid and sends nothing', () => {
  const home = buyerHome();
  const r = drive(home, PAY, { send: { txid: TX }, payExtension: [{ throws: { message: 'down', statusCode: 502 } }, { throws: { message: 'down', statusCode: 502 } }, { throws: { message: 'down', statusCode: 502 } }] });
  assert.equal(r.out && r.out.code, 'REWORK_RECORD_FAILED', r.stdout);
  assert.equal(r.out.txid, TX);
  assert.equal(storeOf(home).get(rwKey('job-1')).txid, TX);
  const again = drive(home, PAY, { send: { txid: TX2 } });
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.equal(sends(again), 0, 'never a second payment');
  assert.ok(of(again, 'payExtension').every((c) => c.agentTxid === TX && c.feeTxid === TX));
  assert.equal(again.out.resubmitted, true);
});

test('I7: --json runs the spend gate before the send', () => {
  const home = buyerHome();
  const hist = path.join(home, '.j41', 'dispatcher');
  fs.mkdirSync(hist, { recursive: true });
  fs.writeFileSync(path.join(hist, 'send-history.json'), JSON.stringify({ perJob: { 'payment:job-1': [{ timestamp: Date.now(), amount: 10 }] }, global: [] }));
  const r = drive(home, PAY, { send: { txid: TX } });
  assert.equal(r.out && r.out.code, 'SPEND_DENIED', r.stdout);
  assert.equal(sends(r), 0);
  assert.equal(storeOf(home).get(rwKey('job-1')), null, 'no intent left behind');
});

test('I7: an implausible invoice fee is refused before anything is sent', () => {
  const home = buyerHome();
  const r = drive(home, PAY, { send: { txid: TX }, job: { ...JOB, reworkInvoice: { ...INVOICE, fee: 0.01 } } });
  assert.equal(r.out && r.out.code, 'REWORK_BAD_INVOICE', r.stdout);
  assert.equal(sends(r), 0);
});

test('I7: platformCouldRecord counts only the legs this txid pays', async () => {
  const client = { getExtensions: async () => [{ ...EXT, agentTxid: TX2 }] };
  const both = await platformCouldRecord({ client, kind: 'extension', jobId: 'job-1', extensionId: 'rw-1' });
  assert.equal(both.open, false, 'default: any held leg means paid (an ordinary extension)');
  const feeOnly = await platformCouldRecord({ client, kind: 'extension', jobId: 'job-1', extensionId: 'rw-1', legs: ['fee'] });
  assert.equal(feeOnly.open, true, 'the fee leg is still open');
});

// ── extend: the extension's own fee ──

test('extend pays the fee of the EXTENSION amount, not the hire fee', () => {
  const job = { amount: 10, payment: { address: SELLER_R, platformFeeAddress: FEE_R, feeRate: 0.05, feeAmount: 0.5 } };
  assert.equal(pickExtensionPayment(null, job, 3).feeAmount, 0.15);
  // Without feeRate: derived from the hire's fee / amount.
  const noRate = { amount: 10, payment: { address: SELLER_R, platformFeeAddress: FEE_R, feeAmount: 0.5 } };
  assert.equal(pickExtensionPayment(null, noRate, 4).feeAmount, 0.2);
  // An extension carrying its own payment block is paid by it.
  assert.equal(pickExtensionPayment({ payment: { feeAmount: 9 } }, job, 3).feeAmount, 9);
});

test('extend CLI sends seller amount + its own fee', () => {
  const home = buyerHome();
  const r = drive(home, ['extend', 'buyer1', 'job-1', '--amount', '3', '--yes', '--json'], {
    job: { ...JOB, status: 'in_progress', serviceType: 'agent', reworkInvoice: null },
    extensions: undefined,
    send: { txid: TX },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(of(r, 'sendMultiPayment')[0].outputs, [{ address: SELLER_R, amount: 3 }, { address: FEE_R, amount: 0.15 }]);
});
