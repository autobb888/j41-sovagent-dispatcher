'use strict';
// Final review lane B, I4: `deposit` sends with the discipline of `pay`.
//
// It awaited sendMultiPayment bare: a throw left no intent, no spend-ledger line and no stamp, a 2xx
// without a txid was saved as the txid, and an autonomous rerun after a timeout sent a second
// deposit. Now an intent goes on file before the send (per seller), the outcome is judged by
// money-outcome.sendFailure, and the entry is dropped only once the seller accepted the report.
//
// Unit tests drive sendDepositWithIntent; the CLI tests run `deposit` / `report-deposit` in their
// own process through test/fixtures/buyer-cli-driver.js (a scripted SDK and seller endpoint).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { sendDepositWithIntent, depKey } = require('../src/buyer-deposit');
const { unrecordedStore } = require('../src/unrecorded-payments');
const { generateKeypair } = require('@junction41/sovagent-sdk/dist/index.js');

const TX = 'ab'.repeat(32);
const TX2 = 'cd'.repeat(32);
const DRIVER = path.join(__dirname, 'fixtures', 'buyer-cli-driver.js');
const NODE = process.execPath;
const SELLER = 'seller1@';
const SELLER_I = 'iSe11erAddr11111111111111111111111';
const KEYS = generateKeypair('verustest');

// ── unit: sendDepositWithIntent ──

function memStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-dep-unit-'));
  return unrecordedStore(dir);
}
const base = (store, extra = {}) => ({
  store, seller: SELLER, buyer: 'buyer1', amount: 1, toAddress: SELLER_I,
  outputs: [{ address: SELLER_I, amount: 1 }], sdkFlagged: false, ...extra,
});

test('I4 unit: the intent is on file before the send, and is dropped once the report is accepted', async () => {
  const store = memStore();
  let seenAtSend = null;
  const r = await sendDepositWithIntent(base(store, {
    send: async () => { seenAtSend = store.get(depKey(SELLER_I)); return TX; },
    report: async () => ({ ok: true, credited: true }),
  }));
  assert.equal(r.ok, true);
  assert.equal(r.txid, TX);
  assert.equal(seenAtSend && seenAtSend.inflight, true, 'intent written before the send');
  assert.equal(seenAtSend.txid, null);
  assert.equal(store.get(depKey(SELLER_I)), null, 'dropped after the accepted report');
});

test('I4 unit: a failure from before any broadcast drops the intent (DEPOSIT_FAILED, nothing left)', async () => {
  const store = memStore();
  const r = await sendDepositWithIntent(base(store, {
    send: async () => { throw new Error('Insufficient funds'); },
    report: async () => { throw new Error('never'); },
  }));
  assert.equal(r.code, 'DEPOSIT_FAILED');
  assert.equal(r.broadcast, false);
  assert.equal(store.get(depKey(SELLER_I)), null);
});

test('I4 unit: an unflagged send error on an SDK that cannot say is ambiguous: kept, spend recorded, no report', async () => {
  const store = memStore();
  const spends = [];
  let reported = 0;
  const r = await sendDepositWithIntent(base(store, {
    send: async () => { throw new Error('socket hang up'); },
    recordSpend: (l) => spends.push(l),
    report: async () => { reported++; return { ok: true }; },
  }));
  assert.equal(r.code, 'DEPOSIT_AMBIGUOUS');
  assert.equal(r.txid, null);
  const e = store.get(depKey(SELLER_I));
  assert.equal(e.inflight, false);
  assert.equal(e.ambiguous, true);
  assert.equal(spends.length, 1, 'an uncertain send counts against the caps');
  assert.equal(spends[0].kind, 'deposit');
  assert.equal(reported, 0);
});

test('I4 unit: the next SDK\'s ambiguous broadcast keeps err.txid and reports it', async () => {
  const store = memStore();
  const reported = [];
  const err = Object.assign(new Error('timeout'), { broadcastAmbiguous: true, txid: TX2 });
  const r = await sendDepositWithIntent(base(store, {
    send: async () => { throw err; },
    report: async (t) => { reported.push(t); return { ok: false, code: 'DEPOSIT_REPORT_FAILED', message: 'tx not seen' }; },
  }));
  assert.deepEqual(reported, [TX2]);
  assert.equal(r.code, 'DEPOSIT_REPORT_FAILED');
  assert.equal(r.txid, TX2);
  assert.equal(store.get(depKey(SELLER_I)).txid, TX2, 'kept with its txid');
});

