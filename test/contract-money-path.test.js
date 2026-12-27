'use strict';
// 2B wiring fix wave (W2): the buyer's money path, through cli.js's own client, the vendored SDK and loopback HTTP, under
// Junction41's real rules (test/helpers/j41-rules.js). The wiring audit of 2026-12-15 found each of these in the running
// dispatcher: a purchase blocked by a spend long confirmed (2), a paid top-up
// dropped on a passing error (5), a late first payment never refunded (6), a purchase ended by a brief outage (7).
const nodeTest = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-money-path-'));
process.env.HOME = TEST_HOME;
process.env.NODE_ENV = 'test';
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const SP = require('../src/spend-policy');
const { unknownPayments, unreportedPayments } = require('../src/access-contract-buyer');
const { buyerView } = require('../src/harness-owner');
const { E } = require('./helpers/j41-rules');
const { wired, wiredActive } = require('./helpers/wired-buyer');

// A test that hangs fails by itself, not the whole file. The first one takes a second of computing, which is 13 on a computer that does twelve things at once.
const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
const TXID = () => crypto.randomBytes(32).toString('hex');
const OFF = { approvals: { forContract: () => null }, autoTopUp: { status: () => null } };
const tick = () => new Promise((r) => setTimeout(r, 5));
async function until(fn, what, ms = 8000) {
  for (const t0 = Date.now(); ;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`); await tick(); }
}
/** Time passes for the spend gate: every recorded send moves a minute back (past its 30-second cooldown). */
function ageSends() {
  const h = SP.loadSendHistory();
  for (const r of h.global || []) r.timestamp -= 60_000;
  for (const list of Object.values(h.perJob || {})) for (const r of list) r.timestamp -= 60_000;
  SP.saveSendHistory(h);
}
const topUp = (w, amount = '1') => { ageSends(); return w.engine.topUp(w.localId, amount); };
const credited = (w) => (w.w.records.get(w.id).credited || []).map((c) => c.kind);

nodeTest.beforeEach(() => SP._resetDispatcherRateLimit(false));

// ── audit 2 (engine half): the wallet's pending spend is asked, and awaited ──

test('audit 2: the earlier spend has confirmed (the wallet answers null, later): the purchase pays at once', async (t) => {
  const w = await wired(t);
  let asked = 0;
  w.walletPending = async () => { asked += 1; await tick(); return null; };
  const { localId } = w.buy();
  const t0 = w.clock;
  assert.equal(await w.engine.whenDone(localId), 'active');
  assert.equal(asked, 1);
  assert.ok(w.clock - t0 < 60, 'no wait');
  assert.equal(w.sends.length, 1);
});

test('audit 2: a spend still in flight holds the payment until it clears; a wallet that cannot say holds it too', async (t) => {
  const w = await wired(t);
  let asked = 0;
  w.walletPending = async () => {
    asked += 1;
    if (asked === 1) return { txid: TXID(), at: Date.now() };
    if (asked === 2) throw new Error('wallet-pending.json is unreadable');
    return null;
  };
  const { localId } = w.buy();
  assert.equal(await w.engine.whenDone(localId), 'active');
  assert.equal(asked, 3);
  assert.equal(w.sends.length, 1, 'sent once, after the wallet said nothing is in flight');
});

test('audit 2: a wallet held past the time to pay ends the purchase, nothing sent', async (t) => {
  const w = await wired(t);
  w.walletPending = async () => ({ txid: TXID(), at: Date.now() });
  const { localId } = w.buy();
  assert.equal(await w.engine.whenDone(localId), 'gate_refused');
  assert.equal(w.store.get(localId).outcomeReason, 'wallet_pending');
  assert.equal(w.sends.length, 0);
});

test('an accepted contract whose time to pay has passed is never paid (the dispatcher was away)', async (t) => {
  const w = await wired(t);
  w.walletPending = () => new Promise(() => {}); // held: the dispatcher stops before it pays
  const { localId } = w.buy();
  await until(() => w.store.get(localId).step === 'pay', 'accepted');
  w.kill();
  w.walletPending = async () => null;
  w.clock += 3600;
  w.engine.start();
  assert.equal(await w.engine.whenDone(localId), 'expired_unpaid');
  assert.equal(w.sends.length, 0);
});

// ── audit 5: a paid top-up is never dropped on a passing answer ──

const PASSING = [
  ['TX_VERIFICATION_FAILED', () => E(400, 'TX_VERIFICATION_FAILED', 'Could not verify the transaction, try again later')],
  ['TX_NOT_FOUND', () => E(400, 'TX_NOT_FOUND', 'Transaction not found on blockchain')],
  ['TX_NOT_CONFIRMABLE', () => E(400, 'TX_NOT_CONFIRMABLE', 'The transaction is in a block that is no longer on the chain')],
  ['UNAUTHORIZED', () => E(401, 'UNAUTHORIZED', 'Authentication required')],
  ['TIMEOUT', () => E(408, 'REQUEST_TIMEOUT', 'Request timed out')],
];
for (const [name, answer] of PASSING) {
  test(`audit 5: a top-up report answered ${name} is reported again until Junction41 takes it, across a restart`, async (t) => {
    let left = 5;
    const w = await wiredActive(t, { rules: { payment: (c, b) => (b.kind === 'topup' && (left -= 1) >= 0 ? answer() : null) } });
    const r = await topUp(w);
    assert.equal(r.reported, false, 'the first tries did not land');
    const tu = w.rec().topups[0];
    assert.ok(!tu.failed, 'not given up: the money is out');
    assert.equal(tu.txid, r.txid);
    w.restart();
    w.engine.start();
    await until(() => w.rec().topups[0].reported, 'reported');
    assert.deepEqual(credited(w), ['initial', 'topup']);
    assert.equal(w.sends.length, 2, 'sent once');
    assert.deepEqual(unreportedPayments(w.rec()), []);
  });
}

test('audit 5: the first payment too: a passing refusal is not an answer', async (t) => {
  let left = 4;
  const w = await wired(t, { rules: { payment: () => ((left -= 1) >= 0 ? E(400, 'TX_VERIFICATION_FAILED') : null) } });
  const { localId } = w.buy();
  assert.equal(await w.engine.whenDone(localId), 'active');
  assert.equal(w.sends.length, 1);
});

test('audit 5: an unreported top-up shows in the contracts view with its transaction and Junction41\'s last answer; the owner can name it by hand', async (t) => {
  let answer = () => E(400, 'TX_NOT_FOUND');
  const w = await wiredActive(t, { rules: { payment: (c, b) => (b.kind === 'topup' ? answer() : null) }, world: { sleep: () => new Promise((r) => setTimeout(r, 20)) } });
  const { txid } = await topUp(w);
  const view = buyerView(w.rec(), OFF);
  assert.equal(view.paymentUnreported.length, 1);
  const { at, attempts, ...shown } = view.paymentUnreported[0];
  assert.ok(Number.isInteger(at) && attempts >= 3);
  assert.deepEqual(shown, { kind: 'topup', topup: 0, txid, amount: '1', fee: '0.05', to: w.rec().pay, answer: 'TX_NOT_FOUND' });
  answer = () => null;
  const out = await w.engine.settlePayment(w.localId, { topup: 0, txid });
  assert.equal(out.settled, 'sent');
  await until(() => w.rec().topups[0].reported, 'reported');
  assert.deepEqual(credited(w), ['initial', 'topup']);
  assert.deepEqual(buyerView(w.rec(), OFF).paymentUnreported, []);
  assert.equal(SP.loadSendHistory().perJob[`contract:${w.localId}`].length, 2, 'counted once');
});

test('audit 5: a top-up named with another transaction while it is being reported: the new one is reported, an old answer changes nothing', async (t) => {
  let hold = null;
  const right = TXID();
  const w = await wiredActive(t, { rules: { payment: (c, b) => (b.kind === 'topup' && b.txid !== right ? (hold ? E(400, 'INVALID_PAYMENT') : E(400, 'TX_NOT_FOUND')) : null) },
    world: { sleep: () => new Promise((r) => setTimeout(r, 20)) } });
  await topUp(w);
  hold = true; // whatever is said of the old one from here on is final, and must not touch the new one
  await w.engine.settlePayment(w.localId, { topup: 0, txid: right });
  await until(() => w.rec().topups[0].reported, 'reported');
  const tu = w.rec().topups[0];
  assert.equal(tu.txid, right);
  assert.ok(!tu.unknown && !tu.failed);
});

test('audit 5: "not sent" is taken for a payment Junction41 cannot find, and for no other that went out', async (t) => {
  let code = 'TX_VERIFICATION_FAILED';
  const w = await wiredActive(t, { rules: { payment: (c, b) => (b.kind === 'topup' ? E(400, code) : null) }, world: { sleep: () => new Promise((r) => setTimeout(r, 20)) } });
  await topUp(w);
  await assert.rejects(w.engine.settlePayment(w.localId, { topup: 0, sent: false }), { code: 'payment_sent' });
  assert.ok(!w.rec().topups[0].failed);
  code = 'TX_NOT_FOUND'; // the transaction was dropped: it never mined
  await until(() => w.rec().topups[0].reportError === 'TX_NOT_FOUND', 'the new answer');
  assert.deepEqual(await w.engine.settlePayment(w.localId, { topup: 0, sent: false }), { settled: 'not_sent' });
  const tries = w.reports.length;
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(w.reports.length, tries, 'no longer reported');
  assert.match(w.rec().topups[0].failed, /owner: not sent/);
});

test('audit 5: a final refusal of a top-up that went out goes to the owner with its transaction, and no other top-up is sent until it is settled', async (t) => {
  const w = await wiredActive(t, { rules: { payment: (c, b) => (b.kind === 'topup' ? E(403, 'SENDER_MISMATCH') : null) } });
  const r = await topUp(w);
  assert.equal(r.reported, false);
  const p = unknownPayments(w.rec());
  assert.equal(p.length, 1, 'in the owner\'s queue and the contracts view');
  assert.equal(p[0].txid, r.txid);
  assert.equal(p[0].refused, 'SENDER_MISMATCH');
  await assert.rejects(topUp(w), { code: 'topup_in_progress' });
  assert.equal(w.sends.length, 2);
  w.server.rules.payment = null;
  await w.engine.settlePayment(w.localId, { topup: 0, txid: r.txid });
  assert.equal(w.rec().topups[0].reported, true);
});

test('audit 5: a first payment Junction41 refuses for good goes to the owner with its transaction, never silently', async (t) => {
  const w = await wired(t, { rules: { payment: () => E(403, 'SENDER_MISMATCH') } });
  const { localId } = w.buy();
  assert.equal(await w.engine.whenDone(localId), null);
  const p = unknownPayments(w.store.get(localId));
  assert.equal(p.length, 1);
  assert.equal(p[0].refused, 'SENDER_MISMATCH');
  assert.match(p[0].txid, /^[0-9a-f]{64}$/);
  w.server.rules.payment = null;
  await w.engine.settlePayment(localId, { txid: p[0].txid });
  assert.equal(await w.engine.whenDone(localId), 'active');
});

test('audit 5: a payment still unreported after a dozen tries is in the owner\'s queue, with what Junction41 says', async (t) => {
  const w = await wiredActive(t, { rules: { payment: (c, b) => (b.kind === 'topup' ? E(400, 'TX_NOT_FOUND') : null) } });
  const { txid } = await topUp(w);
  assert.deepEqual(unknownPayments(w.rec()), [], 'not at first: it is being reported');
  await until(() => w.rec().topups[0].reportAttempts >= 12, 'a dozen tries');
  const [p] = unknownPayments(w.rec());
  assert.equal(p.txid, txid);
  assert.equal(p.refused, 'TX_NOT_FOUND');
  w.engine.stop();
});

test('audit 5: a top-up given up by an earlier version on a passing answer is reported again at start; one refused for good is the owner\'s', async (t) => {
  const w = await wiredActive(t);
  const gone = TXID();
  const wrong = TXID();
  w.store.update(w.localId, (r) => { r.topups = [
    { amount: '1', fee: '0.05', at: 1, txid: gone, reportError: 'TX_VERIFICATION_FAILED', failed: 'report: TX_VERIFICATION_FAILED' },
    { amount: '2', fee: '0.1', at: 2, txid: wrong, reportError: 'SENDER_MISMATCH', failed: 'report: SENDER_MISMATCH' },
    { amount: '3', fee: '0.15', at: 3, txid: null, failed: 'wallet: no funds' },
  ]; });
  w.store.flush();
  w.restart();
  w.engine.start();
  await until(() => w.rec().topups[0].reported, 'reported');
  const p = unknownPayments(w.rec());
  assert.deepEqual(p.map((x) => [x.topup, x.txid, x.refused]), [[1, wrong, 'SENDER_MISMATCH']]);
  assert.equal(w.rec().topups[2].failed, 'wallet: no funds', 'never sent: stays failed');
});

test('audit 5: a txid the owner names that another payment has used goes back to the owner, never counted as reported', async (t) => {
  const used = TXID();
  const w = await wiredActive(t, { rules: { payment: (c, b) => (b.txid === used ? E(409, 'TXID_ALREADY_USED') : b.kind === 'topup' ? E(400, 'TX_NOT_FOUND') : null) }, world: { sleep: () => new Promise((r) => setTimeout(r, 20)) } });
  await topUp(w);
  await w.engine.settlePayment(w.localId, { topup: 0, txid: used });
  const [p] = unknownPayments(w.rec());
  assert.equal(p.refused, 'TXID_ALREADY_USED');
  assert.ok(!w.rec().topups[0].reported);
});

test('audit 5: the first payment, dropped by the network: "not sent" ends the purchase once Junction41 finds no such transaction', async (t) => {
  let code = 'TX_VERIFICATION_FAILED';
  const w = await wired(t, { rules: { payment: () => E(400, code) }, world: { sleep: () => new Promise((r) => setTimeout(r, 20)) } });
  const { localId } = w.buy();
  await until(() => w.store.get(localId).reportError === 'TX_VERIFICATION_FAILED', 'reported once');
  await assert.rejects(w.engine.settlePayment(localId, { sent: false }), { code: 'payment_sent' });
  code = 'TX_NOT_FOUND';
  await until(() => w.store.get(localId).reportError === 'TX_NOT_FOUND', 'the new answer');
  const done = w.engine.whenDone(localId);
  assert.deepEqual(await w.engine.settlePayment(localId, { sent: false }), { settled: 'not_sent' });
  assert.equal(await done, 'expired_unpaid');
  const tries = w.reports.length;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(w.reports.length, tries, 'no longer reported');
  assert.equal(w.store.get(localId).outcomeReason, 'payment_not_sent');
});

test('audit 5: the first payment being reported is named by hand: the new transaction is reported, counted once', async (t) => {
  const right = TXID();
  const w = await wired(t, { rules: { payment: (c, b) => (b.txid === right ? null : E(400, 'TX_NOT_FOUND')) }, world: { sleep: () => new Promise((r) => setTimeout(r, 20)) } });
  const { localId } = w.buy();
  await until(() => w.store.get(localId).reportError === 'TX_NOT_FOUND', 'reported once');
  const done = w.engine.whenDone(localId);
  await w.engine.settlePayment(localId, { txid: right });
  assert.equal(await done, 'active');
  assert.equal(SP.loadSendHistory().perJob[`contract:${localId}`].length, 1);
});

test('audit 5: every view says a payment is not credited yet: the CLI\'s list, the TUI, the web, and the approvals queue with the choices the engine takes', async (t) => {
  const { createApprovals } = require('../src/harness-approvals');
  const web = require('../src/web/app.js');
  const tui = require('../src/tui/owner-screens');
  const w = await wiredActive(t, { rules: { payment: (c, b) => (b.kind === 'topup' ? E(400, 'TX_VERIFICATION_FAILED') : null) } });
  const { txid } = await topUp(w);
  const c = buyerView(w.rec(), OFF);
  const textOf = (n) => (n === null || n === undefined ? '' : typeof n === 'object' ? (Array.isArray(n) ? n : n.children || n.kids || Object.values(n)).map(textOf).join(' ') : String(n));
  assert.match(textOf(web.renderContracts([c], [], [])), new RegExp(`top-up 0 of 1 not credited yet \\(${txid}: TX_VERIFICATION_FAILED\\)`));
  assert.match(tui.renderContracts({ contracts: [c], sold: [] }), /PAYMENT NOT CREDITED YET/);
  await until(() => w.rec().topups[0].reportAttempts >= 12, 'a dozen tries');
  w.engine.stop();
  const ap = createApprovals({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ap-')), buyer: { listContracts: () => w.engine.listContracts() }, client: {}, buylists: {}, ruleSpend: {}, log: () => {} });
  const [e] = ap.queue().filter((x) => x.type === 'payment');
  assert.equal(e.txid, txid);
  assert.deepEqual(e.choices, ['txid'], '"not sent" is not offered: the engine refuses it');
  assert.match(textOf(web.renderApprovals([e])), /payment not credited/);
  assert.doesNotMatch(textOf(web.renderApprovals([e])), /payment-notsent/);
  assert.match(tui.renderApprovals({ approvals: [e] }), new RegExp(`PAYMENT NOT CREDITED.*sent as ${txid}: TX_VERIFICATION_FAILED`));
  assert.match(tui.renderApprovals({ approvals: [e] }), /approvals payment \S+ <txid> --topup 0/, 'the command as the CLI takes it');
  // The CLI, through the owner routes' own answers.
  const api = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ data: req.url.endsWith('/approvals') ? [e] : [c] })); });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  t.after(() => api.close());
  const out = [];
  const io = { log: (l) => out.push(String(l)) };
  const opts = { port: api.address().port, token: 'x'.repeat(64) };
  await require('../src/owner-cli').runOwnerContractsAction('list', [], {}, io, opts);
  await require('../src/harness-approvals').runApprovalsCommand('list', [], {}, io, opts);
  assert.match(out.join('\n'), new RegExp(`PAYMENT NOT CREDITED YET: top-up #0 of 1, sent as ${txid}.*TX_VERIFICATION_FAILED`));
  assert.match(out.join('\n'), new RegExp(`PAYMENT NOT CREDITED contract .*sent as ${txid}; Junction41 has not taken it yet`));
  assert.match(out.join('\n'), /approvals payment \S+ <txid> --topup 0/);
});

