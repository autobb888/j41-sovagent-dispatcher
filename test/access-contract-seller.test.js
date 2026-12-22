'use strict';
// Stage 1F Task 8: the seller's owner sees and answers contract disputes. Nothing answers on its own: a dispute left
// unanswered is found for the buyer by Junction41 at its 72-hour deadline.
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-seller-disputes-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { world, SELLER, NOW } = require('./helpers/seller-world');
const { keyOf } = require('./helpers/key-of');
const { createContractSigner } = require('../src/sign-broker');
const { ownerRoutes } = require('../src/harness-owner');
const { startControlApi } = require('../src/control-api');
const { runContractsCommand } = require('../src/access-contract-seller');
const {
  buildContractDisputeAnswerText, buildContractDisputeText, buildContractReviewText,
} = require('@junction41/sovagent-sdk/dist/signing/contract-messages.js');

const DEADLINE = new Date((NOW + 72 * 3600) * 1000).toISOString();

/** A contract the seller accepted, now paused by the buyer, with Junction41's dispute `d` (or none). */
async function disputed(d = { state: 'open', how: null }) {
  const w = await world();
  const req = await w.request();
  const id = req.record.id;
  assert.deepEqual(await w.engine.onContractRequested(id), { ok: true, action: 'accepted' });
  w.records.set(id, { ...w.records.get(id), state: 'paused' });
  if (d) w.disputes.set(id, { id: 'd-1', contractId: id, basis: 'count', buyerUnits: 10, sellerUnits: 12, deadlineAt: DEADLINE, ...d });
  return { w, id, nonce: req.record.nonce };
}
const noteOf = (w, nonce) => w.store.get(nonce).dispute;

test('a contract.disputed webhook records the dispute for the owner', async () => {
  const { w, id, nonce } = await disputed();
  assert.deepEqual(await w.engine.onContractEvent('contract.disputed', id), { ok: true });
  assert.deepEqual(noteOf(w, nonce), { disputeId: 'd-1', state: 'open', how: null, buyerUnits: 10, sellerUnits: 12, deadlineAt: DEADLINE });
  assert.ok(w.logs.some((l) => /disputed/.test(l) && /12/.test(l) && /10/.test(l) && l.includes(DEADLINE) && /contracts answer/.test(l)), w.logs.join('\n'));
  const ev = w.events.filter((e) => e.type === 'contract.disputed');
  assert.equal(ev.length, 1);
  assert.deepEqual(ev[0].data, { localId: nonce, contractId: id, disputeId: 'd-1', buyerUnits: 10, sellerUnits: 12, deadlineAt: DEADLINE });
  assert.deepEqual(w.engine.disputes().map((x) => [x.contractId, x.disputeId, x.buyerUnits, x.sellerUnits, x.deadlineAt]), [[id, 'd-1', 10, 12, DEADLINE]]);
  assert.equal(w.disputeAnswers.length, 0, 'nothing answers on its own');
  // Junction41 finds it (the deadline passed): the note follows, and it leaves the open list.
  w.disputes.set(id, { ...w.disputes.get(id), state: 'found_buyer', how: 'unanswered' });
  await w.engine.onContractEvent('contract.dispute_resolved', id);
  assert.equal(noteOf(w, nonce).state, 'found_buyer');
  assert.deepEqual(w.engine.disputes(), []);
  assert.equal(w.disputeAnswers.length, 0);
});

test('a dispute whose webhook was lost is found by the 5-minute reconcile', async () => {
  const { w, nonce } = await disputed();
  await w.engine.reconcile();
  assert.equal(noteOf(w, nonce).state, 'open');
  assert.equal(w.events.filter((e) => e.type === 'contract.disputed').length, 1);
  await w.engine.reconcile();
  assert.equal(w.events.filter((e) => e.type === 'contract.disputed').length, 1, 'told once');
});

test('answer accept signs the answer text and posts it', async () => {
  const { w, id, nonce } = await disputed();
  await w.engine.onContractEvent('contract.disputed', id);
  const out = await w.engine.answerDispute(id, 'accept');
  assert.equal(w.disputeAnswers.length, 1);
  const { body } = w.disputeAnswers[0];
  assert.match(body.text, new RegExp(`^J41-CONTRACT-DISPUTE-ANSWER\\|v:1\\|Nonce:${nonce}\\|Answer:accept\\|Ts:${NOW}$`));
  assert.match(body.signature, /^[A-Za-z0-9+/=]{40,}$/);
  assert.deepEqual({ state: out.state, how: out.how }, { state: 'found_buyer', how: 'accepted' });
  assert.equal(noteOf(w, nonce).state, 'found_buyer');
  // reject on another
  const r = await disputed();
  await r.w.engine.answerDispute(r.id, 'reject');
  assert.match(r.w.disputeAnswers[0].body.text, /\|Answer:reject\|/);
  assert.equal(noteOf(r.w, r.nonce).state, 'found_seller');
  await assert.rejects(r.w.engine.answerDispute(r.id, 'maybe'), (e) => e.code === 'bad_answer');
});

