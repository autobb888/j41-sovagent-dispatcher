'use strict';
// Money fix round 1, buyer side: a buyer payment can never be sent twice.
//
// I5  the intent goes on file BEFORE the send (src/unrecorded-payments.js): a kill mid-send leaves
//     it, so a rerun refuses; two concurrent payments of one job make one send.
// I6  `pay` re-pay paths: --force only replaces an entry with no txid (i); an unreadable store or an
//     aside copy refuses (ii); a job the platform holds a txid for is never paid again (iv).
// I7  an extension payment whose record failed is resubmitted by `extend` (no new extension, no
//     send); the spend ledger line is written in every mode; retryable is true only when a rerun helps.
// I3  "record it once it confirms" (UNCONFIRMED_CAP_EXCEEDED, PAYMENT_NEEDS_CONFIRMATION) keeps
//     the entry and is retryable; the next run resubmits the same txid.
// I4  a local write that fails after the send still records on the platform and reports the txid.
// M4a an SDK exporting BROADCAST_OUTCOME_FLAGGED: an unflagged send error is definite.
// M4b `pay --txid` / `extend --txid` record a txid found in the wallet and send nothing.
// M4c EXTEND_PAY_AMBIGUOUS blocks every later extension payment of the job until resolved.
//
// The CLI runs in its own process through test/fixtures/buyer-cli-driver.js (a scripted SDK).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const { payJobAndRecord } = require('../src/buyer-pay');
const { sendFailure } = require('../src/money-outcome');
const { unrecordedStore } = require('../src/unrecorded-payments');

const TX = 'ab'.repeat(32);
const TX2 = 'cd'.repeat(32);
const DRIVER = path.join(__dirname, 'fixtures', 'buyer-cli-driver.js');
const RACER = path.join(__dirname, 'fixtures', 'unrecorded-begin-racer.js');
const NODE = process.execPath;
const SELLER_R = 'RSe11erAddr1111111111111111111111';
const JOB = {
  id: 'job-1', status: 'requested', amount: 1, buyerVerusId: 'buyer1@', sellerVerusId: 'seller1@',
  payment: { address: SELLER_R },
};

function buyerHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-buyer-intent-'));
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', 'buyer1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({
    identity: 'buyer1@', iAddress: 'iBuyer1111111111111111111111111', address: 'RBuyer1111111111111111111111111', wif: 'not-a-real-wif',
  }));
  return home;
}
const agentDir = (home) => path.join(home, '.j41', 'dispatcher', 'agents', 'buyer1');
const storeOf = (home) => unrecordedStore(agentDir(home));
const walletPendingFile = (home) => path.join(agentDir(home), 'wallet-pending.json');