// ── audit 6: a 202 on an expired contract records nothing: reported again until the refund is filed ──

test('audit 6: the first payment lands after the contract expired: reported until it confirms and the refund is filed', async (t) => {
  let n = 0;
  const w = await wired(t, { rules: { payment: (c) => {
    n += 1;
    if (c.state === 'accepted') w.w.records.set(c.id, { ...c, state: 'expired_unpaid' });
    return n <= 3 ? { awaiting: true } : null;
  } } });
  const { localId } = w.buy();
  assert.equal(await w.engine.whenDone(localId), 'expired_unpaid');
  assert.equal(w.store.get(localId).outcomeReason, 'refund_filed');
  assert.equal(w.server.refunds.length, 1);
  assert.equal(n, 4);
  assert.equal(w.sends.length, 1);
});

test('audit 6: a restart while it waits goes on reporting', async (t) => {
  let confirmed = false;
  const w = await wired(t, { rules: { payment: (c) => {
    if (c.state === 'accepted') w.w.records.set(c.id, { ...c, state: 'expired_unpaid' });
    return confirmed ? null : { awaiting: true };
  } }, world: { sleep: () => new Promise((r) => setTimeout(r, 20)) } });
  const { localId } = w.buy();
  await until(() => w.store.get(localId).state === 'expired_unpaid' && w.store.get(localId).reportAttempts > 1, 'expired, waiting');
  const [p] = buyerView(w.store.get(localId), OFF).paymentUnreported;
  assert.equal(p.kind, 'initial');
  assert.equal(p.answer, 'awaiting_confirmations');
  w.kill();
  confirmed = true;
  w.engine.start();
  assert.equal(await w.engine.whenDone(localId), 'expired_unpaid');
  assert.equal(w.server.refunds.length, 1);
});

