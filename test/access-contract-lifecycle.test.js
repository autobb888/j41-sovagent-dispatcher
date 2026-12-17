'use strict';
// Stage 1C Task 11: top-up, low credit, end, renew and not-served reports.
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Sandbox HOME before spend-policy loads: it resolves its paths from os.homedir() at require time.
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-lifecycle-test-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { ed25519 } = require('@noble/curves/ed25519');
const SP = require('../src/spend-policy');
const { activeWorld, buyerWorld, ask, chatAnswer, sats, amt } = require('./helpers/buyer-world');

const CHAT = '/v1/chat/completions';
const chat = (content = 'hi there', more = {}) => ({ method: 'POST', path: CHAT, headers: {}, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content }], ...more }) });
const call = (t, id = t.localId, content = 'hi there') => t.engine.contractCall(id, chat(content));
const rec = (t, id = t.localId) => t.store.get(id);
const events = (t, type) => t.bus.filter((e) => e.type === type);
const topupReports = (t) => t.reports.filter((r) => r.body.kind === 'topup');

/** Time passes for the spend gate: every recorded send moves a minute back (past its 30-second cooldown). */
function age() {
  const h = SP.loadSendHistory();
  for (const r of h.global || []) r.timestamp -= 60_000;
  for (const list of Object.values(h.perJob || {})) for (const r of list) r.timestamp -= 60_000;
  SP.saveSendHistory(h);
}
const topUp = (t, amount) => { age(); return t.engine.topUp(t.localId, amount); };

test.beforeEach(() => SP._resetDispatcherRateLimit(false));

test('the first payment and a top-up are noted on the disk itself, with the file\'s name, before the money leaves', async () => {
  const real = { open: fs.openSync, fsync: fs.fsyncSync, rename: fs.renameSync };
  const paths = new Map();
  const flushed = new Set(); // the inodes
  let named = 'not yet'; // of the contract's file: 'renamed' until its folder is flushed
  fs.openSync = (file, ...more) => { const fd = real.open(file, ...more); paths.set(fd, String(file)); return fd; };
  fs.fsyncSync = (fd) => { real.fsync(fd); flushed.add(fs.fstatSync(fd).ino); if (paths.get(fd).endsWith('/contracts')) named = 'flushed'; };
  fs.renameSync = (from, to) => { real.rename(from, to); if (/contracts\/[0-9a-f]{64}\.json$/.test(to)) named = 'renamed'; };
  const seen = [];
  const look = (t) => { // right before each send
    const file = path.join(t.store.dir, 'contracts', `${t.store.list()[0].nonce}.json`);
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    seen.push([Boolean(r.payIntent), (r.topups || []).length, flushed.has(fs.statSync(file).ino), named]);
    return null;
  };
  try {
    const t = await buyerWorld();
    t.walletError = () => look(t);
    t.localId = ask(t).localId;
    assert.equal(await t.engine.whenDone(t.localId), 'active');
    await topUp(t, '2');
  } finally { Object.assign(fs, { openSync: real.open, fsyncSync: real.fsync, renameSync: real.rename }); }
  assert.deepEqual(seen, [[true, 0, true, 'flushed'], [true, 1, true, 'flushed']]);
});

test('a top-up within the gate\'s cooldown of the last send is refused as retryable, and sends nothing', async () => {
  const t = await activeWorld();
  const before = t.sends.length;
  await assert.rejects(t.engine.topUp(t.localId, '2'), (e) => e.code === 'gate_refused' && e.retryable === true);
  assert.equal(t.sends.length, before);
});

test('a top-up pays the seller and the fee, reports its signed text, and is credited on both sides', async () => {
  const t = await activeWorld(); // deposit 1, budget 10
  const r = await topUp(t, '2');
  assert.equal(r.reported, true);
  assert.equal(r.owed, false);
  const sent = t.sends[t.sends.length - 1];
  assert.deepEqual(sent.map((o) => o.amount), [2, 0.1]);
  const rep = topupReports(t);
  assert.equal(rep.length, 1);
  assert.equal(rep[0].body.txid, r.txid);
  assert.match(rep[0].body.text, new RegExp(`^J41-CONTRACT-TOPUP\\|v:1\\|Nonce:${t.localId}\\|Txid:${r.txid}\\|Amt:2\\|Ts:[0-9]+$`));
  assert.ok(rep[0].body.signature);
  // The seller credits it; the next receipt's deposits include it and the buyer accepts the receipt.
  assert.equal((await call(t)).status, 200);
  assert.equal(events(t, 'contract.paused').length, 0);
  assert.equal(rec(t).ledger.balance, amt(sats('3') - sats('0.0007')));
  assert.equal(rec(t).ledger.deposits, '3', 'the deposits the receipt counts, kept beside the balance (1D auto top-up)');
});

test('a top-up refused by the gate sends nothing', async () => {
  const t = await activeWorld();
  const before = t.sends.length;
  // 1.05 already sent; 9 + 0.45 more passes the budget of 10.
  await assert.rejects(topUp(t, '9'), (e) => e.code === 'gate_refused' && /budget/.test(e.message));
  assert.equal(t.sends.length, before);
  assert.equal(topupReports(t).length, 0);
  assert.equal((rec(t).topups || []).length, 0, 'no intent kept for a refused top-up');
});

test('a top-up is refused on a pass, and on a contract that is not live', async () => {
  const p = await activeWorld({}, { mode: 'pass', deposit: undefined });
  await assert.rejects(topUp(p, '1'), (e) => e.code === 'not_metered');
  const t = await activeWorld();
  await t.engine.endContract(t.localId);
  await assert.rejects(topUp(t, '1'), (e) => e.code === 'not_live');
  assert.equal(topupReports(t).length + topupReports(p).length, 0);
});

test('a top-up whose report fails is retried after a restart, and credited once', async () => {
  const t = await activeWorld();
  t.failTopups = Infinity;
  const r = await topUp(t, '2');
  assert.equal(r.reported, false);
  const sends = t.sends.length;
  t.restart();
  t.failTopups = 0;
  t.engine.start();
  await t.engine.whenTopupsReported(t.localId);
  assert.equal(t.sends.length, sends, 'never sent again');
  t.restart();
  t.engine.start();
  await t.engine.whenTopupsReported(t.localId);
  const credited = t.w.records.get(t.id).credited.filter((c) => c.txid === r.txid);
  assert.equal(credited.length, 1);
  assert.equal(t.w.store.get(t.localId).ledger.creditedSats, (sats('1') + sats('2')).toString());
  assert.equal(rec(t).topups[0].reported, true);
});