function prepare(home, scenario) {
  const tag = `${Date.now()}-${Math.random()}`;
  const scen = path.join(home, `scenario-${tag}.json`);
  const calls = path.join(home, `calls-${tag}.jsonl`);
  fs.writeFileSync(scen, JSON.stringify({ job: JOB, payInfo: { address: SELLER_R }, ...scenario }));
  fs.writeFileSync(calls, '');
  const env = { ...process.env, HOME: home, J41_DRIVER_SCENARIO: scen, J41_DRIVER_CALLS: calls, J41_HEADLESS_MAINNET_PAY: '' };
  return { env, calls };
}
function parse(r, calls) {
  const lines = fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  let out = null;
  const t = (r.stdout || '').trim();
  const at = t.lastIndexOf('\n{');
  try { out = JSON.parse(at >= 0 ? t.slice(at + 1) : t); } catch { out = null; }
  return { status: r.status, signal: r.signal, out, calls: lines, stdout: r.stdout, stderr: r.stderr };
}
function drive(home, argv, scenario = {}) {
  const { env, calls } = prepare(home, scenario);
  const r = spawnSync(NODE, [DRIVER, ...argv], { encoding: 'utf8', input: '', timeout: 60_000, env });
  return parse(r, calls);
}
function driveAsync(home, argv, scenario = {}) {
  const { env, calls } = prepare(home, scenario);
  const child = spawn(NODE, [DRIVER, ...argv], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const done = new Promise((resolve) => child.on('close', (status, signal) => resolve(parse({ status, signal, stdout, stderr }, calls))));
  return { done, calls };
}
const sends = (r) => r.calls.filter((c) => c.call === 'sendMultiPayment').length;
const of = (r, call) => r.calls.filter((c) => c.call === call);
const PAY = ['pay', 'buyer1', 'job-1', '--yes', '--json'];
const EXT_JOB = { ...JOB, status: 'in_progress', serviceType: 'agent' };
const EXTEND = ['extend', 'buyer1', 'job-1', '--amount', '1', '--yes', '--json'];

// ── I5 ──

test('I5: pay killed mid-send leaves its intent; the rerun pays nothing (PAY_AMBIGUOUS)', () => {
  const home = buyerHome();
  const killed = drive(home, PAY, { send: { kill: true, txid: TX } });
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  assert.equal(sends(killed), 1);
  const intent = storeOf(home).get('job-1');
  assert.equal(intent.txid, null);
  assert.equal(intent.inflight, true);
  fs.rmSync(walletPendingFile(home), { force: true });

  const again = drive(home, PAY, { send: { txid: TX2 } });
  assert.equal(again.status, 1);
  assert.equal(again.out && again.out.code, 'PAY_AMBIGUOUS', again.stdout);
  assert.match(again.out.message, /--txid <txid>/, 'M4b: says how to record a txid found in the wallet');
  assert.equal(sends(again), 0, 'never a second payment');
});

test('I5: hire --pay killed mid-send: `pay` for that job refuses', () => {
  const home = buyerHome();
  const hire = ['hire', 'buyer1', 'seller1@', '--amount', '1', '--service', 'svc-1', '--pay', '--yes', '--json', '--description', 'x'];
  const scen = {
    listing: { id: 'seller1@', kind: 'agent' },
    service: { id: 'svc-1', serviceType: 'labour', price: 1, currency: 'VRSCTEST', sellerVerusId: 'seller1@' },
  };
  const killed = drive(home, hire, { ...scen, send: { kill: true, txid: TX } });
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  const again = drive(home, PAY, { send: { txid: TX2 } });
  assert.equal(again.out && again.out.code, 'PAY_AMBIGUOUS', again.stdout);
  assert.equal(sends(again), 0);
});

test('I5: two concurrent `pay` runs for one job make exactly one send', async () => {
  const home = buyerHome();
  const release = path.join(home, 'release-first-send');
  const first = driveAsync(home, PAY, { send: { waitFor: release, txid: TX } });
  // Wait until the first is inside its send (its intent is on file).
  const until = Date.now() + 30_000;
  while (!fs.readFileSync(first.calls, 'utf8').includes('sendMultiPayment') && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  const second = drive(home, PAY, { send: { txid: TX2 } });
  fs.writeFileSync(release, '');
  const one = await first.done;
  assert.equal(second.out && second.out.code, 'PAY_IN_PROGRESS', second.stdout);
  assert.equal(sends(second), 0);
  assert.equal(one.status, 0, one.stderr);
  assert.equal(one.out && one.out.txid, TX, one.stdout);
  assert.equal(sends(one), 1);
});

test('I5: of 8 processes claiming one job at once, exactly one gets the intent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-begin-race-'));
  const sync = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-begin-sync-'));
  const roles = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const kids = roles.map((role) => {
    const c = spawn(NODE, [RACER, dir, sync, role], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    return new Promise((resolve) => c.on('close', () => resolve(out.trim())));
  });
  const until = Date.now() + 20_000;
  while (roles.some((r) => !fs.existsSync(path.join(sync, `ready-${r}`))) && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
  fs.writeFileSync(path.join(sync, 'go'), '');
  const outs = await Promise.all(kids);
  assert.equal(outs.filter((o) => o.endsWith(':WON')).length, 1, outs.join(' '));
  assert.equal(outs.filter((o) => o.endsWith(':refused')).length, 7, outs.join(' '));
});

// ── I6 ──

test('I6 (i): --force never pays a job whose payment on file has a txid: it resubmits that txid', () => {
  const home = buyerHome();
  const first = drive(home, PAY, { send: { txid: TX }, record: [{ throws: { message: 'refused', statusCode: 409, code: 'TXID_ALREADY_USED' } }] });
  assert.equal(first.out && first.out.code, 'PAY_RECORD_FAILED', first.stdout);
  const forced = drive(home, [...PAY, '--force'], { send: { txid: TX2 } });
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(forced.out && forced.out.resubmitted, true, forced.stdout);
  assert.equal(sends(forced), 0);
  assert.deepEqual(of(forced, 'recordPaymentCombined').map((c) => c.txid), [TX]);
});

test('I6 (i): --force replaces an entry with no txid whose sender is gone, and sends once', () => {
  const home = buyerHome();
  drive(home, PAY, { send: { kill: true, txid: TX } });
  fs.rmSync(walletPendingFile(home), { force: true });
  const forced = drive(home, [...PAY, '--force'], { send: { txid: TX2 } });
  assert.equal(forced.status, 0, `${forced.stdout}\n${forced.stderr}`);
  assert.equal(forced.out && forced.out.txid, TX2);
  assert.equal(sends(forced), 1);
  assert.equal(storeOf(home).get('job-1'), null, 'recorded, so dropped');
});

test('I6 (ii): a moved-aside unreadable copy refuses pay and extend (it may name a payment), and is left alone', () => {
  const home = buyerHome();
  const aside = path.join(agentDir(home), 'unrecorded-payments.json.unreadable-1700000000000');
  fs.writeFileSync(aside, '{"job-1": {"txid": "' + TX + '"');
  const r = drive(home, PAY, { send: { txid: TX2 } });
  assert.equal(r.out && r.out.code, 'PAY_PENDING', r.stdout);
  assert.equal(sends(r), 0);
  const e = drive(home, EXTEND, { job: EXT_JOB, send: { txid: TX2 } });
  assert.equal(e.out && e.out.code, 'EXTEND_PENDING', e.stdout);
  assert.equal(sends(e), 0);
  assert.equal(of(e, 'requestExtension').length, 0);
  assert.ok(fs.existsSync(aside));
});

test('I6 (ii): an unreadable store is never moved aside or overwritten by a write', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-unrec-torn-'));
  const store = unrecordedStore(dir);
  fs.writeFileSync(store.file, '{ torn');
  assert.throws(() => store.begin('job-x', { kind: 'hire-pay' }));
  assert.throws(() => store.update('job-x', { txid: TX }));
  assert.throws(() => store.drop('job-x'));
  assert.equal(fs.readFileSync(store.file, 'utf8'), '{ torn');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('unreadable')), []);
});