test('audit 6: a payment Junction41 recorded while the contract was alive (202) is not reported again and again; the contract starts when it confirms', async (t) => {
  let n = 0;
  const w = await wired(t, { rules: { payment: () => { n += 1; return { awaiting: true }; } }, world: { onPoll: async (x, id) => {
    const c = x.w.records.get(id);
    if (c.state === 'accepted' && n && x.polls > 4) x.w.records.set(id, { ...c, state: 'active' }); // Junction41's sweep credits it
  } } });
  const { localId } = w.buy();
  assert.equal(await w.engine.whenDone(localId), 'active');
  assert.equal(n, 1);
});

test('audit 6: recorded, then the contract expired before it confirmed: reported again until the refund is filed', async (t) => {
  let n = 0;
  const w = await wired(t, { rules: { payment: (c) => { n += 1; return n === 1 || (c.state === 'expired_unpaid' && n < 4) ? { awaiting: true } : null; } }, world: { onPoll: async (x, id) => {
    const c = x.w.records.get(id);
    if (c.state === 'accepted' && n === 1) x.w.records.set(id, { ...c, state: 'expired_unpaid' });
  } } });
  const { localId } = w.buy();
  assert.equal(await w.engine.whenDone(localId), 'expired_unpaid');
  assert.equal(w.server.refunds.length, 1);
  assert.equal(w.store.get(localId).outcomeReason, 'refund_filed');
});