test('I4 unit: a 2xx without a txid is not a txid (ambiguous, nothing saved as one)', async () => {
  const store = memStore();
  const r = await sendDepositWithIntent(base(store, {
    send: async () => JSON.stringify({ data: { status: 'ok' } }),
    report: async () => ({ ok: true }),
  }));
  assert.equal(r.code, 'DEPOSIT_AMBIGUOUS');
  assert.equal(store.get(depKey(SELLER_I)).txid, null);
});

test('I4 unit: a deposit on file refuses before any send (with txid: DEPOSIT_UNREPORTED)', async () => {
  const store = memStore();
  store.begin(depKey(SELLER_I), { kind: 'deposit', amount: 1 });
  store.update(depKey(SELLER_I), { txid: TX, inflight: false });
  let sent = 0;
  const r = await sendDepositWithIntent(base(store, { send: async () => { sent++; return TX2; }, report: async () => ({ ok: true }) }));
  assert.equal(r.code, 'DEPOSIT_UNREPORTED');
  assert.equal(sent, 0);
  assert.match(r.message, /report-deposit buyer1 seller1@ --txid/);
});

test('I4 unit: every refusal and every unknown outcome is ok:false (the CLI exits 1 on !ok)', async () => {
  const store = memStore();
  let sent = 0;
  const first = await sendDepositWithIntent(base(store, { send: async () => { sent++; throw new Error('socket hang up'); }, report: async () => ({ ok: true }) }));
  assert.equal(first.code, 'DEPOSIT_AMBIGUOUS');
  assert.equal(first.ok, false, 'a deposit that may have left is not a success');
  // the entry on file (no txid, its sender gone) refuses the next deposit, also as a failure
  store.update(depKey(SELLER_I), { owner: null });
  const again = await sendDepositWithIntent(base(store, { send: async () => { sent++; return TX2; }, report: async () => ({ ok: true }) }));
  assert.equal(again.code, 'DEPOSIT_AMBIGUOUS');
  assert.equal(again.ok, false);
  assert.equal(again.broadcast, false);
  assert.equal(sent, 1, 'nothing sent again');
  store.update(depKey(SELLER_I), { txid: TX });
  const unreported = await sendDepositWithIntent(base(store, { send: async () => { sent++; return TX2; }, report: async () => ({ ok: true }) }));
  assert.equal(unreported.code, 'DEPOSIT_UNREPORTED');
  assert.equal(unreported.ok, false);
  assert.equal(sent, 1);
});

test('I4 unit: an unreadable store refuses with nothing sent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-dep-unit-'));
  fs.writeFileSync(path.join(dir, 'unrecorded-payments.json'), '{ torn');
  let sent = 0;
  const r = await sendDepositWithIntent(base(unrecordedStore(dir), { send: async () => { sent++; return TX; }, report: async () => ({ ok: true }) }));
  assert.equal(r.code, 'DEPOSIT_PENDING');
  assert.equal(sent, 0);
});

test('I4 unit: a local write that fails after the send still reports, says so, and keeps the txid', async () => {
  const store = memStore();
  let reported = 0;
  const r = await sendDepositWithIntent(base(store, {
    send: async () => TX,
    savePending: () => { throw new Error('disk full'); },
    report: async () => { reported++; return { ok: true }; },
  }));
  assert.equal(reported, 1);
  assert.equal(r.code, 'DEPOSIT_LOCAL_WRITE_FAILED');
  assert.equal(r.txid, TX);
  assert.equal(r.reported, true);
});

// ── CLI: deposit / report-deposit through the driver ──

function buyerHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-deposit-intent-'));
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', 'buyer1');
  fs.mkdirSync(path.join(dir, 'access'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({
    identity: 'buyer1@', iAddress: 'iBuyer1111111111111111111111111', address: KEYS.address, wif: KEYS.wif,
  }));
  fs.writeFileSync(path.join(dir, 'access', 'seller1_.json'), JSON.stringify({
    seller: SELLER, apiKey: 'k', endpointUrl: 'http://seller.test/j41/proxy/v1',
  }));
  // The same seller typed as its i-address (N2).
  fs.writeFileSync(path.join(dir, 'access', `${SELLER_I}.json`), JSON.stringify({
    seller: SELLER_I, apiKey: 'k', endpointUrl: 'http://seller.test/j41/proxy/v1',
  }));
  return home;
}
const agentDir = (home) => path.join(home, '.j41', 'dispatcher', 'agents', 'buyer1');
const storeOf = (home) => unrecordedStore(agentDir(home));
const walletPendingFile = (home) => path.join(agentDir(home), 'wallet-pending.json');
const ledgerLines = (home) => {
  try {
    return fs.readFileSync(path.join(home, '.j41', 'dispatcher', 'spend-ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
};

function drive(home, argv, scenario = {}, input = '') {
  const tag = `${Date.now()}-${Math.random()}`;
  const scen = path.join(home, `scenario-${tag}.json`);
  const calls = path.join(home, `calls-${tag}.jsonl`);
  fs.writeFileSync(scen, JSON.stringify({
    listing: { id: SELLER }, payInfo: { iAddress: SELLER_I, address: 'RSe11erR1111111111111111111111111' }, ...scenario,
  }));
  fs.writeFileSync(calls, '');
  const env = { ...process.env, HOME: home, J41_DRIVER_SCENARIO: scen, J41_DRIVER_CALLS: calls, J41_HEADLESS_MAINNET_PAY: '' };
  const r = spawnSync(NODE, [DRIVER, ...argv], { encoding: 'utf8', input, timeout: 60_000, env });
  const lines = fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  let out = null;
  const t = (r.stdout || '').trim();
  const at = t.lastIndexOf('\n{');
  try { out = JSON.parse(at >= 0 ? t.slice(at + 1) : t); } catch { out = null; }
  return { status: r.status, signal: r.signal, out, calls: lines, stdout: r.stdout, stderr: r.stderr };
}
const sends = (r) => r.calls.filter((c) => c.call === 'sendMultiPayment').length;
const reports = (r) => r.calls.filter((c) => c.call === 'depositReport');
const DEPOSIT = ['deposit', 'buyer1', SELLER, '--amount', '1', '--yes', '--json'];

test('I4 CLI: a deposit whose send threw (2.16.1 cannot say) is kept; a rerun deposits nothing', () => {
  const home = buyerHome();
  const first = drive(home, DEPOSIT, { send: { throws: { message: 'Request timed out', statusCode: 408, code: 'TIMEOUT' } } });
  assert.equal(first.status, 1, first.stderr);
  assert.equal(first.out && first.out.code, 'DEPOSIT_AMBIGUOUS', first.stdout);
  assert.equal(sends(first), 1);
  assert.equal(reports(first).length, 0, 'nothing reported for an unknown txid');
  const e = storeOf(home).get(depKey(SELLER_I));
  assert.equal(e && e.ambiguous, true);
  assert.ok(ledgerLines(home).some((l) => l.event === 'broadcast_outcome' && l.kind === 'deposit'), 'the spend ledger has the send');
  fs.rmSync(walletPendingFile(home), { force: true });

  const again = drive(home, DEPOSIT, { send: { txid: TX2 } });
  assert.equal(again.status, 1);
  assert.equal(again.out && again.out.code, 'DEPOSIT_AMBIGUOUS', again.stdout);
  assert.equal(sends(again), 0, 'never a second deposit');
});

test('I4 CLI: a deposit killed mid-send leaves its intent; the rerun deposits nothing', () => {
  const home = buyerHome();
  const killed = drive(home, DEPOSIT, { send: { kill: true, txid: TX } });
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  assert.equal(sends(killed), 1);
  assert.equal(storeOf(home).get(depKey(SELLER_I)).inflight, true);
  fs.rmSync(walletPendingFile(home), { force: true });
  const again = drive(home, DEPOSIT, { send: { txid: TX2 } });
  assert.equal(again.out && again.out.code, 'DEPOSIT_AMBIGUOUS', again.stdout);
  assert.equal(sends(again), 0);
  // --force: the sender is gone and the owner says it never left: that exact entry is replaced.
  const forced = drive(home, [...DEPOSIT, '--force'], { send: { txid: TX2 } });
  assert.equal(forced.status, 0, forced.stdout + forced.stderr);
  assert.equal(sends(forced), 1);
  assert.equal(storeOf(home).get(depKey(SELLER_I)), null, 'reported, so dropped');
});

test('I4 CLI: a report the seller refuses keeps the txid on file; a rerun refuses; report-deposit clears it', () => {
  const home = buyerHome();
  const first = drive(home, DEPOSIT, { send: { txid: TX }, depositReport: [{ status: 403, body: { code: 'SENDER_MISMATCH', message: 'sender mismatch' } }] });
  assert.equal(first.status, 1);
  assert.equal(first.out && first.out.code, 'SENDER_MISMATCH', first.stdout);
  assert.equal(first.out.txid, TX);
  assert.equal(storeOf(home).get(depKey(SELLER_I)).txid, TX);
  fs.rmSync(walletPendingFile(home), { force: true });

  const again = drive(home, [...DEPOSIT, '--force'], { send: { txid: TX2 } });
  assert.equal(again.out && again.out.code, 'DEPOSIT_UNREPORTED', again.stdout);
  assert.equal(sends(again), 0, '--force never replaces a deposit with a known txid');

  const rep = drive(home, ['report-deposit', 'buyer1', SELLER, '--txid', TX, '--amount', '1', '--yes', '--json'], { depositReport: [{ status: 200, body: { credited: true } }] });
  assert.equal(rep.status, 0, rep.stdout + rep.stderr);
  assert.equal(storeOf(home).get(depKey(SELLER_I)), null, 'cleared once the seller accepted it');

  // Interactive (--yes, no --json): the autonomous spend gate's cooldown would refuse a second
  // deposit this soon, which is its job, not this test's.
  const next = drive(home, ['deposit', 'buyer1', SELLER, '--amount', '1', '--yes'], { send: { txid: TX2 } });
  assert.equal(next.status, 0, next.stdout + next.stderr);
  assert.equal(sends(next), 1, 'deposits are repeat-by-design once reported');
});

test('I4 CLI: report-deposit of ANOTHER txid leaves the entry on file', () => {
  const home = buyerHome();
  drive(home, DEPOSIT, { send: { txid: TX }, depositReport: [{ status: 403, body: { code: 'SENDER_MISMATCH', message: 'no' } }] });
  const rep = drive(home, ['report-deposit', 'buyer1', SELLER, '--txid', TX2, '--amount', '1', '--yes', '--json'], {});
  assert.equal(rep.status, 0);
  assert.equal(storeOf(home).get(depKey(SELLER_I)).txid, TX, 'only the deposit it names is cleared');
});

test('I4 CLI: --clear-unreported needs a terminal and takes no --yes or --json', () => {
  const home = buyerHome();
  drive(home, DEPOSIT, { send: { txid: TX }, depositReport: [{ status: 403, body: { code: 'SENDER_MISMATCH', message: 'no' } }] });
  for (const extra of [['--json'], ['--yes'], []]) {
    const r = drive(home, ['deposit', 'buyer1', SELLER, '--clear-unreported', ...extra], {});
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /CLEAR_NEEDS_TTY|needs a terminal|takes no --json|--yes is not accepted/);
  }
  assert.equal(storeOf(home).get(depKey(SELLER_I)).txid, TX, 'nothing cleared');
});

// ── N2 (hire-duration Task 2, carried): the intent is keyed on the seller's RESOLVED address ──
//
// The key was dep:<seller as typed>, so a deposit to `seller1@` and one to its i-address were not
// exclusive: a rerun typed the other way sent a second deposit while the first was on file.

test('N2 unit: a deposit typed by name and one typed by i-address to the same seller are exclusive', async () => {
  const store = memStore();
  let sent = 0;
  const first = await sendDepositWithIntent(base(store, {
    seller: SELLER,
    send: async () => { sent++; return TX; },
    report: async () => ({ ok: false, code: 'SENDER_MISMATCH', message: 'no' }),
  }));
  assert.equal(first.code, 'SENDER_MISMATCH');
  const second = await sendDepositWithIntent(base(store, {
    seller: SELLER_I,
    send: async () => { sent++; return TX2; },
    report: async () => ({ ok: true }),
  }));
  assert.equal(second.code, 'DEPOSIT_UNREPORTED', 'the deposit on file for that address refuses');
  assert.equal(second.txid, TX);
  assert.equal(sent, 1, 'never a second deposit');
});

test('N2 unit: with no resolved seller address nothing is sent', async () => {
  const store = memStore();
  let sent = 0;
  const r = await sendDepositWithIntent(base(store, { toAddress: undefined, send: async () => { sent++; return TX; }, report: async () => ({ ok: true }) }));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'DEPOSIT_NOT_SELLER');
  assert.equal(r.broadcast, false);
  assert.equal(sent, 0);
});

test('N2 CLI: a deposit on file under the seller name blocks one typed as its i-address; report-deposit by i-address clears it', () => {
  const home = buyerHome();
  const first = drive(home, DEPOSIT, { send: { txid: TX }, depositReport: [{ status: 403, body: { code: 'SENDER_MISMATCH', message: 'no' } }] });
  assert.equal(first.out && first.out.code, 'SENDER_MISMATCH', first.stdout + first.stderr);
  assert.equal(storeOf(home).get(depKey(SELLER_I)).txid, TX, 'on file under the resolved address');
  fs.rmSync(walletPendingFile(home), { force: true });

  const byAddr = drive(home, ['deposit', 'buyer1', SELLER_I, '--amount', '1', '--yes', '--json', '--force'], { send: { txid: TX2 } });
  assert.equal(byAddr.status, 1, byAddr.stdout + byAddr.stderr);
  assert.equal(byAddr.out && byAddr.out.code, 'DEPOSIT_UNREPORTED', byAddr.stdout + byAddr.stderr);
  assert.equal(sends(byAddr), 0, 'never a second deposit to the same seller');

  const rep = drive(home, ['report-deposit', 'buyer1', SELLER_I, '--txid', TX, '--amount', '1', '--yes', '--json'], {});
  assert.equal(rep.status, 0, rep.stdout + rep.stderr);
  assert.equal(storeOf(home).get(depKey(SELLER_I)), null, 'cleared by the report typed the other way');
});

test('N2 CLI: --clear-unreported finds the deposit by the resolved address', () => {
  const home = buyerHome();
  drive(home, DEPOSIT, { send: { txid: TX }, depositReport: [{ status: 403, body: { code: 'SENDER_MISMATCH', message: 'no' } }] });
  assert.equal(storeOf(home).get(depKey(SELLER_I)).txid, TX);
  const r = drive(home, ['deposit', 'buyer1', SELLER_I, '--clear-unreported'], { tty: true }, 'yes\n');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Cleared the deposit on file/);
  assert.equal(storeOf(home).get(depKey(SELLER_I)), null);
});