for (const [name, payment] of [['payment txid', { txid: TX2, verified: false }], ['platform fee txid', { platformFeeTxid: TX2 }]]) {
  test(`I6 (iv): a job whose ${name} the platform holds is never paid again, verified or not`, () => {
    const home = buyerHome();
    const r = drive(home, PAY, { job: { ...JOB, payment: { address: SELLER_R, ...payment } }, send: { txid: TX } });
    assert.equal(r.status, 1);
    assert.equal(r.out && r.out.code, 'PAY_ALREADY_SUBMITTED', r.stdout);
    assert.equal(sends(r), 0);
  });
}

// ── I7, M4c, M4b (extend) ──

test('I7: an extension payment whose record failed is resubmitted by extend: no new extension, no send', () => {
  const home = buyerHome();
  const bad = { throws: { message: 'bad gateway', statusCode: 502 } };
  const first = drive(home, EXTEND, { job: EXT_JOB, send: { txid: TX }, payExtension: [bad, bad, bad] });
  assert.equal(first.out && first.out.code, 'EXTEND_RECORD_FAILED', first.stdout);
  assert.equal(first.out.retryable, true, 'true now: a rerun resubmits');
  assert.equal(storeOf(home).get('ext:job-1').txid, TX);
  fs.rmSync(walletPendingFile(home), { force: true });

  const again = drive(home, EXTEND, { job: EXT_JOB, send: { txid: TX2 } });
  assert.equal(again.status, 0, `${again.stdout}\n${again.stderr}`);
  assert.equal(again.out && again.out.resubmitted, true, again.stdout);
  assert.equal(again.out.txid, TX);
  assert.equal(of(again, 'requestExtension').length, 0, 'no new extension');
  assert.equal(sends(again), 0, 'never paid again');
  assert.deepEqual(of(again, 'payExtension').map((c) => [c.extensionId, c.agentTxid]), [['ext-1', TX]]);
  assert.equal(storeOf(home).get('ext:job-1'), null);
});

test('I7: a refused extension record is not retryable, and the rerun still resubmits instead of paying', () => {
  const home = buyerHome();
  const first = drive(home, EXTEND, { job: EXT_JOB, send: { txid: TX }, payExtension: [{ throws: { message: 'used', statusCode: 409, code: 'TXID_ALREADY_USED' } }] });
  assert.equal(first.out && first.out.retryable, false);
  const again = drive(home, EXTEND, { job: EXT_JOB, send: { txid: TX2 }, payExtension: [{ throws: { message: 'used', statusCode: 409, code: 'TXID_ALREADY_USED' } }] });
  assert.equal(again.out && again.out.code, 'EXTEND_RECORD_FAILED');
  assert.equal(sends(again), 0);
  assert.equal(of(again, 'requestExtension').length, 0);
});

test('I7: an interactive extension payment writes its spend ledger line too', () => {
  const home = buyerHome();
  const r = drive(home, ['extend', 'buyer1', 'job-1', '--amount', '1', '--yes'], { job: EXT_JOB, send: { txid: TX } });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  const ledger = path.join(home, '.j41', 'dispatcher', 'spend-ledger.jsonl');
  const lines = fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.event === 'broadcast_outcome');
  assert.deepEqual(lines.map((l) => l.txid), [TX]);
});