test('audit 6: a top-up that lands after the end is owed only once its refund is filed', async (t) => {
  let n = 0;
  const w = await wiredActive(t, { rules: { payment: (c, b) => (b.kind === 'topup' && (n += 1) <= 4 ? { awaiting: true } : null) } });
  w.w.records.set(w.id, { ...w.w.records.get(w.id), state: 'ended' }); // Junction41 ended it; the buyer has not heard
  const r = await topUp(w);
  assert.equal(r.reported, false, 'three tries: no confirmation yet, recorded nowhere');
  assert.equal(r.owed, false);
  await until(() => w.rec().topups[0].reported, 'reported');
  assert.equal(w.rec().topups[0].owed, true);
  assert.equal(w.server.refunds.length, 1);
  assert.equal(w.events('contract.topup_owed').length, 1);
});

// ── audit 7: a brief outage does not end a purchase ──

const CHAIN_DOWN = { ok: false, reason: 'chainvue_unreachable' };
test('audit 7: the chain source is down at the key check: tried again, then bought', async (t) => {
  const w = await wired(t);
  const real = w.keyChecker.checkSellerIntake;
  let n = 0;
  w.keyChecker.checkSellerIntake = async (s) => ((n += 1) <= 3 ? { ok: false, reason: n === 2 ? 'height_mismatch' : 'chainvue_unreachable' } : real(s));
  const { localId } = w.buy();
  assert.equal(await w.engine.whenDone(localId), 'active');
  assert.equal(n, 4);
});