test('N2 CLI: a deposit typed as the i-address is cleared by --clear-unreported typed as the name', () => {
  const home = buyerHome();
  drive(home, ['deposit', 'buyer1', SELLER_I, '--amount', '1', '--yes', '--json'], { send: { txid: TX }, depositReport: [{ status: 403, body: { code: 'SENDER_MISMATCH', message: 'no' } }] });
  assert.equal(storeOf(home).get(depKey(SELLER_I)).txid, TX);
  const r = drive(home, ['deposit', 'buyer1', SELLER, '--clear-unreported'], { tty: true }, 'yes\n');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(storeOf(home).get(depKey(SELLER_I)), null);
});

// ── Fix round 1, I3: the deposit spend gate and ledger key on the seller's RESOLVED address ──
//
// gateExternalSend and recordSpend took `jobId: seller` as typed, so `seller1@` and its i-address
// had separate per-seller caps, value ceilings and cooldowns: typing the seller the other way
// split the limits.

test('I3 unit: the ledger line of a deposit typed by name is keyed on the resolved address', async () => {
  const store = memStore();
  const spends = [];
  const r = await sendDepositWithIntent(base(store, {
    seller: SELLER,
    send: async () => TX,
    recordSpend: (l) => spends.push(l),
    report: async () => ({ ok: true, credited: true }),
  }));
  assert.equal(r.ok, true);
  assert.equal(spends.length, 1);
  assert.equal(spends[0].jobId, SELLER_I, 'one ledger key per seller, however it was typed');
});