test('a top-up whose first reports fail is reported in the background, without a restart', async () => {
  const t = await activeWorld();
  t.failTopups = 3;
  const r = await topUp(t, '2');
  assert.equal(r.reported, false);
  await t.engine.whenTopupsReported(t.localId);
  assert.equal(rec(t).topups[0].reported, true);
  assert.equal(topupReports(t).length, 4);
});

test('a top-up credited by Junction41 whose answer was lost counts as reported on the next try', async () => {
  const t = await activeWorld();
  t.loseTopupResponses = 1;
  const r = await topUp(t, '2');
  assert.equal(r.reported, true, 'TXID_ALREADY_USED on the retry');
  assert.equal(t.w.records.get(t.id).credited.filter((c) => c.txid === r.txid).length, 1);
});

test('a top-up that lands after the contract ended is shown as owed', async () => {
  const t = await activeWorld();
  // Junction41 ended it; the buyer has not heard yet.
  t.w.records.set(t.id, { ...t.w.records.get(t.id), state: 'ended' });
  const r = await topUp(t, '2');
  assert.equal(r.reported, true);
  assert.equal(r.owed, true);
  assert.equal(rec(t).topups[0].owed, true);
  assert.equal(events(t, 'contract.topup_owed').length, 1);
});

test('low_credit fires once per crossing below 10% of deposits', async () => {
  const t = await activeWorld({}, { deposit: '0.003' }); // 7 units = 0.0007 a call
  for (let i = 0; i < 4; i += 1) assert.equal((await call(t)).status, 200);
  // 0.0023, 0.0016, 0.0009, 0.0002: below 0.0003 on the fourth.
  assert.equal(events(t, 'contract.low_credit').length, 1);
  assert.equal(events(t, 'contract.low_credit')[0].data.balance, '0.0002');
  await topUp(t, '0.003');
  for (let i = 0; i < 3; i += 1) assert.equal((await call(t)).status, 200);
  // 0.0025, 0.0018, 0.0011: above 0.0006 again, no event.
  assert.equal(events(t, 'contract.low_credit').length, 1);
  assert.equal((await call(t)).status, 200); // 0.0004
  assert.equal(events(t, 'contract.low_credit').length, 2);
  // Still below: no new crossing, no new event.
  t.upstream = async () => chatAnswer('ab');
  assert.equal((await t.engine.contractCall(t.localId, chat('hi'))).status, 200); // 2 units: 0.0002
  assert.equal(rec(t).ledger.balance, '0.0002');
  assert.equal(events(t, 'contract.low_credit').length, 2);
});

test('a balance of exactly 10% of the deposits is not low credit; below it is', async () => {
  const t = await activeWorld({}, { deposit: '0.007' });
  for (let i = 0; i < 9; i += 1) assert.equal((await call(t)).status, 200);
  assert.equal(rec(t).ledger.balance, '0.0007');
  assert.equal(events(t, 'contract.low_credit').length, 0);
  t.upstream = async () => chatAnswer('ab');
  assert.equal((await t.engine.contractCall(t.localId, chat('hi'))).status, 200);
  assert.equal(events(t, 'contract.low_credit').length, 1);
});

test('endContract sends the end text, then a Final:1 checkpoint at the totals both hold', async () => {
  const t = await activeWorld();
  for (let i = 0; i < 3; i += 1) await call(t);
  const r = await t.engine.endContract(t.localId);
  assert.equal(r.state, 'ended');
  assert.match(t.ends[0].text, /^J41-CONTRACT-END\|v:1\|Nonce:[0-9a-f]{64}\|By:buyer\|Reason:buyer\|Ts:[0-9]+$/);
  const last = t.checkpoints[t.checkpoints.length - 1];
  assert.match(last.text, /\|Seq:1\|Units:21\|Price:0\.0021\|Final:1\|/);
  await assert.rejects(call(t), (e) => e.code === 'not_active');
  await assert.rejects(t.engine.endContract(t.localId, 'seller_revoked'), /term or buyer/);
});

test('a settled contract\'s keys and payment permission are released', async () => {
  const t = await activeWorld();
  await call(t);
  await t.engine.endContract(t.localId);
  await t.settle(t.id);
  assert.equal(SP.contractRecipientAllowed(SP.loadFinancialAllowlist(), t.localId, rec(t).pay), false);
  assert.equal(t.store.key(t.localId, 'kContract'), null);
});

async function renewed(t, opts) {
  const { localId } = t.engine.renewContract(t.localId, opts);
  assert.equal(await t.engine.whenDone(localId), 'active');
  return localId;
}

/** R10: the switch is at the predecessor's effective term end; before it nothing ends. */
async function switched(t, s) {
  assert.equal(rec(t, s).switchPending, true, 'waiting for the predecessor\'s term end');
  await t.engine.switchDue();
  assert.equal(t.w.records.get(t.id).state, 'active', 'not before its term end');
  t.clock = t.termEnd(t.id);
  await t.engine.switchDue();
  assert.equal(rec(t, s).switchPending, false);
}

test('a renewal has its own keys, names its predecessor, and ends the predecessor at the switch', async () => {
  const t = await activeWorld();
  await call(t);
  const s = await renewed(t, { carryCredit: true });
  assert.equal(rec(t, s).termStart, new Date(t.termEnd(t.id) * 1000).toISOString(), 'Junction41 starts it where the predecessor ends');
  await switched(t, s);
  const [a, b] = [rec(t), rec(t, s)];
  assert.notEqual(s, t.localId);
  for (const k of ['buyerKeyId', 'buyerSigPk', 'relayHash', 'intakeWrap']) assert.notEqual(a[k], b[k], k);
  assert.notDeepEqual(t.store.key(s, 'kContract'), t.store.key(t.localId, 'kContract'));
  assert.match(b.text, new RegExp(`\\|Pred:${t.localId}\\|Carry:all\\|`));
  assert.equal(t.w.records.get(t.id).state, 'ended');
  assert.ok(t.checkpoints.some((c) => c.id === t.id && /\|Final:1\|/.test(c.text)), 'the predecessor\'s closing checkpoint');
  assert.equal((await call(t, s)).status, 200);
});