test('audit 7: down until the accept deadline: keycheck_failed with the chain source\'s reason, nothing posted', async (t) => {
  const w = await wired(t);
  w.keyChecker.checkSellerIntake = async () => CHAIN_DOWN;
  const t0 = w.clock;
  const { localId } = w.buy();
  assert.equal(await w.engine.whenDone(localId), 'keycheck_failed');
  assert.equal(w.store.get(localId).outcomeReason, 'chainvue_unreachable');
  assert.ok(w.clock - t0 >= 15 * 60 && w.clock - t0 < 20 * 60, `${w.clock - t0} s`);
  assert.equal(w.posts.length, 0);
});

test('audit 7: down when the accept is verified: tried again, then paid', async (t) => {
  const w = await wired(t);
  const real = w.keyChecker.checkIdentity;
  let n = 0;
  // It answers until the request is with Junction41 (the pay address is asked about before it is signed).
  w.keyChecker.checkIdentity = async (i) => (w.posts.length && (n += 1) <= 3 ? CHAIN_DOWN : real(i));
  const { localId } = w.buy();
  assert.equal(await w.engine.whenDone(localId), 'active');
  assert.equal(n, 4);
  assert.equal(w.sends.length, 1);
});

test('audit 7: down until the time to pay has passed: keycheck_failed, never seller_refused, nothing paid', async (t) => {
  const w = await wired(t);
  const real = w.keyChecker.checkIdentity;
  w.keyChecker.checkIdentity = async (i) => (w.posts.length ? CHAIN_DOWN : real(i));
  const { localId } = w.buy();
  const t0 = w.clock;
  assert.equal(await w.engine.whenDone(localId), 'keycheck_failed');
  assert.equal(w.store.get(localId).outcomeReason, 'chainvue_unreachable');
  assert.ok(w.clock - t0 < 11 * 60, 'given up before Junction41 lets it expire and a late payment could follow');
  assert.equal(w.sends.length, 0);
});