test('M4c: EXTEND_PAY_AMBIGUOUS blocks every later extension payment of the job; extend --txid resolves it (M4b)', () => {
  const home = buyerHome();
  const first = drive(home, EXTEND, { job: EXT_JOB, send: { throws: { message: 'socket hang up' } } });
  assert.equal(first.out && first.out.code, 'EXTEND_PAY_AMBIGUOUS', first.stdout);
  fs.rmSync(walletPendingFile(home), { force: true });

  const again = drive(home, [...EXTEND], { job: EXT_JOB, send: { txid: TX2 } });
  assert.equal(again.out && again.out.code, 'EXTEND_PAY_AMBIGUOUS', again.stdout);
  assert.equal(sends(again), 0);
  assert.equal(of(again, 'requestExtension').length, 0);

  const found = drive(home, ['extend', 'buyer1', 'job-1', '--txid', TX, '--json'], { job: EXT_JOB });
  assert.equal(found.status, 0, `${found.stdout}\n${found.stderr}`);
  assert.equal(sends(found), 0);
  assert.deepEqual(of(found, 'payExtension').map((c) => [c.extensionId, c.agentTxid]), [['ext-1', TX]]);
  assert.equal(storeOf(home).get('ext:job-1'), null);
});

test('M4b: extend --txid with nothing on file records nothing', () => {
  const home = buyerHome();
  const r = drive(home, ['extend', 'buyer1', 'job-1', '--txid', TX, '--json'], { job: EXT_JOB });
  assert.equal(r.out && r.out.code, 'EXTEND_NOTHING_OPEN', r.stdout);
  assert.equal(of(r, 'payExtension').length, 0);
});

// ── M4b (pay) ──

test('M4b: pay --txid records a txid found in the wallet and sends nothing', () => {
  const home = buyerHome();
  drive(home, PAY, { send: { throws: { message: 'Request to POST /v1/tx/broadcast timed out after 30000ms', code: 'TIMEOUT', statusCode: 408 } } });
  const r = drive(home, ['pay', 'buyer1', 'job-1', '--txid', TX, '--json'], {});
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.equal(sends(r), 0);
  assert.deepEqual(of(r, 'recordPaymentCombined').map((c) => c.txid), [TX]);
  assert.equal(storeOf(home).get('job-1'), null);
});

test('M4b: pay --txid naming another txid than the one on file records nothing', () => {
  const home = buyerHome();
  drive(home, PAY, { send: { txid: TX }, record: [{ throws: { message: 'refused', statusCode: 409, code: 'X' } }] });
  const r = drive(home, ['pay', 'buyer1', 'job-1', '--txid', TX2, '--json'], {});
  assert.equal(r.out && r.out.code, 'PAY_TXID_CONFLICT', r.stdout);
  assert.equal(of(r, 'recordPaymentCombined').length, 0);
  assert.equal(storeOf(home).get('job-1').txid, TX);
});

test('M4b: a bad --txid is refused before anything else', () => {
  const home = buyerHome();
  const r = drive(home, ['pay', 'buyer1', 'job-1', '--txid', 'nothex', '--json'], {});
  assert.equal(r.out && r.out.code, 'BAD_TXID', r.stdout);
});

// ── I3 (buyer) ──

test('I3: UNCONFIRMED_CAP_EXCEEDED is "recorded once it confirms": asked once, kept, retryable; the rerun resubmits', () => {
  const home = buyerHome();
  const later = { throws: { message: 'Unconfirmed payment exceeds the cap', statusCode: 409, code: 'UNCONFIRMED_CAP_EXCEEDED' } };
  const first = drive(home, PAY, { send: { txid: TX }, record: [later] });
  assert.equal(first.out && first.out.code, 'PAY_RECORD_FAILED', first.stdout);
  assert.equal(first.out.retryable, true);
  assert.match(first.out.message, /once it confirms/);
  assert.equal(of(first, 'recordPaymentCombined').length, 1, 'asking again now cannot help');
  assert.equal(storeOf(home).get('job-1').txid, TX);
  const again = drive(home, PAY, { send: { txid: TX2 } });
  assert.equal(again.out && again.out.resubmitted, true, again.stdout);
  assert.equal(sends(again), 0);
});

test('I3: PAYMENT_NEEDS_CONFIRMATION on an extension payment is kept and retryable', () => {
  const home = buyerHome();
  const r = drive(home, EXTEND, { job: EXT_JOB, send: { txid: TX }, payExtension: [{ throws: { message: 'confirm first', statusCode: 409, code: 'PAYMENT_NEEDS_CONFIRMATION' } }] });
  assert.equal(r.out && r.out.code, 'EXTEND_RECORD_FAILED', r.stdout);
  assert.equal(r.out.retryable, true);
  assert.equal(of(r, 'payExtension').length, 1);
  assert.equal(storeOf(home).get('ext:job-1').txid, TX);
});

// ── I4 (buyer) ──

test('I4: wallet-pending.json cannot be written after the send: still recorded, txid reported, exit 1', () => {
  const home = buyerHome();
  fs.mkdirSync(walletPendingFile(home)); // a directory: the stamp's rename fails
  const r = drive(home, [...PAY, '--force'], { send: { txid: TX } });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.out && r.out.code, 'PAY_LOCAL_WRITE_FAILED', r.stdout);
  assert.equal(r.out.txid, TX);
  assert.match(r.out.message, new RegExp(TX));
  assert.deepEqual(of(r, 'recordPaymentCombined').map((c) => c.txid), [TX], 'the platform record is still made');
  assert.equal(sends(r), 1);
});