test('Carry:all appears only when chosen, and never on a pass', async () => {
  const t = await activeWorld();
  const s = await renewed(t, { carryCredit: false });
  assert.match(rec(t, s).text, new RegExp(`\\|Pred:${t.localId}\\|Carry:0\\|`));

  const p = await activeWorld({}, { mode: 'pass', deposit: undefined });
  const signed = p.signed.length;
  assert.throws(() => p.engine.renewContract(p.localId, { carryCredit: true }), (e) => e.code === 'carry_needs_metered');
  assert.equal(p.signed.length, signed, 'nothing signed');
  const ps = await renewed(p, { carryCredit: false });
  assert.match(rec(p, ps).text, /\|Carry:0\|/);
});

test('at the switch, the successor\'s balance starts at the predecessor\'s deposits less its final cumulative', async () => {
  const t = await activeWorld(); // deposit 1
  for (let i = 0; i < 3; i += 1) await call(t); // 0.0021
  const s = await renewed(t, { carryCredit: true });
  await switched(t, s);
  await t.settle(t.id);
  assert.equal(rec(t, s).carriedSats, (sats('1') - sats('0.0021')).toString());
  assert.equal((await call(t, s)).status, 200);
  assert.equal(events(t, 'contract.paused').length, 0);
  // Its own deposit of 1, plus 0.9979 carried, less this call's 0.0007.
  assert.equal(rec(t, s).ledger.balance, amt(sats('1') + sats('0.9979') - sats('0.0007')));
});

test('a 30% failure hour files one not-served report; 20% files none', async () => {
  for (const [failing, filed] of [[3, 1], [2, 0]]) {
    const t = await activeWorld();
    let n = 0;
    t.upstream = async () => {
      n += 1;
      return n <= failing ? { status: 500, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"error":"down"}') } : chatAnswer();
    };
    for (let i = 0; i < 10; i += 1) await call(t);
    t.clock += 3600;
    await call(t); // the next hour's first call: the outage hour is kept as the previous one
    await t.engine.fileNotServed(t.localId);
    await t.engine.fileNotServed(t.localId);
    assert.equal(t.notServed.length, filed, `${failing} of 10`);
    if (filed) {
      const { text, sig } = t.notServed[0].body;
      assert.match(text, /^J41-CONTRACT-NOTSERVED\|v:1\|Nonce:[0-9a-f]{64}\|From:[0-9]+\|To:[0-9]+\|Failed:3\|Total:10\|Ts:[0-9]+$/);
      const from = Number(/\|From:([0-9]+)\|/.exec(text)[1]);
      const to = Number(/\|To:([0-9]+)\|/.exec(text)[1]);
      assert.equal(to - from, 3600);
      assert.ok(ed25519.verify(Buffer.from(sig, 'hex'), Buffer.from(text, 'utf8'), Buffer.from(rec(t).buyerSigPk, 'hex')));
    }
  }
});

test('an extension of the predecessor moves the switch later; calls in flight on it finish before it ends (R10)', async () => {
  const t = await activeWorld();
  const s = await renewed(t, { carryCredit: false });
  assert.equal(rec(t).termEnd, t.w.records.get(t.id).termEnd, 'the buyer keeps Junction41\'s term end');
  await t.extend(t.id, 7200);
  assert.equal(rec(t).extensionSeconds, 7200, 'and its extensions');
  t.clock = t.termEnd(t.id) - 3600; // past the first end, before the extended one
  await t.engine.switchDue();
  assert.equal(rec(t, s).switchPending, true);
  assert.equal(t.w.records.get(t.id).state, 'active');
  // A call held in flight on the predecessor at its end: it finishes, then the predecessor ends.
  let release;
  t.upstream = async () => { await new Promise((r) => { release = r; }); return chatAnswer('last'); };
  const inflight = call(t);
  while (!release) await new Promise((r) => setImmediate(r));
  t.clock = t.termEnd(t.id);
  const sw = t.engine.switchDue();
  for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(t.w.records.get(t.id).state, 'active', 'not ended while a call is in flight');
  release();
  assert.equal((await inflight).status, 200);
  await sw;
  assert.equal(t.w.records.get(t.id).state, 'ended');
  assert.equal(rec(t).ledger.calls, 1, 'counted once, on the predecessor');
  assert.equal(events(t, 'contract.paused').length, 0, 'its final checkpoint agrees');
});

test('a renewal that goes live after its predecessor\'s term end switches at once', async () => {
  const t = await activeWorld();
  t.clock = t.termEnd(t.id) + 5;
  const s = await renewed(t, { carryCredit: false });
  assert.equal(rec(t, s).switchPending, false, 'no wait: the term end has passed');
  assert.equal(t.w.records.get(t.id).state, 'ended');
});

test('review I1: a top-up whose broadcast outcome is unknown but names its txid is reported with that txid', async () => {
  const t = await activeWorld();
  const txid = require('node:crypto').randomBytes(32).toString('hex');
  t.walletError = (outputs) => { t.sends.push(outputs); return Object.assign(new Error('broadcast timed out'), { broadcastAmbiguous: true, txid }); };
  const r = await topUp(t, '2');
  assert.equal(r.txid, txid);
  assert.ok(topupReports(t).some((x) => x.body.txid === txid), 'reported to Junction41');
  assert.equal(rec(t).topups[0].txid, txid);
});

test('review I1: a top-up that may have gone out with no txid is unknown, counted against the budget, never failed', async () => {
  const t = await activeWorld();
  const before = (SP.loadSendHistory().perJob[`contract:${t.localId}`] || []).length;
  t.walletError = (outputs) => { t.sends.push(outputs); return Object.assign(new Error('broadcast timed out'), { broadcastAmbiguous: true }); };
  await assert.rejects(topUp(t, '2'), (e) => e.code === 'payment_unknown' && /check the wallet/.test(e.message));
  assert.equal(rec(t).topups[0].unknown, true);
  assert.ok(!rec(t).topups[0].failed, 'not marked failed');
  assert.equal(SP.loadSendHistory().perJob[`contract:${t.localId}`].length, before + 1, 'the possible send counts');
  t.walletError = null;
  await assert.rejects(topUp(t, '1'), (e) => e.code === 'topup_in_progress' && /owner settles it/.test(e.message), 'nothing is sent again until the owner settles it');
  assert.equal(t.sends.length, 2, 'the contract had its first payment and the one unknown top-up');
});