test('audit 7: the pay address with no approved one: a chain source that is down is not a mismatch', async (t) => {
  const w = await wired(t);
  const real = w.keyChecker.checkIdentity;
  let n = 0;
  w.keyChecker.checkIdentity = async (i) => ((n += 1) <= 2 ? CHAIN_DOWN : real(i));
  const { localId } = w.buy({ binding: undefined });
  assert.equal(await w.engine.whenDone(localId), 'active');
});

test('audit 7: POST /v1/contracts times out with the request stored: it is found by its nonce, not posted again', async (t) => {
  const w = await wired(t, { rules: { hang: { 'POST /v1/contracts': 900 }, timeout: 300 } });
  const { localId } = w.buy();
  assert.equal(await w.engine.whenDone(localId), 'active', w.store.get(localId).outcomeReason);
  assert.equal(w.posts.length, 1);
  assert.equal(w.w.records.size, 1);
});

test('audit 7: POST /v1/contracts answered 401 (a dropped session) is tried again, not seller_unavailable', async (t) => {
  const w = await wired(t);
  const real = w.client.requestContract;
  let n = 0;
  w.client.requestContract = async (b) => { if ((n += 1) === 1) throw E(401, 'UNAUTHORIZED'); return real.call(w.client, b); };
  const { localId } = w.buy();
  assert.equal(await w.engine.whenDone(localId), 'active', w.store.get(localId).outcomeReason);
});