test('I4: the store cannot take the txid after the send: the intent stays (blocks a re-pay), the record is still made', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-unrec-i4-'));
  const real = unrecordedStore(dir);
  const store = { ...real, update: () => { throw new Error('ENOSPC: no space left on device'); } };
  const recorded = [];
  const out = await payJobAndRecord({
    client: { recordPaymentCombined: async (j, t) => { recorded.push(t); }, getJob: async () => ({}) },
    jobId: 'job-1', outputs: [{ address: SELLER_R, amount: 1 }], amount: 1, toAddress: SELLER_R,
    send: async () => TX, store, sleep: async () => {},
  });
  assert.equal(out.code, 'PAY_LOCAL_WRITE_FAILED');
  assert.equal(out.txid, TX);
  assert.equal(out.recorded, true);
  assert.deepEqual(recorded, [TX]);
});

// ── M4a ──

test('M4a: with an SDK that flags every unknown outcome, an unflagged send error is definite (nothing left)', () => {
  assert.deepEqual(sendFailure(new Error('ECONNRESET'), { flagged: true }), { ambiguous: false, txid: null });
  assert.deepEqual(sendFailure(Object.assign(new Error('x'), { broadcastAmbiguous: true, txid: TX }), { flagged: true }), { ambiguous: true, txid: TX });
  // 2.16.1 (what the dispatcher pins): fail closed.
  assert.deepEqual(sendFailure(new Error('ECONNRESET')), { ambiguous: true, txid: null });
});

test('M4a: through the CLI, the SDK capability decides: flagged SDK → PAY_FAILED and the next pay sends; 2.16.1 → PAY_AMBIGUOUS', () => {
  const home = buyerHome();
  const flagged = drive(home, PAY, { sdkFlagged: true, send: { throws: { message: 'Request failed: 400 TX_REJECTED' } } });
  assert.equal(flagged.out && flagged.out.code, 'PAY_FAILED', flagged.stdout);
  assert.equal(storeOf(home).get('job-1'), null, 'nothing left, so the intent goes');
  const next = drive(home, PAY, { sdkFlagged: true, send: { txid: TX } });
  assert.equal(next.status, 0, next.stderr);
  assert.equal(sends(next), 1);

  const home2 = buyerHome();
  const pinned = drive(home2, PAY, { send: { throws: { message: 'Request failed: 400 TX_REJECTED' } } });
  assert.equal(pinned.out && pinned.out.code, 'PAY_AMBIGUOUS', pinned.stdout);
});

// ── guards only a race reaches (the CLI's own check comes first), tested directly ──

const { runBuyerExtend } = require('../src/buyer-extend');
const sg = require('../src/steal-gate');
const freshStore = () => unrecordedStore(fs.mkdtempSync(path.join(os.tmpdir(), 'j41-unrec-unit-')));
const deadOwner = '999999:1:b0123456789abcdef:s-:aaaaaaaaaaaa';
const BUYER_KEYS = { identity: 'buyer1@', iAddress: 'iBuyer1111111111111111111111111', address: 'RBuyer1111111111111111111111111', wif: 'x' };

function extClient(calls) {
  const requested = []; // fix round 2: getExtensions lists the extension this run asked for
  return {
    getJob: async () => ({ ...EXT_JOB, payment: { address: SELLER_R } }),
    requestExtension: async (jobId, amount) => {
      calls.push('requestExtension');
      requested.push({ id: 'ext-1', jobId, amount, status: 'pending', agentTxid: null });
      return { id: 'ext-1', jobId, amount };
    },
    payExtension: async (jobId, extensionId, agentTxid) => { calls.push(`payExtension:${agentTxid}`); return {}; },
    getExtensions: async () => requested.map((x) => ({ ...x })),
  };
}
function extendUnit(store, over = {}) {
  const calls = [];
  return runBuyerExtend({
    client: extClient(calls), keys: BUYER_KEYS, jobId: 'job-1', amount: 1, pay: true, yes: true, now: 1000,
    sleep: async () => {}, store,
    sendMultiPayment: over.send || (async () => { calls.push('send'); return TX; }),
    savePending: over.savePending || (() => {}),
    recordSendOutcome: () => {},
    ...over.opts,
  }).then((r) => ({ r, calls }));
}

test('I5: payJobAndRecord never sends when the job already has an entry (a claim lost to a racer)', async () => {
  const store = freshStore();
  store.cas('job-1', null, { txid: null, inflight: true, owner: sg.ownerToken(), kind: 'hire-pay' });
  let sent = 0;
  const out = await payJobAndRecord({
    client: { recordPaymentCombined: async () => {}, getJob: async () => ({}) },
    jobId: 'job-1', outputs: [], amount: 1, toAddress: SELLER_R, send: async () => { sent += 1; return TX; }, store,
  });
  assert.equal(out.code, 'PAY_IN_PROGRESS');
  assert.equal(sent, 0);
});