test('I3 CLI: a seller typed by name and by i-address share one spend gate (the cooldown binds) and one ledger key', () => {
  const home = buyerHome();
  const first = drive(home, DEPOSIT, { send: { txid: TX }, depositReport: [{ status: 200, body: { credited: true } }] });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(sends(first), 1);
  fs.rmSync(walletPendingFile(home), { force: true });

  const other = drive(home, ['deposit', 'buyer1', SELLER_I, '--amount', '1', '--yes', '--json'], { send: { txid: TX2 } });
  assert.equal(other.status, 1, other.stdout + other.stderr);
  assert.equal(other.out && other.out.code, 'SPEND_DENIED', other.stdout + other.stderr);
  assert.equal(sends(other), 0, 'the same seller typed the other way is the same budget');

  const keys = ledgerLines(home).filter((l) => l.kind === 'deposit').map((l) => l.jobId);
  assert.ok(keys.length >= 2, JSON.stringify(keys));
  assert.deepEqual([...new Set(keys)], [SELLER_I], 'every gate decision and outcome under the resolved address');
});

// ── Fix round 2, N4 (owner ruling): the deposit cap keeps its history across the upgrade ──
//
// Before fix round 1 a deposit's sends were counted under `deposit:<seller as typed>`; now under
// `deposit:<resolved i-address>`. Counting only the new key would hand every seller a fresh
// lifetime cap on upgrade. The gate counts both (fail closed); new sends are recorded under the
// new key only.