test('audit 7: a post that lands only after it was looked up: the same text goes again, so the seller\'s accept is of it', async (t) => {
  const w = await wired(t);
  const real = w.client.requestContract;
  let first = null;
  let n = 0;
  w.client.requestContract = async (b) => {
    n += 1;
    if (n === 1) { first = b; throw E(408, 'TIMEOUT', 'Request timeout'); }
    if (n === 2) { await real.call(w.client, first); throw E(409, 'CONTRACT_NONCE_TAKEN'); }
    return real.call(w.client, b);
  };
  const { localId } = w.buy();
  assert.equal(await w.engine.whenDone(localId), 'active', w.store.get(localId).outcomeReason);
  assert.equal(w.w.records.size, 1);
});

test('audit 7: a Ts Junction41 no longer takes is made afresh', async (t) => {
  const w = await wired(t);
  const real = w.client.requestContract;
  const texts = [];
  w.client.requestContract = async (b) => {
    texts.push(b.text);
    if (texts.length === 1) throw E(503, 'UNAVAILABLE');
    if (texts.length === 2) { w.clock += 60; throw E(400, 'CONTRACT_TS_STALE'); }
    return real.call(w.client, b);
  };
  const { localId } = w.buy();
  assert.equal(await w.engine.whenDone(localId), 'active');
  assert.equal(texts[0], texts[1]);
  assert.notEqual(texts[1], texts[2]);
});