test('answer for a contract with no open dispute says so', async () => {
  const none = await disputed(null);
  await assert.rejects(none.w.engine.answerDispute(none.id, 'accept'), (e) => e.code === 'no_open_dispute' && /no open dispute/i.test(e.message));
  const found = await disputed({ state: 'found_buyer', how: 'proof' });
  await assert.rejects(found.w.engine.answerDispute(found.id, 'reject'), (e) => e.code === 'no_open_dispute');
  await assert.rejects(found.w.engine.answerDispute('c-unknown', 'accept'), (e) => e.code === 'unknown_contract');
  assert.equal(none.w.disputeAnswers.length + found.w.disputeAnswers.length, 0, 'nothing posted');
});

test('the seller signer signs an answer, and neither a dispute nor a review', async () => {
  const w = await world();
  const signer = createContractSigner({ key: keyOf({ wif: w.sellerKey.wif }), seller: SELLER });
  const nonce = 'ab'.repeat(32);
  assert.match(await signer.signMessage(buildContractDisputeAnswerText({ nonce, answer: 'reject', ts: NOW })), /\S/);
  await assert.rejects(signer.signMessage(`${buildContractDisputeAnswerText({ nonce, answer: 'reject', ts: NOW })}|x`), /CONTRACT_SIGN_REFUSED|Only a contract/);
  await assert.rejects(signer.signMessage(buildContractDisputeText({ nonce, basis: 'count', buyerUnits: 1, sellerUnits: 2, evidence: 'cd'.repeat(32), ts: NOW })), /CONTRACT_SIGN_REFUSED|Only a contract/);
  await assert.rejects(signer.signMessage(buildContractReviewText({ nonce, calls: 1, p50Ms: 1, p95Ms: 1, errors: 0, timeouts: 0, rating: 0, ts: NOW })), /CONTRACT_SIGN_REFUSED|Only a contract/);
});

test('the owner commands: contracts disputes lists them; contracts answer posts through the running dispatcher', async () => {
  const { w, id } = await disputed();
  await w.engine.onContractEvent('contract.disputed', id);
  const rt = { store: w.store, disputes: () => w.engine.disputes(), answerDispute: (cid, a) => w.engine.answerDispute(cid, a) };
  const routes = ownerRoutes({ sellerRuntimes: () => new Map([['agent-s', rt]]), registry: {}, buylists: {}, approvals: {}, fleet: {}, autoTopUp: {}, ruleSpend: {}, spend: {}, agentIds: () => [] });
  const api = startControlApi({}, {}, { port: 0, routes, harnessByToken: () => null });
  await new Promise((res) => api.server.once('listening', res));
  const opts = { port: api.server.address().port, token: api.token };
  try {
    const out = [];
    const io = { log: (l) => out.push(String(l)) };
    const list = await runContractsCommand('disputes', [], {}, io, opts);
    assert.deepEqual(list.map((x) => [x.agentId, x.contractId, x.buyerUnits, x.sellerUnits, x.deadlineAt]), [['agent-s', id, 10, 12, DEADLINE]]);
    assert.ok(out.some((l) => l.includes(id) && /12/.test(l) && /10/.test(l) && l.includes(DEADLINE)), out.join('\n'));
    await assert.rejects(runContractsCommand('answer', [id, 'maybe'], {}, io, opts), /accept\|reject/);
    await assert.rejects(runContractsCommand('answer', ['c-unknown', 'accept'], {}, io, opts), /404|unknown/i);
    const r = await runContractsCommand('answer', [id, 'reject'], {}, io, opts);
    assert.equal(r.state, 'found_seller');
    assert.equal(w.disputeAnswers.length, 1);
    assert.deepEqual(await runContractsCommand('disputes', [], {}, io, opts), []);
  } finally {
    await new Promise((res) => api.server.close(res));
  }
});

// ── Fable fix A2: the seller's owner is told what accepting does, and does not do ──
test('fix A2: accepting a dispute tells the seller\'s owner it records agreement and does not lower the ledger (engine and CLI)', async () => {
  const NOTE = 'Accepting records your agreement; it does not lower your ledger.';
  const { w, id } = await disputed();
  await w.engine.onContractEvent('contract.disputed', id);
  const rt = { store: w.store, disputes: () => w.engine.disputes(), answerDispute: (cid, a) => w.engine.answerDispute(cid, a) };
  const routes = ownerRoutes({ sellerRuntimes: () => new Map([['agent-s', rt]]), registry: {}, buylists: {}, approvals: {}, fleet: {}, autoTopUp: {}, ruleSpend: {}, spend: {}, agentIds: () => [] });
  const api = startControlApi({}, {}, { port: 0, routes, harnessByToken: () => null });
  await new Promise((res) => api.server.once('listening', res));
  const opts = { port: api.server.address().port, token: api.token };
  try {
    const out = [];
    const r = await runContractsCommand('answer', [id, 'accept'], {}, { log: (l) => out.push(String(l)) }, opts);
    assert.equal(r.note, NOTE);
    assert.ok(out.some((l) => l.includes(NOTE)), out.join('\n'));
  } finally {
    await new Promise((res) => api.server.close(res));
  }
  const rj = await disputed();
  const out2 = await rj.w.engine.answerDispute(rj.id, 'reject');
  assert.equal(out2.note, undefined, 'a rejection carries no such note');
});