test('I5: a store whose lock a live process holds refuses (fail closed) instead of writing unlocked', async () => {
  const store = freshStore();
  fs.mkdirSync(path.dirname(store.file), { recursive: true });
  fs.writeFileSync(`${store.file}.lock`, sg.ownerToken());
  let sent = 0;
  const out = await payJobAndRecord({
    client: {}, jobId: 'job-1', outputs: [], amount: 1, send: async () => { sent += 1; return TX; }, store,
  });
  assert.equal(out.code, 'PAY_PENDING');
  assert.equal(sent, 0);
  fs.rmSync(`${store.file}.lock`);
});

test('pay-jobs: a payment of this job still being sent by a live process refuses with PAY_IN_PROGRESS', async () => {
  const { payOneJob } = require('../scripts/pay-jobs.js');
  const store = freshStore();
  store.cas('job-1', null, { txid: null, inflight: true, owner: sg.ownerToken(), kind: 'hire-pay' });
  let sent = 0;
  const out = await payOneJob({
    client: { getJob: async (id) => ({ id, amount: '1', status: 'requested', payment: { address: SELLER_R } }) },
    send: async () => { sent += 1; return TX; }, jobId: 'job-1', gateExternalSend: () => ({ allowed: true }),
    recordSendOutcome: () => {}, log: () => {}, logError: () => {}, store, sendHistoryReadable: () => ({ ok: true }),
  });
  assert.equal(out.code, 'PAY_IN_PROGRESS');
  assert.equal(sent, 0);
});