/** An active contract whose first top-up went out with no txid: unknown, waiting for the owner. */
async function unknownTopup() {
  const t = await activeWorld();
  t.walletError = (outputs) => { t.sends.push(outputs); return Object.assign(new Error('broadcast timed out'), { broadcastAmbiguous: true }); };
  await assert.rejects(topUp(t, '2'), { code: 'payment_unknown' });
  t.walletError = null;
  return t;
}

test('owner settle: an unknown top-up tells the owner which one, with its amount', async () => {
  const t = await unknownTopup();
  const ev = t.bus.filter((e) => e.type === 'contract.payment_unknown');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].data.kind, 'topup');
  assert.equal(ev[0].data.topup, 0);
  assert.equal(ev[0].data.localId, t.localId);
});

test('owner settle: the owner names an unknown top-up\'s txid: reported and credited, and the next top-up is free', async () => {
  const t = await unknownTopup();
  const txid = require('node:crypto').randomBytes(32).toString('hex');
  const out = await t.engine.settlePayment(t.localId, { topup: 0, txid });
  assert.equal(out.settled, 'sent');
  assert.equal(out.reported, true);
  assert.ok(topupReports(t).some((x) => x.body.txid === txid));
  const tu = rec(t).topups[0];
  assert.equal(tu.reported, true);
  assert.equal(tu.unknown, false);
  assert.equal(tu.txid, txid);
  const sends = t.sends.length;
  assert.ok((await topUp(t, '1')).txid, 'the next top-up goes');
  assert.equal(t.sends.length, sends + 1);
  await assert.rejects(t.engine.settlePayment(t.localId, { topup: 0, sent: false }), { code: 'not_unknown' });
});

test('owner settle: an unknown top-up the owner says was not sent is failed, and frees the next', async () => {
  const t = await unknownTopup();
  assert.deepEqual(await t.engine.settlePayment(t.localId, { topup: 0, sent: false }), { settled: 'not_sent' });
  assert.match(rec(t).topups[0].failed, /owner: not sent/);
  assert.equal(rec(t).topups[0].unknown, false);
  assert.ok((await topUp(t, '1')).txid);
});

test('owner settle: a top-up txid Junction41 refuses goes back to the owner as unknown, not failed', async () => {
  const t = await unknownTopup();
  const wrong = require('node:crypto').randomBytes(32).toString('hex');
  t.refuseReport = (b) => (b.txid === wrong ? Object.assign(new Error('not a payment of this contract'), { statusCode: 400, code: 'CONTRACT_PAYMENT_MISMATCH' }) : null);
  const out = await t.engine.settlePayment(t.localId, { topup: 0, txid: wrong });
  assert.equal(out.reported, false);
  const tu = rec(t).topups[0];
  assert.equal(tu.unknown, true);
  assert.ok(!tu.failed, 'not failed: the money may still be out');
  assert.equal(tu.txid, null);
  assert.equal(tu.ownerRefused, 'CONTRACT_PAYMENT_MISMATCH');
  assert.equal(t.bus.filter((e) => e.type === 'contract.payment_unknown').length, 2, 'the owner is told again');
  await assert.rejects(topUp(t, '1'), { code: 'topup_in_progress' });
});

test('owner settle: a top-up lost to a restart is unknown, uncounted; the owner\'s txid counts it once and reports it', async () => {
  const t = await activeWorld();
  // A crash inside the send leaves the entry with no txid.
  t.store.update(t.localId, (r) => { r.topups = [...(r.topups || []), { amount: '2', fee: '0.1', at: 1, txid: null }]; });
  t.store.flush();
  const before = (SP.loadSendHistory().perJob[`contract:${t.localId}`] || []).length;
  const b = t.restart();
  b.start();
  const tu = b.listContracts()[0].topups[0];
  assert.equal(tu.unknown, true);
  assert.equal(tu.recorded, false);
  assert.ok(t.bus.some((e) => e.type === 'contract.payment_unknown' && e.data.kind === 'topup' && e.data.topup === 0));
  const txid = require('node:crypto').randomBytes(32).toString('hex');
  const out = await b.settlePayment(t.localId, { topup: 0, txid });
  assert.equal(out.reported, true);
  assert.equal(SP.loadSendHistory().perJob[`contract:${t.localId}`].length, before + 1, 'counted now, once');
});

test('owner settle: a top-up index that is not unknown, or missing, is refused', async () => {
  const t = await unknownTopup();
  await assert.rejects(t.engine.settlePayment(t.localId, { topup: 5, sent: false }), { code: 'not_unknown' });
  await assert.rejects(t.engine.settlePayment(t.localId, { topup: -1, sent: false }), { code: 'bad_topup' });
  await assert.rejects(t.engine.settlePayment(t.localId, { sent: false }), { code: 'not_unknown' }, 'no first payment waits');
});

test('review I1: a top-up the wallet refused before broadcasting is failed and not counted', async () => {
  const t = await activeWorld();
  const before = (SP.loadSendHistory().perJob[`contract:${t.localId}`] || []).length;
  t.walletError = () => new Error('No UTXOs available');
  await assert.rejects(topUp(t, '2'), (e) => e.code === 'wallet');
  assert.match(rec(t).topups[0].failed, /No UTXOs/);
  assert.equal((SP.loadSendHistory().perJob[`contract:${t.localId}`] || []).length, before);
});

test('review I2: two top-ups at once: the second is refused while the first is being sent', async () => {
  const t = await activeWorld();
  const before = t.sends.length;
  age();
  const [a, b] = await Promise.allSettled([t.engine.topUp(t.localId, '2'), t.engine.topUp(t.localId, '2')]);
  assert.equal(a.status, 'fulfilled');
  assert.equal(b.status, 'rejected');
  assert.equal(b.reason.code, 'topup_in_progress');
  assert.equal(t.sends.length - before, 1, 'one send');
});

const finals = (t) => t.checkpoints.filter((c) => c.id === t.id && /\|Final:1\|/.test(c.text));

test('review I4: a contract Junction41 ends (the term sweep) gets its Final:1 checkpoint', async () => {
  const t = await activeWorld();
  assert.equal((await call(t)).status, 200);
  await t.junctionEnds(t.id);
  await t.engine.whenClosed(t.localId);
  assert.equal(finals(t).length, 1);
  assert.match(finals(t)[0].text, new RegExp(`\\|Units:${rec(t).ledger.acc.units}\\|`));
  t.restart();
  t.engine.start();
  await t.engine.whenClosed(t.localId);
  assert.equal(finals(t).length, 1, 'a closed contract is not closed again after a restart');
});

