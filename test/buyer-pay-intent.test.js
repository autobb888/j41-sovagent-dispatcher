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

test('cancel and pay-shielded refuse while a payment of that job is on file and unrecorded; with none it cancels (2.38.0 merge)', () => {
  const home = buyerHome();
  const CANCEL = ['cancel', 'buyer1', 'job-1', '--yes', '--json'];
  const down = [{ throws: { message: 'gateway', statusCode: 502, code: 'HTTP_ERROR' } }];
  const paid = drive(home, PAY, { send: { txid: TX }, record: [...down, ...down, ...down, ...down] });
  assert.equal(sends(paid), 1);
  assert.equal(storeOf(home).get('job-1').txid, TX, paid.stdout);
  const no = drive(home, CANCEL);
  assert.equal(no.status, 1);
  assert.equal(no.out && no.out.code, 'PAY_PENDING', no.stdout);
  assert.match(no.out.message, new RegExp(TX));
  assert.equal(of(no, 'cancelJob').length, 0, 'J41 would cancel it as unpaid');
  const shielded = drive(home, ['pay-shielded', 'buyer1', 'job-1', '--yes', '--json']);
  assert.equal(shielded.status, 1);
  assert.match(shielded.stdout, /"code":"PAY_PENDING"/, shielded.stdout + shielded.stderr);

  const home2 = buyerHome();
  const yes = drive(home2, CANCEL);
  assert.equal(yes.out && yes.out.code, 'CANCELLED', yes.stdout + yes.stderr);
  assert.equal(of(yes, 'cancelJob').length, 1);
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
  assert.equal(first.out && first.out.code, 'PAY_REFUSED', first.stdout); // fix round 2, N1 (c): kept, as refused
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
  assert.equal(again.out && again.out.code, 'EXTEND_REFUSED'); // fix round 2, N1 (c)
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
// A dead sender in THIS pid namespace (M3: a token from another or an unknown namespace is foreign,
// so it counts as running; only a local pid can be judged dead).
const deadOwner = `999999:1:b0123456789abcdef:s${require('../src/steal-gate').PID_NS || '-'}:aaaaaaaaaaaa`;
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
    getTxStatus: async (txid) => ({ txid, confirmations: 1 }), // fix round 2, N1 (a): a named txid is on chain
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

for (const [name, list, code] of [
  ['already paid', [{ id: 'ext-1', status: 'paid', agentTxid: TX2 }], 'EXTEND_ALREADY_PAID'],
  ['paid, no txid shown', [{ id: 'ext-1', status: 'paid', agentTxid: null }], 'EXTEND_ALREADY_PAID'],
  ['carrying a txid', [{ id: 'ext-1', status: 'approved', agentTxid: TX2 }], 'EXTEND_ALREADY_PAID'],
  ['rejected', [{ id: 'ext-1', status: 'rejected', agentTxid: null }], 'EXTEND_NOT_PAYABLE'],
  ['missing from the list', [{ id: 'ext-0', status: 'approved', agentTxid: null }], 'EXTEND_RECHECK_FAILED'],
  ['unreadable (getExtensions throws)', async () => { throw new Error('ECONNRESET'); }, 'EXTEND_RECHECK_FAILED'],
]) {
  test(`I6 (iii) extend: the extension re-read after the claim is ${name}: nothing sent, the intent goes`, async () => {
    const store = freshStore();
    let sent = 0;
    const { r } = await extendUnit(store, { send: async () => { sent += 1; return TX; }, ...extRecheck(list) });
    assert.equal(r.ok, false);
    assert.equal(r.code, code);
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

// ── Fix round 2, N1 (+ concern 2): a wrong or refused txid must not wedge the job ──
// (a) a txid the user names is checked with getTxStatus before it is stored: not on chain (or not
//     checkable) refuses and stores nothing. (b) `--txid <new>` replaces a txid the user named
//     earlier that the platform has not accepted. (c) a txid the platform refuses (a non-retryable
//     answer) stays on file as `refused`, txid kept: `pay`/`extend` resubmit that same txid and
//     never send a new payment by themselves, until `--clear-refused` (at a terminal) removes it. Every such
//     message names that command. `--force` still never overrides a txid.

const TYPO = 'ef'.repeat(32);
const RIGHT = '12'.repeat(32);
const NF = { throws: { message: 'Transaction not found on chain', statusCode: 400, code: 'TX_NOT_FOUND' } };
const REFUSE = (code = 'INSUFFICIENT_PAYMENT', statusCode = 400) => ({ throws: { message: `refused: ${code}`, statusCode, code } });
// Fix round 3 (minor): the clear command asks at a terminal and takes no --yes.
const CLEAR_PAY = /`j41-dispatcher pay buyer1 job-1 --clear-refused`/;
const CLEAR_EXT = /`j41-dispatcher extend buyer1 job-1 --clear-refused`/;
const HAS_SCRIPT = spawnSync('script', ['--version'], { encoding: 'utf8' }).status === 0;
const TTY_SKIP = HAS_SCRIPT ? {} : { skip: 'util-linux `script` is not installed: no pty to confirm at' };
const stripAnsi = (t) => String(t || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
/** Run the driver at a terminal (a pty from util-linux `script`), typing `input`. */
function driveTty(home, argv, scenario = {}, input = 'yes\n') {
  const { env, calls } = prepare(home, scenario);
  const q = (x) => `'${String(x).replace(/'/g, `'\\''`)}'`;
  const r = spawnSync('script', ['-qec', [NODE, DRIVER, ...argv].map(q).join(' '), '/dev/null'], { encoding: 'utf8', input, timeout: 60_000, env });
  const out = parse(r, calls);
  out.text = stripAnsi(`${r.stdout}${r.stderr}`);
  return out;
}

test('N1 (a): pay --txid naming a txid the chain does not know is refused and stores nothing; the right one then records', () => {
  const home = buyerHome();
  drive(home, PAY, { send: { kill: true, txid: TX } });
  const intent = storeOf(home).get('job-1');
  const typo = drive(home, [...PAY, '--txid', TYPO], { txStatus: { [TYPO]: 'missing' } });
  assert.equal(typo.status, 1);
  assert.equal(typo.out && typo.out.code, 'PAY_TXID_NOT_FOUND', typo.stdout);
  assert.deepEqual(of(typo, 'getTxStatus').map((c) => c.txid), [TYPO]);
  assert.equal(of(typo, 'recordPaymentCombined').length, 0);
  assert.deepEqual(storeOf(home).get('job-1'), intent, 'nothing stored: the intent is as it was');
  const right = drive(home, [...PAY, '--txid', RIGHT], {});
  assert.equal(right.status, 0, `${right.stdout}\n${right.stderr}`);
  assert.deepEqual(of(right, 'recordPaymentCombined').map((c) => c.txid), [RIGHT]);
  assert.equal(storeOf(home).get('job-1'), null);
  assert.equal(sends(typo) + sends(right), 0);
});

test('N1 (a): pay --txid whose chain status cannot be read stores nothing (fail closed)', () => {
  const home = buyerHome();
  drive(home, PAY, { send: { kill: true, txid: TX } });
  const intent = storeOf(home).get('job-1');
  for (const txStatus of ['unavailable', { [TYPO]: { txid: RIGHT, confirmations: 3 } }]) {
    const r = drive(home, [...PAY, '--txid', TYPO], { txStatus });
    assert.equal(r.out && r.out.code, 'PAY_TXID_UNCHECKED', r.stdout);
    assert.equal(r.out.retryable, true);
    assert.equal(of(r, 'recordPaymentCombined').length, 0);
    assert.deepEqual(storeOf(home).get('job-1'), intent);
  }
});

test('N1 (a): extend --txid naming a txid the chain does not know stores nothing', async () => {
  const store = freshStore();
  const open = { txid: null, inflight: false, owner: deadOwner, extensionId: 'ext-0', dual: false, amount: 1 };
  store.cas('ext:job-1', null, open);
  const client = { ...extClient([]), getTxStatus: async () => { throw Object.assign(new Error('Transaction not found'), { statusCode: 404, code: 'TX_NOT_FOUND' }); } };
  const { r, calls } = await extendUnit(store, { opts: { txid: TYPO, client } });
  assert.equal(r.code, 'EXTEND_TXID_NOT_FOUND');
  assert.deepEqual(calls, []);
  assert.deepEqual(store.get('ext:job-1'), open);
});

test('N1 (b): pay --txid replaces an earlier user-named txid the platform has not accepted', () => {
  const home = buyerHome();
  storeOf(home).cas('job-1', null, { txid: TYPO, inflight: false, userSupplied: true, kind: 'hire-pay', jobId: 'job-1', amount: 1, at: 1 });
  const r = drive(home, [...PAY, '--txid', RIGHT], {});
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.deepEqual(of(r, 'recordPaymentCombined').map((c) => c.txid), [RIGHT]);
  assert.equal(storeOf(home).get('job-1'), null);
});

test('N1 (b): pay --txid never replaces a txid this dispatcher sent (PAY_TXID_CONFLICT)', () => {
  const home = buyerHome();
  storeOf(home).cas('job-1', null, { txid: TX, inflight: false, kind: 'hire-pay', jobId: 'job-1', amount: 1, at: 1 });
  const r = drive(home, [...PAY, '--txid', RIGHT], {});
  assert.equal(r.out && r.out.code, 'PAY_TXID_CONFLICT', r.stdout);
  assert.equal(of(r, 'recordPaymentCombined').length, 0);
  assert.equal(storeOf(home).get('job-1').txid, TX);
});

test('N1 (b): extend --txid replaces an earlier user-named txid, for the same extension', async () => {
  const store = freshStore();
  store.cas('ext:job-1', null, { txid: TYPO, inflight: false, userSupplied: true, extensionId: 'ext-0', dual: false, amount: 1 });
  const { r, calls } = await extendUnit(store, { opts: { txid: RIGHT } });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.extensionId, 'ext-0');
  assert.deepEqual(calls, [`payExtension:${RIGHT}`]);
  assert.equal(store.get('ext:job-1'), null);
});

test('N1 (c): a payment the platform refuses stays on file as refused; pay resubmits it, --force sends nothing; both name the clear command', () => {
  const home = buyerHome();
  const first = drive(home, PAY, { send: { txid: TX }, record: [REFUSE()] });
  assert.equal(first.out && first.out.code, 'PAY_REFUSED', first.stdout);
  assert.equal(first.out.retryable, false);
  assert.equal(first.out.txid, TX);
  assert.match(first.out.message, CLEAR_PAY);
  const e = storeOf(home).get('job-1');
  assert.equal(e.status, 'refused');
  assert.equal(e.txid, TX, 'txid kept');
  assert.equal(e.refusedCode, 'INSUFFICIENT_PAYMENT');
  fs.rmSync(walletPendingFile(home), { force: true });

  const again = drive(home, PAY, { send: { txid: TX2 }, record: [REFUSE()] });
  assert.equal(again.out && again.out.code, 'PAY_REFUSED', again.stdout);
  assert.match(again.out.message, CLEAR_PAY);
  assert.equal(sends(again), 0, 'never a new payment by itself');
  assert.deepEqual(of(again, 'recordPaymentCombined').map((c) => c.txid), [TX], 'the same txid resubmitted');

  const forced = drive(home, [...PAY, '--force'], { send: { txid: TX2 }, record: [REFUSE()] });
  assert.equal(forced.out && forced.out.code, 'PAY_REFUSED', forced.stdout);
  assert.equal(sends(forced), 0, '--force never overrides a txid');
  assert.equal(storeOf(home).get('job-1').txid, TX);
});

test('N1 (c): a refused txid the platform later accepts is recorded and dropped', () => {
  const home = buyerHome();
  drive(home, PAY, { send: { txid: TX }, record: [REFUSE('INVALID_PAYMENT', 400)] });
  assert.equal(storeOf(home).get('job-1').status, 'refused');
  fs.rmSync(walletPendingFile(home), { force: true });
  const r = drive(home, PAY, { send: { txid: TX2 } });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.equal(r.out.resubmitted, true);
  assert.equal(sends(r), 0);
  assert.equal(storeOf(home).get('job-1'), null);
});

test('N1 (c): a retryable answer (TX_NOT_FOUND, 502) is not a refusal', () => {
  const home = buyerHome();
  const r = drive(home, PAY, { send: { txid: TX }, record: [NF, NF, NF] });
  assert.equal(r.out && r.out.code, 'PAY_RECORD_FAILED', r.stdout);
  assert.equal(r.out.retryable, true);
  assert.equal(storeOf(home).get('job-1').status, undefined);
});

test('N1 (c): pay --clear-refused prints the txid and asks at a terminal; "yes" clears the refused entry and the next pay sends', TTY_SKIP, () => {
  const home = buyerHome();
  drive(home, PAY, { send: { txid: TX }, record: [REFUSE('SENDER_MISMATCH', 403)] });
  assert.equal(storeOf(home).get('job-1').status, 'refused', 'SENDER_MISMATCH is the platform\'s answer about this txid, 403 or not');
  fs.rmSync(walletPendingFile(home), { force: true });
  const no = driveTty(home, ['pay', 'buyer1', 'job-1', '--clear-refused'], {}, 'no\n');
  assert.notEqual(no.status, 0);
  assert.ok(no.text.includes(TX), 'prints the txid');
  assert.match(no.text, /Type "yes"/);
  assert.equal(storeOf(home).get('job-1').status, 'refused', 'kept unless "yes" is typed');

  const clear = driveTty(home, ['pay', 'buyer1', 'job-1', '--clear-refused'], {}, 'yes\n');
  assert.equal(clear.status, 0, clear.text);
  assert.match(clear.text, /re-pay interactively/);
  assert.equal(storeOf(home).get('job-1'), null);
  assert.equal(sends(clear), 0);

  // Interactive (--yes, no --json): the autonomous spend gate would also refuse a second payment of
  // this job's price, from its own ledger.
  const pay = drive(home, ['pay', 'buyer1', 'job-1', '--yes'], { send: { txid: TX2 } });
  assert.equal(pay.status, 0, `${pay.stdout}\n${pay.stderr}`);
  assert.equal(sends(pay), 1, 'a fresh payment only after the explicit clear');
});

test('N1 (c): --clear-refused clears nothing that is not refused', TTY_SKIP, () => {
  const home = buyerHome();
  drive(home, PAY, { send: { txid: TX }, record: [NF, NF, NF] });
  const r = driveTty(home, ['pay', 'buyer1', 'job-1', '--clear-refused'], {});
  assert.notEqual(r.status, 0);
  assert.match(r.text, /not refused/, r.text);
  assert.equal(storeOf(home).get('job-1').txid, TX);
  const none = driveTty(buyerHome(), ['pay', 'buyer1', 'job-1', '--clear-refused'], {});
  assert.notEqual(none.status, 0);
  assert.match(none.text, /No payment of job job-1 is on file/, none.text);
});

test('N1 (c): pay --txid whose record is refused stays refused; a new --txid replaces it (it was user-named)', () => {
  const home = buyerHome();
  drive(home, PAY, { send: { kill: true, txid: TX } });
  const first = drive(home, [...PAY, '--txid', TYPO], { record: [REFUSE('TXID_ALREADY_USED', 409)] });
  assert.equal(first.out && first.out.code, 'PAY_REFUSED', first.stdout);
  assert.match(first.out.message, CLEAR_PAY);
  assert.equal(storeOf(home).get('job-1').status, 'refused');
  const right = drive(home, [...PAY, '--txid', RIGHT], {});
  assert.equal(right.status, 0, `${right.stdout}\n${right.stderr}`);
  assert.deepEqual(of(right, 'recordPaymentCombined').map((c) => c.txid), [RIGHT]);
  assert.equal(storeOf(home).get('job-1'), null);
});

test('N1 (c): hire --pay whose record is refused names the clear command', () => {
  const home = buyerHome();
  const r = drive(home, ['hire', 'buyer1', 'seller1@', '--amount', '1', '--service', 'svc-1', '--pay', '--yes', '--json', '--description', 'x'], {
    listing: { id: 'seller1@', kind: 'agent' },
    service: { id: 'svc-1', serviceType: 'labour', price: 1, currency: 'VRSCTEST', sellerVerusId: 'seller1@' },
    send: { txid: TX }, record: [REFUSE()],
  });
  assert.equal(r.out && r.out.code, 'PAY_REFUSED', r.stdout);
  assert.match(r.out.message, CLEAR_PAY);
  assert.equal(storeOf(home).get('job-1').status, 'refused');
});

test('N1 (c): an extension the seller rejected (INVALID_STATE) stays refused; extend resubmits; --clear-refused at a terminal lets the next extension pay', TTY_SKIP, () => {
  const home = buyerHome();
  const REJECTED = [{ id: 'ext-1', status: 'rejected', agentTxid: null }];
  const first = drive(home, EXTEND, { job: EXT_JOB, send: { txid: TX }, payExtension: [REFUSE('INVALID_STATE', 400)], extensionsAfterPay: REJECTED });
  assert.equal(first.out && first.out.code, 'EXTEND_REFUSED', first.stdout);
  assert.match(first.out.message, CLEAR_EXT);
  assert.equal(storeOf(home).get('ext:job-1').status, 'refused');
  fs.rmSync(walletPendingFile(home), { force: true });

  const again = drive(home, EXTEND, { job: EXT_JOB, send: { txid: TX2 }, payExtension: [REFUSE('INVALID_STATE', 400)], extensions: REJECTED });
  assert.equal(again.out && again.out.code, 'EXTEND_REFUSED', again.stdout);
  assert.match(again.out.message, CLEAR_EXT);
  assert.equal(sends(again), 0);
  assert.equal(of(again, 'requestExtension').length, 0);

  const no = driveTty(home, ['extend', 'buyer1', 'job-1', '--clear-refused'], { job: EXT_JOB, extensions: REJECTED }, 'no\n');
  assert.notEqual(no.status, 0);
  assert.ok(no.text.includes(TX));
  assert.equal(storeOf(home).get('ext:job-1').status, 'refused');
  const clear = driveTty(home, ['extend', 'buyer1', 'job-1', '--clear-refused'], { job: EXT_JOB, extensions: REJECTED }, 'yes\n');
  assert.equal(clear.status, 0, clear.text);
  assert.match(clear.text, /re-pay interactively/);
  assert.equal(storeOf(home).get('ext:job-1'), null);

  // Interactive: the autonomous spend gate would also refuse a second payment of this price.
  const next = drive(home, ['extend', 'buyer1', 'job-1', '--amount', '1', '--yes'], { job: EXT_JOB, send: { txid: TX2 } });
  assert.equal(next.status, 0, `${next.stdout}\n${next.stderr}`);
  assert.equal(sends(next), 1);
});

test('N1 (c): pay-jobs marks a refused record refused and names its clear command; a rerun sends nothing', async () => {
  const { payOneJob } = require('../scripts/pay-jobs.js');
  const store = freshStore();
  let sent = 0;
  const client = {
    getJob: async (id) => ({ id, amount: '1', status: 'requested', payment: { address: SELLER_R } }),
    recordPaymentCombined: async () => { throw Object.assign(new Error('underpaid'), { statusCode: 400, code: 'INSUFFICIENT_PAYMENT' }); },
  };
  const run = () => payOneJob({
    client, send: async () => { sent += 1; return TX; }, jobId: 'job-1', gateExternalSend: () => ({ allowed: true }),
    recordSendOutcome: () => {}, log: () => {}, logError: () => {}, store, sendHistoryReadable: () => ({ ok: true }),
    sleep: async () => {}, clearHint: 'node scripts/pay-jobs.js --clear-refused job-1',
  });
  const first = await run();
  assert.equal(first.code, 'PAY_REFUSED');
  assert.match(first.message, /--clear-refused job-1`/);
  assert.equal(store.get('job-1').status, 'refused');
  const again = await run();
  assert.equal(again.code, 'PAY_REFUSED');
  assert.match(again.message, /--clear-refused job-1`/);
  assert.equal(sent, 1, 'the rerun resubmitted, never sent');
});

test('minor: `pay` refuses a job whose payment pay-jobs has on file in its own store', () => {
  const home = buyerHome();
  const pj = unrecordedStore(path.join(home, '.j41', 'dispatcher', 'pay-jobs'));
  pj.cas('job-1', null, { txid: null, inflight: true, startedAt: 1, at: 1, kind: 'hire-pay', amount: 1, owner: deadOwner });
  const r = drive(home, PAY, { send: { txid: TX } });
  assert.equal(r.out && r.out.code, 'PAY_ON_FILE_ELSEWHERE', r.stdout);
  assert.ok(r.out.message.includes(pj.file), r.out.message);
  assert.equal(sends(r), 0);
  fs.writeFileSync(pj.file, '{ torn');
  const torn = drive(home, PAY, { send: { txid: TX } });
  assert.equal(torn.out && torn.out.code, 'PAY_PENDING', torn.stdout);
  assert.equal(sends(torn), 0);
});

test('N1 (c): a claim lost to a refused entry names the clear command and sends nothing (pay and extend)', async () => {
  const store = freshStore();
  store.cas('job-1', null, { txid: TX2, inflight: false, kind: 'hire-pay', status: 'refused', refusedCode: 'INVALID_PAYMENT' });
  let sent = 0;
  const out = await payJobAndRecord({
    client: {}, jobId: 'job-1', outputs: [], amount: 1, send: async () => { sent += 1; return TX; }, store,
    clearHint: 'j41-dispatcher pay b job-1 --clear-refused',
  });
  assert.equal(out.code, 'PAY_REFUSED');
  assert.equal(out.txid, TX2);
  assert.match(out.message, /pay b job-1 --clear-refused`/);
  assert.equal(sent, 0);

  // extend: the entry appears between its check and its claim (a racer), so the claim is lost to it.
  const es = freshStore();
  const realBegin = es.begin;
  es.begin = (key, fields, replace) => {
    es.cas(key, null, { txid: TX2, inflight: false, extensionId: 'ext-0', status: 'refused', refusedCode: 'INVALID_STATE' });
    return realBegin(key, fields, replace);
  };
  const { r } = await extendUnit(es, { send: async () => { sent += 1; return TX; }, opts: { clearHint: 'j41-dispatcher extend b job-1 --clear-refused' } });
  assert.equal(r.code, 'EXTEND_REFUSED');
  assert.match(r.message, /extend b job-1 --clear-refused`/);
  assert.equal(sent, 0);
});

test('N1 (c): a txid on file that the platform refuses on resubmission becomes refused', () => {
  const home = buyerHome();
  drive(home, PAY, { send: { txid: TX }, record: [NF, NF, NF] });
  assert.equal(storeOf(home).get('job-1').status, undefined);
  fs.rmSync(walletPendingFile(home), { force: true });
  const r = drive(home, PAY, { send: { txid: TX2 }, record: [REFUSE('INVALID_PAYMENT', 400)] });
  assert.equal(r.out && r.out.code, 'PAY_REFUSED', r.stdout);
  assert.match(r.out.message, CLEAR_PAY);
  assert.equal(sends(r), 0);
  assert.equal(storeOf(home).get('job-1').status, 'refused');
  assert.equal(storeOf(home).get('job-1').txid, TX);
});

test('N1 (c): clearRefused removes only the exact entry it read (a changed entry is left)', async () => {
  const { clearRefused } = require('../src/buyer-pay');
  const refused = { txid: TX, status: 'refused', refusedCode: 'INVALID_PAYMENT' };
  const fake = { get: () => refused, cas: () => ({ ok: false, current: { ...refused, txid: TX2 } }) };
  const client = { getJob: async () => ({ id: 'job-1', status: 'requested', payment: { address: SELLER_R } }) };
  const r = await clearRefused({ store: fake, key: 'job-1', client, kind: 'payment', jobId: 'job-1', confirm: async () => true });
  assert.equal(r.code, 'CLEAR_CHANGED');
  assert.equal(r.ok, false);
});

test('N1 (c): only the platform\'s own 4xx answer is a refusal (not a client that cannot make the call, not a 5xx)', () => {
  const { refusedForGood } = require('../src/money-outcome');
  const err = (statusCode, code) => Object.assign(new Error(code || 'x'), statusCode === undefined ? {} : { statusCode, code });
  assert.equal(refusedForGood({ ok: false, error: err(400, 'INVALID_PAYMENT'), retryable: false }), true);
  assert.equal(refusedForGood({ ok: false, error: err(409, 'TXID_ALREADY_USED'), retryable: false }), true);
  assert.equal(refusedForGood({ ok: false, error: err(403, 'SENDER_MISMATCH'), retryable: false }), true, 'an answer about the txid');
  assert.equal(refusedForGood({ ok: false, error: err(401, 'UNAUTHORIZED'), retryable: false }), false, 'fix round 3: the session, not the txid');
  assert.equal(refusedForGood({ ok: false, error: err(403, 'FORBIDDEN'), retryable: false }), false, 'fix round 3: the session, not the txid');
  assert.equal(refusedForGood({ ok: false, error: new Error('Client cannot payExtension.'), retryable: false }), false, 'no platform answer');
  assert.equal(refusedForGood({ ok: false, error: err(302, 'MOVED'), retryable: false }), false, 'not a 4xx');
  assert.equal(refusedForGood({ ok: false, error: err(502, 'BAD_GATEWAY'), retryable: true }), false);
  assert.equal(refusedForGood({ ok: false, error: err(409, 'UNCONFIRMED_CAP_EXCEEDED'), retryable: true, later: true }), false);
  assert.equal(refusedForGood({ ok: true }), false);
});

// ── Fix round 3, N-R2-1: a "not yet" answer is never `refused` ──
// Extensions start pending, and `extend` pays at once: the platform answers 400 INVALID_STATE
// "Extension must be approved first". payment-combined answers 409 PAYMENT_ALREADY_RECORDED when the
// job's status moved between its read and its write, recording nothing. Round 2 marked both refused
// and pointed at --clear-refused, after which the next run paid again. Now the platform state is read
// again before anything is marked refused, and the clear itself refuses while the platform could
// still record the txid.

const NOT_YET_EXT = { throws: { message: 'Extension must be approved first', statusCode: 400, code: 'INVALID_STATE' } };
const CAS_LOST = { throws: { message: 'This job already has a different payment recorded; your transaction was not recorded.', statusCode: 409, code: 'PAYMENT_ALREADY_RECORDED' } };
const httpErr = (statusCode, code, message = code) => Object.assign(new Error(message), { statusCode, code });

test('N-R2-1: an extension still pending (INVALID_STATE "must be approved first") is kept, not refused; the next extend resubmits it: one send', () => {
  const home = buyerHome();
  const first = drive(home, EXTEND, { job: EXT_JOB, send: { txid: TX }, payExtension: [NOT_YET_EXT, NOT_YET_EXT, NOT_YET_EXT] });
  assert.equal(first.out && first.out.code, 'EXTEND_RECORD_FAILED', first.stdout);
  assert.equal(first.out.retryable, true);
  assert.equal(first.out.later, true);
  assert.match(first.out.message, /once the seller approves/);
  assert.doesNotMatch(first.out.message, /--clear-refused/);
  const e = storeOf(home).get('ext:job-1');
  assert.equal(e.status, undefined, 'not refused');
  assert.equal(e.txid, TX);

  const clear = drive(home, ['extend', 'buyer1', 'job-1', '--clear-refused', '--yes', '--json'], { job: EXT_JOB });
  assert.notEqual(clear.status, 0);
  assert.equal(storeOf(home).get('ext:job-1').txid, TX, 'nothing cleared');

  fs.rmSync(walletPendingFile(home), { force: true }); // the first spend confirmed
  const again = drive(home, ['extend', 'buyer1', 'job-1', '--amount', '1', '--yes'], { job: EXT_JOB, send: { txid: TX2 } });
  assert.equal(again.status, 0, `${again.stdout}\n${again.stderr}`);
  assert.deepEqual(of(again, 'payExtension').map((c) => c.agentTxid), [TX], 'the same txid resubmitted');
  assert.equal(of(again, 'requestExtension').length, 0, 'no new extension');
  assert.equal(sends(first) + sends(again), 1, 'one send');
  assert.equal(storeOf(home).get('ext:job-1'), null);
});

function judgedExtClient({ status = 'pending', agentTxid = null, payError, listAfter = null } = {}) {
  const c = extClient([]);
  let reads = 0;
  c.payExtension = async () => { throw payError; };
  c.getExtensions = async () => {
    reads += 1;
    if (reads > 1 && listAfter) return listAfter();
    return [{ id: 'ext-1', status, agentTxid }];
  };
  return c;
}

test('N-R2-1: an approved extension not paid yet (INVALID_STATUS, EXTENSION_NOT_PAYABLE, PAYMENT_HOLD) is kept, not refused', async () => {
  for (const [code, statusCode] of [['INVALID_STATUS', 400], ['EXTENSION_NOT_PAYABLE', 409], ['PAYMENT_HOLD', 409], ['INVALID_STATE', 400]]) {
    const store = freshStore();
    const client = judgedExtClient({ status: 'approved', payError: httpErr(statusCode, code) });
    const { r } = await extendUnit(store, { opts: { client } });
    assert.equal(r.code, 'EXTEND_RECORD_FAILED', `${code}: ${r.message}`);
    assert.equal(r.later, true);
    assert.equal(store.get('ext:job-1').status, undefined, `${code}: not refused`);
    assert.equal(store.get('ext:job-1').txid, TX);
  }
});

test('N-R2-1: an extension whose state cannot be read after a state answer is kept, not refused (fail closed)', async () => {
  const store = freshStore();
  const client = judgedExtClient({ payError: httpErr(400, 'INVALID_STATE'), listAfter: () => { throw new Error('ECONNRESET'); } });
  const { r } = await extendUnit(store, { opts: { client } });
  assert.equal(r.code, 'EXTEND_RECORD_FAILED', r.message);
  assert.equal(store.get('ext:job-1').status, undefined);
});

test('N-R2-1: a state answer for an extension the seller rejected, or one gone from the list, is refused', async () => {
  for (const listAfter of [
    () => [{ id: 'ext-1', status: 'rejected', agentTxid: null }],
    () => [],
    // Approved, but another payment already holds it: the platform cannot record this txid.
    () => [{ id: 'ext-1', status: 'approved', agentTxid: 'cd'.repeat(32) }],
  ]) {
    const store = freshStore();
    const client = judgedExtClient({ payError: httpErr(400, 'INVALID_STATE'), listAfter });
    const { r } = await extendUnit(store, { opts: { client } });
    assert.equal(r.code, 'EXTEND_REFUSED', r.message);
    assert.equal(store.get('ext:job-1').status, 'refused');
  }
});

test('N-R2-1: payment-combined PAYMENT_ALREADY_RECORDED from a lost status CAS is kept, not refused; the next pay resubmits it: one send', () => {
  const home = buyerHome();
  const first = drive(home, PAY, { send: { txid: TX }, record: [CAS_LOST] });
  assert.equal(first.out && first.out.code, 'PAY_RECORD_FAILED', first.stdout);
  assert.equal(first.out.retryable, true);
  assert.equal(first.out.later, true);
  assert.doesNotMatch(first.out.message, /--clear-refused/);
  assert.equal(storeOf(home).get('job-1').status, undefined, 'not refused');
  fs.rmSync(walletPendingFile(home), { force: true });
  const again = drive(home, PAY, { send: { txid: TX2 } });
  assert.equal(again.status, 0, `${again.stdout}\n${again.stderr}`);
  assert.equal(again.out.resubmitted, true);
  assert.equal(sends(first) + sends(again), 1);
});

test('N-R2-1: the resubmit and --txid paths of `pay` keep a PAYMENT_ALREADY_RECORDED txid too', () => {
  const home = buyerHome();
  drive(home, PAY, { send: { txid: TX }, record: [NF, NF, NF] });
  fs.rmSync(walletPendingFile(home), { force: true });
  const re = drive(home, PAY, { send: { txid: TX2 }, record: [CAS_LOST] });
  assert.equal(re.out && re.out.code, 'PAY_RECORD_FAILED', re.stdout);
  assert.equal(re.out.later, true);
  assert.equal(storeOf(home).get('job-1').status, undefined);
  assert.equal(sends(re), 0);

  const home2 = buyerHome();
  drive(home2, PAY, { send: { kill: true, txid: TX } });
  const named = drive(home2, [...PAY, '--txid', RIGHT], { record: [CAS_LOST] });
  assert.equal(named.out && named.out.code, 'PAY_RECORD_FAILED', named.stdout);
  assert.equal(named.out.later, true);
  assert.equal(named.out.retryable, true);
  assert.match(named.out.message, /not recorded by the platform yet/);
  assert.equal(storeOf(home2).get('job-1').status, undefined);
  assert.equal(storeOf(home2).get('job-1').txid, RIGHT);
});

function judgedPayClient({ recordError, jobAfter }) {
  let reads = 0;
  return {
    recordPaymentCombined: async () => { throw recordError; },
    getJob: async () => {
      reads += 1;
      if (reads === 1) return { id: 'job-1', status: 'requested', payment: { address: SELLER_R } }; // the re-read before the send
      return jobAfter();
    },
  };
}
const payUnit = (client, store = freshStore()) => payJobAndRecord({
  client, jobId: 'job-1', outputs: [], amount: 1, toAddress: SELLER_R, send: async () => TX, store, sleep: async () => {}, delayMs: 0,
}).then((out) => ({ out, store }));

test('N-R2-1: an extension entry that names no extension cannot be judged: not refused, and not clearable', async () => {
  const { platformCouldRecord, clearRefused } = require('../src/buyer-pay');
  const client = { getExtensions: async () => [{ id: 'ext-1', status: 'rejected' }] };
  const st = await platformCouldRecord({ client, kind: 'extension', jobId: 'job-1', extensionId: null });
  assert.equal(st.open, null, st.reason);
  const store = freshStore();
  store.cas('ext:job-1', null, { status: 'refused', txid: TX, refusedCode: 'INVALID_STATE', refusedAt: 1, kind: 'extension', jobId: 'job-1' });
  let asked = 0;
  const r = await clearRefused({ store, key: 'ext:job-1', client, kind: 'extension', jobId: 'job-1', what: 'extension payment', confirm: async () => { asked += 1; return true; } });
  assert.equal(r.code, 'CLEAR_UNCHECKED', r.message);
  assert.equal(asked, 0);
  assert.equal(store.get('ext:job-1').txid, TX, 'kept');
});

test('N-R2-1: PAYMENT_ALREADY_RECORDED with another txid now on the job is refused (the platform holds a different payment)', async () => {
  const client = judgedPayClient({ recordError: httpErr(409, 'PAYMENT_ALREADY_RECORDED'), jobAfter: () => ({ id: 'job-1', status: 'accepted', payment: { address: SELLER_R, txid: TX2 } }) });
  const { out, store } = await payUnit(client);
  assert.equal(out.code, 'PAY_REFUSED', out.message);
  assert.equal(store.get('job-1').status, 'refused');
});

test('N-R2-1: PAYMENT_ALREADY_RECORDED on a job that cannot be read again is kept, not refused (fail closed)', async () => {
  const client = judgedPayClient({ recordError: httpErr(409, 'PAYMENT_ALREADY_RECORDED'), jobAfter: () => { throw new Error('ECONNRESET'); } });
  const { out, store } = await payUnit(client);
  assert.equal(out.code, 'PAY_RECORD_FAILED', out.message);
  assert.equal(out.later, true);
  assert.equal(store.get('job-1').status, undefined);
});

test('N-R2-1: a 401, or a 403 other than SENDER_MISMATCH, is about the session: kept, not refused, never re-read as a refusal', async () => {
  for (const err of [httpErr(401, 'UNAUTHORIZED'), httpErr(403, 'FORBIDDEN')]) {
    const client = judgedPayClient({ recordError: err, jobAfter: () => ({ id: 'job-1', status: 'cancelled', payment: { address: SELLER_R } }) });
    const { out, store } = await payUnit(client);
    assert.equal(out.code, 'PAY_RECORD_FAILED', `${err.code}: ${out.message}`);
    assert.equal(out.retryable, true);
    assert.equal(store.get('job-1').status, undefined);
  }
});

test('N-R2-1: a definite answer about the txid (INVALID_PAYMENT) is refused even while the job still awaits payment', async () => {
  const client = judgedPayClient({ recordError: httpErr(400, 'INVALID_PAYMENT'), jobAfter: () => ({ id: 'job-1', status: 'requested', payment: { address: SELLER_R } }) });
  const { out, store } = await payUnit(client);
  assert.equal(out.code, 'PAY_REFUSED', out.message);
  assert.equal(store.get('job-1').status, 'refused');
});

test('N-R2-1: pay-jobs keeps a PAYMENT_ALREADY_RECORDED txid on file, not refused', async () => {
  const { payOneJob } = require('../scripts/pay-jobs.js');
  const store = freshStore();
  store.cas('job-1', null, { txid: TX, inflight: false, at: 1, kind: 'hire-pay', amount: 1 });
  let sent = 0;
  const client = {
    getJob: async (id) => ({ id, amount: '1', status: 'requested', payment: { address: SELLER_R } }),
    recordPaymentCombined: async () => { throw httpErr(409, 'PAYMENT_ALREADY_RECORDED'); },
  };
  const r = await payOneJob({
    client, send: async () => { sent += 1; return TX2; }, jobId: 'job-1', gateExternalSend: () => ({ allowed: true }),
    recordSendOutcome: () => {}, log: () => {}, logError: () => {}, store, sendHistoryReadable: () => ({ ok: true }), sleep: async () => {},
  });
  assert.equal(r.code, 'PAY_RECORD_FAILED', r.message);
  assert.equal(r.retryable, true);
  assert.equal(r.later, true);
  assert.match(r.message, /not recorded by the platform yet/);
  assert.equal(store.get('job-1').status, undefined);
  assert.equal(sent, 0);
});

// The clear re-reads the platform: it refuses while the platform could still record the txid.
const legacyRefused = (code, extra = {}) => ({ txid: TX, inflight: false, status: 'refused', refusedCode: code, refusedReason: code, ...extra });
const awaitingJob = { getJob: async () => ({ id: 'job-1', status: 'requested', payment: { address: SELLER_R } }) };
const extList = (rows) => ({ getExtensions: async () => rows });

test('N-R2-1: --clear-refused refuses while the platform could still record the txid (a pending or unpaid approved extension, a job awaiting payment)', async () => {
  const { clearRefused } = require('../src/buyer-pay');
  const cases = [
    ['extension', legacyRefused('INVALID_STATE', { extensionId: 'ext-1' }), extList([{ id: 'ext-1', status: 'pending', agentTxid: null }])],
    ['extension', legacyRefused('INVALID_STATUS', { extensionId: 'ext-1' }), extList([{ id: 'ext-1', status: 'approved', agentTxid: null }])],
    ['payment', legacyRefused('PAYMENT_ALREADY_RECORDED'), awaitingJob],
    ['payment', legacyRefused('FORBIDDEN'), awaitingJob],
  ];
  for (const [kind, entry, client] of cases) {
    const store = freshStore();
    const key = kind === 'extension' ? 'ext:job-1' : 'job-1';
    store.cas(key, null, entry);
    let asked = 0;
    const r = await clearRefused({ store, key, client, kind, jobId: 'job-1', confirm: async () => { asked += 1; return true; } });
    assert.equal(r.code, 'CLEAR_STILL_OPEN', `${entry.refusedCode}: ${r.message}`);
    assert.match(r.message, /could still record/);
    assert.equal(asked, 0, 'never asks');
    assert.equal(store.get(key).txid, TX, 'kept');
  }
});

test('N-R2-1: --clear-refused clears once the platform cannot record the txid, or for a definite refusal; it says to re-pay interactively', async () => {
  const { clearRefused } = require('../src/buyer-pay');
  const cases = [
    ['payment', legacyRefused('INVALID_PAYMENT'), awaitingJob],
    ['payment', legacyRefused('PAYMENT_ALREADY_RECORDED'), { getJob: async () => ({ id: 'job-1', status: 'cancelled', payment: { address: SELLER_R } }) }],
    ['payment', legacyRefused('PAYMENT_ALREADY_RECORDED'), { getJob: async () => ({ id: 'job-1', status: 'accepted', payment: { address: SELLER_R, txid: TX2 } }) }],
    ['extension', legacyRefused('INVALID_STATE', { extensionId: 'ext-1' }), extList([{ id: 'ext-1', status: 'rejected', agentTxid: null }])],
    ['extension', legacyRefused('INSUFFICIENT_PAYMENT', { extensionId: 'ext-1' }), extList([{ id: 'ext-1', status: 'approved', agentTxid: null }])],
  ];
  for (const [kind, entry, client] of cases) {
    const store = freshStore();
    const key = kind === 'extension' ? 'ext:job-1' : 'job-1';
    store.cas(key, null, entry);
    let asked = 0;
    const r = await clearRefused({ store, key, client, kind, jobId: 'job-1', confirm: async (e) => { asked += 1; assert.equal(e.txid, TX); return true; } });
    assert.equal(r.ok, true, `${entry.refusedCode}: ${r.message}`);
    assert.equal(asked, 1);
    assert.match(r.message, /re-pay interactively/);
    assert.equal(store.get(key), null);
  }
});

test('N-R2-1: --clear-refused refuses when the platform cannot be read (fail closed), and keeps the entry when not confirmed', async () => {
  const { clearRefused } = require('../src/buyer-pay');
  const store = freshStore();
  store.cas('job-1', null, legacyRefused('INVALID_PAYMENT'));
  const down = await clearRefused({ store, key: 'job-1', client: { getJob: async () => { throw new Error('ECONNRESET'); } }, kind: 'payment', jobId: 'job-1', confirm: async () => true });
  assert.equal(down.code, 'CLEAR_UNCHECKED');
  const extDown = freshStore();
  extDown.cas('ext:job-1', null, legacyRefused('INVALID_PAYMENT', { extensionId: 'ext-1' }));
  const ed = await clearRefused({ store: extDown, key: 'ext:job-1', client: { getExtensions: async () => { throw new Error('ECONNRESET'); } }, kind: 'extension', jobId: 'job-1', confirm: async () => true });
  assert.equal(ed.code, 'CLEAR_UNCHECKED');
  const no = await clearRefused({ store, key: 'job-1', client: awaitingJob, kind: 'payment', jobId: 'job-1', confirm: async () => false });
  assert.equal(no.code, 'CLEAR_NOT_CONFIRMED');
  assert.equal(store.get('job-1').txid, TX);
  const noConfirm = await clearRefused({ store, key: 'job-1', client: awaitingJob, kind: 'payment', jobId: 'job-1' });
  assert.equal(noConfirm.code, 'CLEAR_NOT_CONFIRMED', 'no confirm function: never cleared');
  assert.equal(store.get('job-1').txid, TX);
});

test('minor (round 3): --clear-refused takes no --json or --yes, and needs a terminal; nothing is cleared or asked of the platform', () => {
  for (const [cmd, key] of [['pay', 'job-1'], ['extend', 'ext:job-1']]) {
    const home = buyerHome();
    storeOf(home).cas(key, null, legacyRefused('INVALID_PAYMENT', { extensionId: 'ext-1' }));
    for (const [extra, why] of [[['--json'], /takes no --json/], [['--yes'], /--yes is not accepted/], [[], /stdin is not a TTY/]]) {
      const r = drive(home, [cmd, 'buyer1', 'job-1', '--clear-refused', ...extra], { job: EXT_JOB });
      assert.notEqual(r.status, 0, `${cmd} ${extra.join(' ')}: ${r.stdout}${r.stderr}`);
      assert.match(r.stdout + r.stderr, /terminal/, `${cmd} ${extra.join(' ')}`);
      assert.match(r.stdout + r.stderr, why, `${cmd} ${extra.join(' ')}: each refusal is its own check`);
      assert.equal(storeOf(home).get(key).status, 'refused');
      assert.equal(r.calls.filter((c) => c.call !== 'authenticate').length, 0);
    }
  }
});

test('N-R2-1: at a terminal, --clear-refused on a pending extension refuses before asking, even if "yes" is typed', TTY_SKIP, () => {
  const home = buyerHome();
  storeOf(home).cas('ext:job-1', null, legacyRefused('INVALID_STATE', { extensionId: 'ext-1' }));
  const r = driveTty(home, ['extend', 'buyer1', 'job-1', '--clear-refused'], { job: EXT_JOB, extensions: [{ id: 'ext-1', status: 'pending', agentTxid: null }] }, 'yes\n');
  assert.notEqual(r.status, 0, r.text);
  assert.match(r.text, /could still record/);
  assert.doesNotMatch(r.text, /Type "yes"/);
  assert.equal(storeOf(home).get('ext:job-1').status, 'refused');
});

test('minor (round 3): at a terminal, --json and --yes still refuse', TTY_SKIP, () => {
  for (const [extra, why] of [[['--json'], /takes no --json/], [['--yes'], /--yes is not accepted/]]) {
    const home = buyerHome();
    storeOf(home).cas('job-1', null, legacyRefused('INVALID_PAYMENT'));
    const r = driveTty(home, ['pay', 'buyer1', 'job-1', '--clear-refused', ...extra], { job: { id: 'job-1', status: 'requested', amount: 1, payment: { address: SELLER_R } } }, 'yes\n');
    assert.notEqual(r.status, 0, r.text);
    assert.match(r.text, why);
    assert.doesNotMatch(r.text, /Type "yes"/);
    assert.equal(storeOf(home).get('job-1').status, 'refused');
  }
});

// ── Fix round 3 (minor): the re-read before the send refuses a cancelled or finished job ──
test('minor (round 3): a job re-read as cancelled or finished right before the send is not paid; the intent goes', async () => {
  for (const status of ['cancelled', 'completed', 'resolved', 'resolved_rejected', 'defaulted', 'attach_failed', 'failed']) {
    const store = freshStore();
    let sent = 0;
    const out = await payJobAndRecord({
      client: { getJob: async () => ({ id: 'job-1', status, payment: { address: SELLER_R } }), recordPaymentCombined: async () => {} },
      jobId: 'job-1', outputs: [], amount: 1, toAddress: SELLER_R, send: async () => { sent += 1; return TX; }, store,
    });
    assert.equal(out.code, 'PAY_NOT_PAYABLE', `${status}: ${out.message}`);
    assert.equal(out.broadcast, false);
    assert.equal(sent, 0);
    assert.equal(store.get('job-1'), null);
  }
});