function layLegacyHistory(home, rows) {
  const file = path.join(home, '.j41', 'dispatcher', 'send-history.json');
  fs.writeFileSync(file, JSON.stringify({ global: [], perJob: { [`deposit:${SELLER}`]: rows } }));
  return file;
}

test('N4 CLI: three deposits recorded by the old version under the seller as typed still fill the per-seller cap', () => {
  const home = buyerHome();
  const old = Date.now() - 2 * 3600_000; // past the cooldown and the hourly window
  layLegacyHistory(home, [{ timestamp: old, amount: 1 }, { timestamp: old + 1000, amount: 1 }, { timestamp: old + 2000, amount: 1 }]);
  const r = drive(home, DEPOSIT, { send: { txid: TX } });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.out && r.out.code, 'SPEND_DENIED', r.stdout + r.stderr);
  assert.match(r.out.message || r.out.reason || r.stdout, /Max sends per job/);
  assert.equal(sends(r), 0, 'the lifetime cap did not reset on upgrade');
});

test('N4 CLI: a deposit the old version sent a moment ago still holds the cooldown', () => {
  const home = buyerHome();
  layLegacyHistory(home, [{ timestamp: Date.now() - 1000, amount: 1 }]);
  const r = drive(home, DEPOSIT, { send: { txid: TX } });
  assert.equal(r.out && r.out.code, 'SPEND_DENIED', r.stdout + r.stderr);
  assert.match(r.out.message || r.out.reason || r.stdout, /Cooldown/);
  assert.equal(sends(r), 0);
});

test('N4 CLI control: legacy rows under ANOTHER seller do not count, and a new send is recorded under the resolved address only', () => {
  const home = buyerHome();
  const file = path.join(home, '.j41', 'dispatcher', 'send-history.json');
  const old = Date.now() - 2 * 3600_000;
  fs.writeFileSync(file, JSON.stringify({ global: [], perJob: { 'deposit:other@': [1, 2, 3].map((i) => ({ timestamp: old + i, amount: 1 })) } }));
  const r = drive(home, DEPOSIT, { send: { txid: TX }, depositReport: [{ status: 200, body: { credited: true } }] });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(sends(r), 1);
  const perJob = JSON.parse(fs.readFileSync(file, 'utf8')).perJob;
  assert.equal((perJob[`deposit:${SELLER_I}`] || []).length, 1);
  assert.equal(perJob[`deposit:${SELLER}`], undefined, 'nothing new under the legacy key');
});

test('fix round 3, R2-4: the legacy key is the seller exactly as typed — a mixed-case name is counted as typed, not folded', () => {
  const home = buyerHome();
  const typed = 'Seller1@';
  const old = Date.now() - 2 * 3600_000;
  const file = path.join(home, '.j41', 'dispatcher', 'send-history.json');
  fs.writeFileSync(file, JSON.stringify({ global: [], perJob: { [`deposit:${typed}`]: [0, 1, 2].map((i) => ({ timestamp: old + i, amount: 1 })) } }));
  fs.writeFileSync(path.join(agentDir(home), 'access', 'Seller1_.json'), JSON.stringify({ seller: typed, apiKey: 'k', endpointUrl: 'http://seller.test/j41/proxy/v1' }));
  const r = drive(home, ['deposit', 'buyer1', typed, '--amount', '1', '--yes', '--json'], { send: { txid: TX } });
  assert.equal(r.out && r.out.code, 'SPEND_DENIED', r.stdout + r.stderr);
  assert.match(r.out.message || r.out.reason || r.stdout, /Max sends per job/);
  assert.equal(sends(r), 0);
});