test('review I4: the seller learns of the end after the buyer: Final:1 is tried again until it lands', async () => {
  const t = await activeWorld();
  assert.equal((await call(t)).status, 200);
  await t.junctionEnds(t.id, { seller: false });
  await t.engine.whenClosed(t.localId);
  assert.equal(finals(t).length, 1);
});

test('review I4: the buyer ends before the seller knows: endContract answers, and Final:1 lands once the seller learns', async () => {
  const t = await activeWorld();
  assert.equal((await call(t)).status, 200);
  t.sellerLate = true;
  assert.equal((await t.engine.endContract(t.localId)).state, 'ended');
  await t.engine.whenClosed(t.localId);
  assert.equal(finals(t).length, 1);
});

test('review I4: a restart while closing out resumes it', async () => {
  const t = await activeWorld();
  assert.equal((await call(t)).status, 200);
  await t.junctionEnds(t.id, { seller: false });
  const learns = t.sellerLearns;
  t.sellerLearns = null;
  t.restart();
  t.sellerLearns = learns;
  t.engine.start();
  await t.engine.whenClosed(t.localId);
  assert.equal(finals(t).length, 1);
});

test('review I4: a seller past the bound at the end: nothing signed, the ended contract is not turned back into paused', async () => {
  const t = await activeWorld();
  assert.equal((await call(t)).status, 200);
  t.w.store.update(t.localId, (r) => { r.ledger.cumUnits += 500; r.ledger.cumPriceSats = String(BigInt(r.ledger.cumPriceSats) + 500n * sats('0.0001')); });
  const c0 = t.clock;
  await t.junctionEnds(t.id);
  await t.engine.whenClosed(t.localId);
  assert.equal(finals(t).length, 0);
  assert.equal(t.clock, c0, 'a divergence is not tried again');
  assert.equal(rec(t).state, 'ended');
  assert.equal(t.w.records.get(t.id).state, 'ended');
  // Junction41 settles from the last checkpoint; the keys are erased and nothing is tried after a restart.
  await t.settle(t.id);
  t.restart();
  t.engine.start();
  await t.engine.whenClosed(t.localId);
  assert.equal(t.clock, c0, 'a settled contract is not closed out again');
});

// ── 1F Task 7: the buyer disputes from the pause queue ──────────────────────────────────────────────────────────────
const { contractEvidenceHash } = require('@junction41/sovagent-sdk/dist/signing/contract-messages.js');
const { readReceipt } = require('../src/contract-proof');
const { RESOLUTIONS, effectiveEnd, switchAt } = require('../src/access-contract-buyer');

test('owner round: switchAt — time given back after the renewal started never holds the switch; an extension does', () => {
  const termEnd = '2026-12-20T00:00:00.000Z';
  const E = Date.parse(termEnd) / 1000;
  const at = (s) => new Date(s * 1000).toISOString();
  const pred = (ext, ds) => ({ termEnd, extensionSeconds: ext, disputeSeconds: ds });
  assert.equal(switchAt({ termStart: at(E) }, pred(0, 0)), E, 'no dispute: the predecessor\'s end');
  assert.equal(switchAt({ termStart: at(E + 600) }, pred(0, 600)), E + 600, 'found before the renewal: its start includes it');
  assert.equal(switchAt({ termStart: at(E) }, pred(0, 600)), E, 'found after the renewal started: no time back');
  assert.equal(switchAt({ termStart: at(E) }, pred(3600, 600)), E + 3600, 'a later extension still holds it; the time given back does not');
  assert.equal(switchAt({}, pred(0, 600)), E + 600, 'a renewal with no start known waits for the whole end');
  assert.equal(switchAt({ termStart: at(E) }, { termEnd: null }), null);
});
/** A seller whose next receipt skips a call number: the chain of its own receipts contradicts it. */
const skipCall = (msg) => (msg.receipt ? { ...msg, receipt: { ...msg.receipt, calls: msg.receipt.calls + 1 } } : null);
/** A seller that over-counts the first receipt by k units, every field consistent (no contradiction, a divergence). */
const overCount = (k) => (msg) => {
  if (!msg.receipt) return null;
  const r = msg.receipt;
  const extra = BigInt(k) * sats('0.0001');
  return { ...msg, receipt: { ...r, unitsOut: r.unitsOut + k, cumUnits: r.cumUnits + k, price: amt(sats(r.price) + extra),
    cumPrice: amt(sats(r.cumPrice) + extra), balance: amt(sats(r.balance) - extra) } };
};
const disputeText = /^J41-CONTRACT-DISPUTE\|v:1\|Nonce:([0-9a-f]{64})\|Basis:(proof|count)\|BuyerUnits:(\d+)\|SellerUnits:(\d+)\|Evidence:([0-9a-f]{64})\|Ts:\d+$/;

async function contradicted() {
  const t = await activeWorld();
  assert.equal((await call(t, t.localId, 'one')).status, 200);
  t.tamperMsg = skipCall;
  assert.equal((await call(t, t.localId, 'two')).status, 200, 'the answer itself is delivered');
  return t;
}

test('RESOLUTIONS offers a dispute, and (owner round) its withdrawal', () => {
  assert.deepEqual(RESOLUTIONS, ['resume', 'resume_accept_seller_count', 'resume_checkpoint', 'end', 'dispute', 'withdraw']);
});

test('a contradiction pauses the contract with both counts', async () => {
  const t = await contradicted();
  const p = events(t, 'contract.paused');
  assert.equal(p.length, 1);
  const L = rec(t).ledger;
  const top = Math.max(...t.store.evidence(t.localId).packs.map((x) => readReceipt(x).cumUnits));
  assert.deepEqual({ reason: p[0].data.reason, buyerUnits: p[0].data.buyerUnits, sellerUnits: p[0].data.sellerUnits },
    { reason: 'contradiction', buyerUnits: L.own.units, sellerUnits: top });
  assert.equal(rec(t).paused.reason, 'contradiction');
  assert.equal(rec(t).paused.sellerUnits, top);
  assert.equal(t.w.records.get(t.id).state, 'paused');
  await assert.rejects(call(t, t.localId, 'three'), (e) => e.code === 'contract_paused');
});