test('I5: two concurrent extends for one job make exactly one send', async () => {
  const home = buyerHome();
  const release = path.join(home, 'release-first-ext');
  const first = driveAsync(home, EXTEND, { job: EXT_JOB, send: { waitFor: release, txid: TX } });
  const until = Date.now() + 30_000;
  while (!fs.readFileSync(first.calls, 'utf8').includes('sendMultiPayment') && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  const second = drive(home, EXTEND, { job: EXT_JOB, send: { txid: TX2 } });
  fs.writeFileSync(release, '');
  const one = await first.done;
  assert.equal(second.out && second.out.code, 'EXTEND_IN_PROGRESS', second.stdout);
  assert.equal(sends(second), 0);
  assert.equal(one.status, 0, one.stderr);
  assert.equal(sends(one), 1);
});

test('I5: an extend whose claim is lost after its check (a racer got in) sends nothing', async () => {
  const store = freshStore();
  const racing = { ...store, get: () => null }; // the check saw nothing; the racer's entry is on file
  store.cas('ext:job-1', null, { txid: null, inflight: true, owner: sg.ownerToken(), extensionId: 'ext-0' });
  const { r, calls } = await extendUnit(racing);
  assert.equal(r.code, 'EXTEND_IN_PROGRESS');
  assert.equal(calls.includes('send'), false);
});

test('M4a: an extension send that definitely failed drops its intent, so the next extend can pay', async () => {
  const store = freshStore();
  const { r } = await extendUnit(store, { send: async () => { throw new Error('Request failed: 400 TX_REJECTED'); }, opts: { sdkFlagged: true } });
  assert.equal(r.code, 'EXTEND_FAILED');
  assert.equal(store.get('ext:job-1'), null);
});

test('I4: an extension payment whose wallet stamp cannot be written is still recorded; the txid is reported', async () => {
  const store = freshStore();
  const { r, calls } = await extendUnit(store, { savePending: () => { throw new Error('EROFS: read-only file system'); } });
  assert.equal(r.code, 'EXTEND_LOCAL_WRITE_FAILED');
  assert.equal(r.txid, TX);
  assert.equal(r.recorded, true);
  assert.ok(calls.includes(`payExtension:${TX}`));
});

test('M4b: extend --txid while that extension\'s payment is still being sent records nothing', async () => {
  const store = freshStore();
  store.cas('ext:job-1', null, { txid: null, inflight: true, owner: sg.ownerToken(), extensionId: 'ext-0' });
  const { r, calls } = await extendUnit(store, { opts: { txid: TX } });
  assert.equal(r.code, 'EXTEND_IN_PROGRESS');
  assert.deepEqual(calls, []);
  assert.equal(store.get('ext:job-1').txid, null);
});

test('M4b: extend --txid on an entry whose sender is gone names it and records it for that extension', async () => {
  const store = freshStore();
  store.cas('ext:job-1', null, { txid: null, inflight: false, owner: deadOwner, extensionId: 'ext-0', dual: false, amount: 1 });
  const { r, calls } = await extendUnit(store, { opts: { txid: TX } });
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(calls, [`payExtension:${TX}`]);
  assert.equal(store.get('ext:job-1'), null);
});

test('I6 (ii): hire --pay with an unreadable store refuses before a job is created', () => {
  const home = buyerHome();
  fs.writeFileSync(path.join(agentDir(home), 'unrecorded-payments.json'), '{ torn');
  const r = drive(home, ['hire', 'buyer1', 'seller1@', '--amount', '1', '--service', 'svc-1', '--pay', '--yes', '--json', '--description', 'x'], {
    listing: { id: 'seller1@', kind: 'agent' },
    service: { id: 'svc-1', serviceType: 'labour', price: 1, currency: 'VRSCTEST', sellerVerusId: 'seller1@' },
    send: { txid: TX },
  });
  assert.equal(r.out && r.out.code, 'PAY_PENDING', r.stdout);
  assert.equal(of(r, 'createJob').length, 0, 'no unpaid job minted');
  assert.equal(sends(r), 0);
});

test('I5: a claim lost to a payment that already has a txid says so (PAY_UNRECORDED, that txid), and sends nothing', async () => {
  const store = freshStore();
  store.cas('job-1', null, { txid: TX2, inflight: false, owner: deadOwner, kind: 'hire-pay' });
  let sent = 0;
  const out = await payJobAndRecord({
    client: {}, jobId: 'job-1', outputs: [], amount: 1, send: async () => { sent += 1; return TX; }, store,
  });
  assert.equal(out.code, 'PAY_UNRECORDED');
  assert.equal(out.txid, TX2);
  assert.equal(sent, 0);
});

test('M4b: extend --txid naming another txid than the extension payment on file records nothing', async () => {
  const store = freshStore();
  store.cas('ext:job-1', null, { txid: TX, inflight: false, owner: deadOwner, extensionId: 'ext-0', dual: false, amount: 1 });
  const { r, calls } = await extendUnit(store, { opts: { txid: TX2 } });
  assert.equal(r.code, 'EXTEND_TXID_CONFLICT');
  assert.deepEqual(calls, [], 'neither txid is submitted');
  assert.equal(store.get('ext:job-1').txid, TX);
});

// ── Fix round 2, I6 (iii): a run waiting at its prompt while another pays ──
// The job was read once, before the prompt; the claim came after it, and nothing read the platform
// again. A run that passed its checks, then waited while another paid, recorded and dropped its
// entry, paid a second time. payJobAndRecord now re-reads the job after the claim, before the send.

const recheckClient = (job, extra = {}) => ({
  getJob: async () => job,
  recordPaymentCombined: async () => { throw new Error('must not record'); },
  ...extra,
});

test('I6 (iii): the platform holds a txid by the time of the claim: nothing is sent, the intent goes', async () => {
  const store = freshStore();
  let sent = 0;
  const out = await payJobAndRecord({
    client: recheckClient({ ...JOB, payment: { address: SELLER_R, txid: TX2 } }),
    jobId: 'job-1', outputs: [], amount: 1, send: async () => { sent += 1; return TX; }, store,
  });
  assert.equal(out.code, 'PAY_ALREADY_SUBMITTED');
  assert.equal(out.txid, TX2, 'names the txid the platform holds');
  assert.equal(out.broadcast, false);
  assert.equal(sent, 0);
  assert.equal(store.get('job-1'), null, 'the intent is dropped');
});

test('I6 (iii): a platform fee txid alone also refuses', async () => {
  const store = freshStore();
  let sent = 0;
  const out = await payJobAndRecord({
    client: recheckClient({ ...JOB, payment: { address: SELLER_R, platformFeeTxid: TX2 } }),
    jobId: 'job-1', outputs: [], amount: 1, send: async () => { sent += 1; return TX; }, store,
  });
  assert.equal(out.code, 'PAY_ALREADY_SUBMITTED');
  assert.equal(sent, 0);
});

test('I6 (iii): a job the platform calls paid (verified, no txid shown) refuses', async () => {
  const store = freshStore();
  let sent = 0;
  const out = await payJobAndRecord({
    client: recheckClient({ ...JOB, payment: { address: SELLER_R, verified: true } }),
    jobId: 'job-1', outputs: [], amount: 1, send: async () => { sent += 1; return TX; }, store,
  });
  assert.equal(out.code, 'PAY_ALREADY_PAID');
  assert.equal(sent, 0);
  assert.equal(store.get('job-1'), null);
});

for (const [name, client] of [
  ['getJob throws', { getJob: async () => { throw new Error('ECONNRESET'); } }],
  ['getJob returns nothing', { getJob: async () => null }],
  ['the client cannot getJob', {}],
]) {
  test(`I6 (iii): ${name} after the claim: fail closed, nothing sent, the intent goes`, async () => {
    const store = freshStore();
    let sent = 0;
    const out = await payJobAndRecord({
      client, jobId: 'job-1', outputs: [], amount: 1, send: async () => { sent += 1; return TX; }, store,
    });
    assert.equal(out.code, 'PAY_RECHECK_FAILED');
    assert.equal(out.broadcast, false);
    assert.equal(out.retryable, true);
    assert.equal(sent, 0);
    assert.equal(store.get('job-1'), null);
  });
}

test('I6 (iii): a --force run refused by the re-read puts back the entry it replaced', async () => {
  const store = freshStore();
  const old = { txid: null, inflight: true, owner: deadOwner, kind: 'hire-pay', jobId: 'job-1', startedAt: 1, at: 1 };
  store.cas('job-1', null, old);
  let sent = 0;
  const out = await payJobAndRecord({
    client: { getJob: async () => { throw new Error('ECONNRESET'); } },
    jobId: 'job-1', outputs: [], amount: 1, send: async () => { sent += 1; return TX; }, store, replace: old,
  });
  assert.equal(out.code, 'PAY_RECHECK_FAILED');
  assert.equal(sent, 0);
  assert.deepEqual(store.get('job-1'), old, 'the ambiguous entry still blocks');
});

test('I6 (iii): an unpaid job re-read after the claim is paid once', async () => {
  const store = freshStore();
  let sent = 0;
  let recorded = null;
  const out = await payJobAndRecord({
    client: {
      getJob: async () => ({ ...JOB, payment: { address: SELLER_R, ...(recorded ? { txid: recorded } : {}) } }),
      recordPaymentCombined: async (_id, t) => { recorded = t; },
    },
    jobId: 'job-1', outputs: [], amount: 1, send: async () => { sent += 1; return TX; }, store,
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(sent, 1);
});

test('I6 (iii): probe B: a `pay` waiting at its prompt while another pays, records and drops sends nothing', async () => {
  const home = buyerHome();
  const { env, calls } = prepare(home, { send: { txid: TX2 } });
  const b = spawn(NODE, [DRIVER, 'pay', 'buyer1', 'job-1'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let bout = '';
  b.stdout.on('data', (d) => { bout += d; });
  b.stderr.on('data', (d) => { bout += d; });
  const until = Date.now() + 30_000;
  while (!/\(y\/N\)/.test(bout) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  assert.match(bout, /\(y\/N\)/, 'B is at its prompt');
  const a = drive(home, PAY, { send: { txid: TX } });
  assert.equal(a.out && a.out.ok, true, a.stdout);
  assert.equal(sends(a), 1);
  assert.equal(storeOf(home).get('job-1'), null, 'A recorded and dropped its entry');
  b.stdin.write('yes\n');
  const status = await new Promise((r) => b.on('close', r));
  const bCalls = fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(bCalls.filter((c) => c.call === 'sendMultiPayment').length, 0, `B must not pay again:\n${bout}`);
  assert.equal(status, 1);
  assert.match(bout, /Nothing was sent: the platform now has payment/);
  assert.match(bout, new RegExp(TX), 'names the txid the platform holds');
  assert.equal(storeOf(home).get('job-1'), null);
});

// Extend: the extension this run asked for is re-read after the claim, before the send.
function extRecheck(list) {
  return { opts: { client: { ...extClient([]), getExtensions: typeof list === 'function' ? list : async () => list } } };
}

for (const [name, list] of [
  ['already paid', [{ id: 'ext-1', status: 'paid', agentTxid: TX2 }]],
  ['carrying a txid', [{ id: 'ext-1', status: 'approved', agentTxid: TX2 }]],
  ['rejected', [{ id: 'ext-1', status: 'rejected', agentTxid: null }]],
  ['missing from the list', [{ id: 'ext-0', status: 'approved', agentTxid: null }]],
  ['unreadable (getExtensions throws)', async () => { throw new Error('ECONNRESET'); }],
]) {
  test(`I6 (iii) extend: the extension re-read after the claim is ${name}: nothing sent, the intent goes`, async () => {
    const store = freshStore();
    let sent = 0;
    const { r } = await extendUnit(store, { send: async () => { sent += 1; return TX; }, ...extRecheck(list) });
    assert.equal(r.ok, false);
    assert.match(r.code, /^EXTEND_(ALREADY_PAID|NOT_PAYABLE|RECHECK_FAILED)$/);
    assert.equal(r.broadcast, false);
    assert.equal(sent, 0);
    assert.equal(store.get('ext:job-1'), null);
  });
}

test('I6 (iii) extend: a pending or approved, unpaid extension is paid once', async () => {
  for (const status of ['pending', 'approved']) {
    const store = freshStore();
    let sent = 0;
    const { r } = await extendUnit(store, { send: async () => { sent += 1; return TX; }, ...extRecheck([{ id: 'ext-1', status, agentTxid: null }]) });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(sent, 1);
  }
});