test('dispute on a contradiction sends a proof and the case shows found_buyer', async () => {
  const t = await contradicted();
  const end0 = effectiveEnd(rec(t));
  assert.ok(Number.isInteger(end0));
  const out = await t.engine.pauseResolution(t.localId, 'dispute');
  assert.equal(t.disputes.length, 1);
  const body = t.disputes[0];
  const m = disputeText.exec(body.text);
  assert.ok(m, body.text);
  assert.equal(m[1], t.localId);
  assert.equal(m[2], 'proof');
  assert.equal(body.evidence.length, 2, 'the two receipts whose chain breaks');
  assert.equal(m[5], contractEvidenceHash(body.evidence));
  assert.deepEqual(body.evidence, t.store.evidence(t.localId).packs.slice(-2));
  assert.deepEqual(out.dispute, { id: 'd-1', state: 'found_buyer', how: 'proof' });
  assert.equal(rec(t).dispute.state, 'found_buyer');
  const done = events(t, 'contract.dispute_resolved');
  assert.equal(done.length, 1);
  assert.deepEqual({ reason: done[0].data.reason, dispute: done[0].data.dispute }, { reason: 'proof', dispute: { id: 'd-1', state: 'found_buyer', how: 'proof' } });
  assert.equal(rec(t).disputeSeconds, 600, 'the paused time added back is read');
  assert.equal(effectiveEnd(rec(t)), end0 + 600, 'and moves the effective term end');
  assert.equal(t.w.records.get(t.id).state, 'paused', 'the contract stays paused until the owner resumes');
  await t.engine.pauseResolution(t.localId, 'resume');
  assert.equal((await call(t, t.localId, 'after')).status, 200, 'calls flow again: the old contradiction is not found twice');
  assert.equal(events(t, 'contract.paused').length, 1);
});

test('owner round: a contradiction found stays found when an honest receipt still in flight lands after it', async () => {
  const t = await activeWorld();
  assert.equal((await call(t, t.localId, 'one')).status, 200);
  t.upstream = async (c) => {
    if (/three/.test(c.body.toString())) await new Promise((r) => setTimeout(r, 30));
    return chatAnswer('ok');
  };
  t.tamperMsg = (msg) => (msg.receipt && msg.receipt.calls === 2 ? skipCall(msg) : null);
  const outs = await Promise.allSettled([call(t, t.localId, 'two'), call(t, t.localId, 'three')]);
  assert.equal(outs[1].status, 'fulfilled', 'the third call was in flight and is answered');
  assert.equal(rec(t).paused.reason, 'contradiction');
  assert.equal(rec(t).ledger.calls, 3, 'its receipt landed after the contradiction was found');
  await t.engine.pauseResolution(t.localId, 'dispute');
  assert.equal(disputeText.exec(t.disputes[0].text)[2], 'proof', 'the proof is still the evidence');
});

test('dispute on a divergence sends a count with the last receipt', async () => {
  const t = await activeWorld();
  t.upstream = async () => chatAnswer('x'.repeat(3992));
  t.tamperMsg = overCount(21);
  await call(t);
  assert.equal(rec(t).paused.reason, 'divergence');
  const out = await t.engine.pauseResolution(t.localId, 'dispute');
  const body = t.disputes[0];
  const m = disputeText.exec(body.text);
  const L = rec(t).ledger;
  const kept = t.store.evidence(t.localId).packs;
  assert.equal(m[2], 'count');
  assert.deepEqual(body.evidence, [kept[kept.length - 1]]);
  assert.equal(Number(m[3]), L.own.units);
  assert.equal(Number(m[4]), readReceipt(body.evidence[0]).cumUnits);
  assert.ok(Number(m[3]) < Number(m[4]));
  assert.deepEqual(out.dispute, { id: 'd-1', state: 'open', how: null });
  assert.equal(events(t, 'contract.dispute_resolved').length, 0);
  // Junction41 finds it; its webhook brings the finding.
  t.resolveDispute(t.id, 'found_buyer', 'accepted');
  await t.engine.onContractEvent('contract.dispute_resolved', t.id);
  assert.deepEqual(rec(t).dispute, { ...rec(t).dispute, state: 'found_buyer', how: 'accepted' });
  assert.equal(events(t, 'contract.dispute_resolved').length, 1);
  await t.engine.onContractEvent('contract.dispute_resolved', t.id); // the same webhook again (a retry)
  assert.equal(events(t, 'contract.dispute_resolved').length, 1, 'a finding is told once');
  await assert.rejects(t.engine.pauseResolution(t.localId, 'dispute'), (e) => e.code === 'CONTRACT_DISPUTE_DONE', 'one dispute per pause');
});

test('an open dispute is checked every 10 minutes', async () => {
  const t = await activeWorld();
  t.upstream = async () => chatAnswer('x'.repeat(3992));
  t.tamperMsg = overCount(21);
  await call(t);
  await t.engine.pauseResolution(t.localId, 'dispute');
  t.resolveDispute(t.id, 'found_buyer', 'unanswered'); // no webhook arrives
  const reads = () => t.disputeReads;
  const before = reads();
  t.clock += 599;
  await t.engine.checkDisputesDue();
  assert.equal(reads(), before, 'not before 10 minutes');
  assert.equal(rec(t).dispute.state, 'open');
  t.clock += 1;
  await t.engine.checkDisputesDue();
  assert.equal(reads(), before + 1);
  assert.equal(rec(t).dispute.state, 'found_buyer');
  assert.equal(events(t, 'contract.dispute_resolved')[0].data.reason, 'unanswered');
  t.clock += 3600;
  await t.engine.checkDisputesDue();
  assert.equal(reads(), before + 1, 'a dispute found is not read again');
});

test('dispute is not offered for a canary pause', async () => {
  const t = await activeWorld();
  await call(t);
  await t.engine.pauseContract(t.localId, 'canary');
  assert.equal(events(t, 'contract.paused')[0].data.buyerUnits, undefined, 'a canary pause carries no counts');
  await assert.rejects(t.engine.pauseResolution(t.localId, 'dispute'), (e) => e.code === 'not_disputable');
  assert.equal(t.disputes.length, 0);
});

test('owner round: ending with an open dispute keeps it; its finding still comes, with no time back', async () => {
  const t = await activeWorld();
  t.upstream = async () => chatAnswer('x'.repeat(3992));
  t.tamperMsg = overCount(21);
  await call(t);
  await t.engine.pauseResolution(t.localId, 'dispute');
  t.tamperMsg = null;
  await t.engine.pauseResolution(t.localId, 'end');
  assert.equal(t.w.records.get(t.id).state, 'ended');
  assert.equal(t.withdrawals.length, 0, 'nothing withdrawn');
  assert.equal(rec(t).dispute.state, 'open', 'the dispute goes on');
  assert.equal(events(t, 'contract.dispute_resolved').length, 0);
  t.resolveDispute(t.id, 'found_buyer', 'accepted');
  await t.engine.onContractEvent('contract.dispute_resolved', t.id);
  assert.equal(rec(t).dispute.state, 'found_buyer', 'the finding reaches the ended contract');
  assert.equal(events(t, 'contract.dispute_resolved').at(-1).data.reason, 'accepted');
  assert.equal(rec(t).disputeSeconds || 0, 0, 'an ended contract gets its credit back at settlement, not time');
});

// ── Owner round (after 1F review I1): ending keeps a dispute; withdrawing is its own signed action ──
async function disputedWorld(before) {
  const t = await activeWorld();
  const extra = before ? await before(t) : null;
  t.upstream = async () => chatAnswer('x'.repeat(3992));
  t.tamperMsg = overCount(21);
  await call(t);
  assert.equal(rec(t).paused.reason, 'divergence');
  await t.engine.pauseResolution(t.localId, 'dispute');
  assert.equal(rec(t).dispute.state, 'open');
  return { t, extra };
}

test('owner round: withdrawDispute posts the buyer\'s signed withdrawal; the contract can then resume', async () => {
  const { t } = await disputedWorld();
  // Fable fix A2: a plain resume is refused first for the count; taking the seller's count, Junction41 refuses it while the dispute is open.
  await assert.rejects(t.engine.pauseResolution(t.localId, 'resume'), (e) => e.code === 'confirm_seller_count');
  await assert.rejects(t.engine.pauseResolution(t.localId, 'resume_accept_seller_count'), (e) => e.code === 'CONTRACT_DISPUTE_OPEN');
  const out = await t.engine.pauseResolution(t.localId, 'withdraw');
  assert.equal(t.withdrawals.length, 1);
  assert.match(t.withdrawals[0].text, new RegExp(`^J41-CONTRACT-DISPUTE-WITHDRAW\\|v:1\\|Nonce:${t.localId}\\|Ts:[0-9]+$`));
  assert.match(t.withdrawals[0].signature, /\S/);
  assert.deepEqual(out.dispute, { id: rec(t).dispute.id, state: 'withdrawn', how: 'withdrawn' });
  assert.equal(events(t, 'contract.dispute_resolved').at(-1).data.reason, 'withdrawn');
  // Fable fix A2: the seller still counts more: the owner takes its count by name.
  await t.engine.pauseResolution(t.localId, 'resume_accept_seller_count');
  assert.equal(t.w.records.get(t.id).state, 'active');
  await assert.rejects(t.engine.withdrawDispute(t.localId), (e) => e.code === 'no_dispute', 'nothing open: nothing posted');
  assert.equal(t.withdrawals.length, 1);
});

test('owner round: a withdrawal that crosses a finding is refused, and the finding is read at once', async () => {
  const { t } = await disputedWorld();
  t.resolveDispute(t.id, 'found_buyer', 'accepted'); // Junction41 found it; the webhook has not arrived
  await assert.rejects(t.engine.withdrawDispute(t.localId), (e) => e.code === 'CONTRACT_DISPUTE_NONE');
  assert.equal(rec(t).dispute.state, 'found_buyer', 'the owner sees the finding, not a dispute still open');
  assert.equal(events(t, 'contract.dispute_resolved').at(-1).data.reason, 'accepted');
});

test('owner round: a dispute left open by the end can still be withdrawn', async () => {
  const { t } = await disputedWorld();
  await t.engine.endContract(t.localId, 'buyer');
  assert.equal(rec(t).dispute.state, 'open');
  await t.engine.withdrawDispute(t.localId);
  assert.equal(rec(t).dispute.state, 'withdrawn');
});

test('owner round: the renewal switch ends a disputed predecessor at its end; the dispute goes on to its finding', async () => {
  const { t, extra: s } = await disputedWorld((w) => renewed(w, { carryCredit: false }));
  t.clock = t.termEnd(t.id);
  await t.engine.switchDue();
  assert.equal(t.w.records.get(t.id).state, 'ended', 'an open dispute no longer holds the switch');
  assert.equal(rec(t, s).switchPending, false);
  assert.equal(rec(t).dispute.state, 'open', 'and the dispute was not withdrawn');
  t.resolveDispute(t.id, 'found_buyer', 'accepted');
  await t.engine.checkDisputesDue();
  t.clock += 3600;
  await t.engine.checkDisputesDue();
  assert.equal(rec(t).dispute.state, 'found_buyer', 'the finding still comes');
  assert.equal(t.w.records.get(t.id).state, 'ended', 'no time back after the renewal started');
});

test('owner round: a finding after the renewal started does not hold the switch; time back before it does', async () => {
  // After: the renewal's start was fixed at activation; the paused time given back later does not move the switch.
  const { t, extra: s } = await disputedWorld((w) => renewed(w, { carryCredit: false }));
  const start = Date.parse(rec(t, s).termStart) / 1000;
  t.resolveDispute(t.id, 'found_buyer', 'accepted');
  await t.engine.onContractEvent('contract.dispute_resolved', t.id);
  assert.equal(rec(t).disputeSeconds, 600, 'the paused predecessor was given its time back');
  t.clock = start;
  await t.engine.switchDue();
  assert.equal(t.w.records.get(t.id).state, 'ended', 'switched at the renewal\'s own start');
  assert.equal(rec(t, s).switchPending, false);
  // Before: a renewal bought after the finding starts after the time given back, and the switch waits for it.
  const { t: u } = await disputedWorld();
  u.resolveDispute(u.id, 'found_buyer', 'accepted');
  await u.engine.onContractEvent('contract.dispute_resolved', u.id);
  // Fable fix A2: a finding for the buyer moves no count; a plain resume would take the seller's, so it is refused.
  await assert.rejects(u.engine.pauseResolution(u.localId, 'resume'), (e) => e.code === 'confirm_seller_count' && e.extraUnits > 0);
  await u.engine.pauseResolution(u.localId, 'resume', { acceptSellerCount: true });
  const s2 = await renewed(u, { carryCredit: false });
  assert.equal(Date.parse(rec(u, s2).termStart) / 1000, u.termEnd(u.id) + 600);
  u.clock = u.termEnd(u.id);
  await u.engine.switchDue();
  assert.equal(u.w.records.get(u.id).state, 'active', 'not before the time given back');
  u.clock = u.termEnd(u.id) + 600;
  await u.engine.switchDue();
  assert.equal(u.w.records.get(u.id).state, 'ended');
});

// ── 1F final review I2: a proof Junction41 refuses does not leave the pause undisputable ──
test('1F review I2: a refused proof falls back to a count dispute when the counts disagree', async () => {
  const t = await activeWorld();
  assert.equal((await call(t, t.localId, 'one')).status, 200);
  t.tamperMsg = (msg) => { const o = overCount(21)(msg); return o ? skipCall(o) : null; };
  await call(t, t.localId, 'two');
  assert.equal(rec(t).paused.reason, 'contradiction');
  t.proofRefuse = 'CONTRACT_PROOF_SIG';
  const out = await t.engine.pauseResolution(t.localId, 'dispute');
  assert.deepEqual(t.disputes.map((d) => disputeText.exec(d.text)[2]), ['proof', 'count'], 'the proof first, then the count');
  assert.equal(out.dispute.state, 'open', 'the seller now answers the count');
  assert.equal(t.disputes[1].evidence.length, 1);
});

test('1F review I2: a refused proof with no count to dispute is refused with Junction41\'s code, once', async () => {
  const t = await contradicted();
  t.proofRefuse = 'CONTRACT_PROOF_SIG';
  await assert.rejects(t.engine.pauseResolution(t.localId, 'dispute'), (e) => e.code === 'CONTRACT_PROOF_SIG');
  assert.equal(t.disputes.length, 1, 'no count was sent: the seller counted no more than the buyer');
});

// ── Owner round: an unrecorded pause is posted again from the minute's housekeeping ──
test('owner round: an unrecorded pause is posted again from the housekeeping, with backoff, until Junction41 records it', async () => {
  const t = await activeWorld();
  t.upstream = async () => chatAnswer('x'.repeat(3992));
  t.tamperMsg = overCount(21);
  t.pauseFails = 3;
  await call(t);
  assert.equal(rec(t).paused.posted, false);
  assert.equal(t.pauses.length, 1);
  await t.engine.postPausesDue();
  assert.equal(t.pauses.length, 2, 'posted again at once');
  await t.engine.postPausesDue();
  assert.equal(t.pauses.length, 2, 'then not before its backoff');
  t.clock += 2;
  await t.engine.postPausesDue();
  assert.equal(t.pauses.length, 3);
  t.clock += 3;
  await t.engine.postPausesDue();
  assert.equal(t.pauses.length, 3, 'the backoff doubles');
  t.clock += 1;
  await t.engine.postPausesDue();
  assert.equal(t.pauses.length, 4);
  assert.equal(rec(t).paused.posted, true);
  assert.equal(t.w.records.get(t.id).state, 'paused');
  t.clock += 3600;
  await t.engine.postPausesDue();
  assert.equal(t.pauses.length, 4, 'a recorded pause is not posted again');
});

test('owner round: a pause Junction41 already holds (its answer was lost) counts as recorded', async () => {
  const t = await activeWorld();
  t.upstream = async () => chatAnswer('x'.repeat(3992));
  t.tamperMsg = overCount(21);
  t.losePauseResponses = 1;
  await call(t);
  assert.equal(rec(t).paused.posted, false);
  assert.equal(t.w.records.get(t.id).state, 'paused', 'Junction41 recorded it');
  await t.engine.postPausesDue();
  assert.equal(rec(t).paused.posted, true, 'its refusal of a second pause is read as recorded');
  t.clock += 3600;
  await t.engine.postPausesDue();
  assert.equal(t.pauses.length, 2);
});

test('owner round: a pause Junction41 refuses because the contract is not active (suspended) stays unrecorded and is tried later', async () => {
  const t = await activeWorld();
  await call(t);
  t.w.records.set(t.id, { ...t.w.records.get(t.id), state: 'suspended' });
  await t.engine.pauseContract(t.localId, 'canary');
  await t.engine.postPausesDue();
  assert.equal(rec(t).paused.posted, false);
  assert.equal(t.pauses.length, 2);
  t.w.records.set(t.id, { ...t.w.records.get(t.id), state: 'active' });
  t.clock += 2;
  await t.engine.postPausesDue();
  assert.equal(rec(t).paused.posted, true);
});

// ── 1F final review M6: a pause Junction41 never recorded is posted again before a dispute ──
test('1F review M6: a pause Junction41 did not record is posted again before the dispute', async () => {
  const t = await activeWorld();
  t.upstream = async () => chatAnswer('x'.repeat(3992));
  t.tamperMsg = overCount(21);
  t.pauseFails = 1;
  await call(t);
  assert.equal(rec(t).paused.reason, 'divergence');
  assert.equal(t.w.records.get(t.id).state, 'active', 'Junction41 never heard of the pause');
  assert.equal(rec(t).paused.posted, false);
  const out = await t.engine.pauseResolution(t.localId, 'dispute');
  assert.equal(t.w.records.get(t.id).state, 'paused', 'posted again first');
  assert.equal(rec(t).paused.posted, true);
  assert.equal(out.dispute.state, 'open');
});

test('1F review M6: a pause that still cannot be posted refuses the dispute with its reason, nothing sent', async () => {
  const t = await activeWorld();
  t.upstream = async () => chatAnswer('x'.repeat(3992));
  t.tamperMsg = overCount(21);
  t.pauseFails = 2;
  await call(t);
  await assert.rejects(t.engine.pauseResolution(t.localId, 'dispute'), (e) => e.code === 'pause_unrecorded');
  assert.equal(t.disputes.length, 0);
});

test('1F review I2: only a proof refusal falls back to a count; any other failure is reported as it is', async () => {
  const t = await activeWorld();
  assert.equal((await call(t, t.localId, 'one')).status, 200);
  t.tamperMsg = (msg) => { const o = overCount(21)(msg); return o ? skipCall(o) : null; };
  await call(t, t.localId, 'two');
  t.proofRefuse = 'CHAIN_UNAVAILABLE';
  await assert.rejects(t.engine.pauseResolution(t.localId, 'dispute'), (e) => e.code === 'CHAIN_UNAVAILABLE');
  assert.equal(t.disputes.length, 1, 'no count sent after a failure that was not the proof\'s');
});
