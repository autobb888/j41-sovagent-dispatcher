'use strict';
// Owner-decisions round, final review A, I-1 (Task 5 N-1): a dispute refund's txid is queued and submitted again on
// every dispute sweep until J41 has recorded it. Through the real cli.js functions; J41 and the wallet are fakes
// (no money moves).
//
// Before: the dispatcher submitted the txid once, straight after the send. J41 records a refund only once it is in
// a block, so the answer was REFUND_UNCONFIRMED and nothing ever submitted it again.
const test = require('node:test');
const { fits } = require('./helpers/refund-fits');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-dispute-resubmit-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';

const j41Dir = path.join(TEST_HOME, '.j41');
const dispDir = path.join(j41Dir, 'dispatcher');
fs.mkdirSync(dispDir, { recursive: true });

const {
  drainPendingRefunds, sweepDisputesForRefund, refundsReport, refundsList, DISPUTE_REPORTS_PATH,
  markRefundInflight, readRefundInflight, _resetDispatcherRateLimit,
} = require('../src/cli.js');
const {
  classifyDisputeRefundAnswer, queueDisputeReport, loadDisputeReports, settleDisputeReport, STALE_DISPUTE_REPORT_MS,
} = require('../src/dispute-refund-reports.js');

const LEDGER = path.join(dispDir, 'pending-refunds.json');
const REFUNDED = path.join(dispDir, 'refunded-jobs.json');
const ALLOWLIST = path.join(j41Dir, 'financial-allowlist.json');
const BUYER_I = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const TX = (c) => c.repeat(64).slice(0, 64);
const JOB = 'job-dispute-0001';

function j41Error(statusCode, code, message = code) {
  const e = new Error(message); e.statusCode = statusCode; e.code = code; return e;
}

/** A J41 whose refund-txid route answers what `answers` says, in order (the last one repeats). null = 200. */
function fakeJ41(answers) {
  const j = { submits: [], chat: [], listCalls: 0, answers: [...answers] };
  j.client = {
    submitRefundTxid: async (jobId, txid) => {
      j.submits.push({ jobId, txid });
      const a = j.answers.length > 1 ? j.answers.shift() : j.answers[0];
      if (a) throw a;
      return { status: 'ok', txid };
    },
    sendChatMessage: async (jobId, text) => { j.chat.push({ jobId, text }); },
    // The sweep's own listing: no disputed jobs (this file is about what was already sent).
    request: async (method, p) => { j.listCalls += 1; if (method === 'GET' && p.startsWith('/v1/me/jobs')) return { data: [] }; throw j41Error(404, 'NO_ROUTE'); },
    getDispute: async () => null,
    resolveNames: async () => ({}),
  };
  return j;
}
function makeState(j, sends) {
  return fits({
    agents: [{ id: 'agent-1', identity: 'test@', iAddress: 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D', address: 'RSELF', wif: 'wif-test' }],
    agentSessions: new Map(),
    emitEvent: () => {},
    _testAgentSession: { sendCurrency: async (addr, amt) => { sends.push({ addr, amt }); return TX(String(sends.length)); }, client: j.client },
  }, { addresses: [BUYER_I] });
}
function reset() {
  for (const f of [LEDGER, REFUNDED, DISPUTE_REPORTS_PATH]) if (fs.existsSync(f)) fs.unlinkSync(f);
  fs.rmSync(path.join(dispDir, 'refund-locks'), { recursive: true, force: true });
  fs.rmSync(path.join(dispDir, 'paid-back'), { recursive: true, force: true });
  fs.rmSync(path.join(dispDir, 'refund-inflight'), { recursive: true, force: true });
  fs.writeFileSync(ALLOWLIST, JSON.stringify({ permanent: [{ address: BUYER_I, added: '2026-01-01T00:00:00.000Z' }], operator: [], active_jobs: [] }, null, 2));
  _resetDispatcherRateLimit(false);
}
const approved = (over = {}) => ({
  [JOB]: { status: 'approved', agentInfoId: 'agent-1', buyerAddress: BUYER_I, disputeId: 'disp-1', orphan: { currency: 'VRSC' }, refundAmount: 1.5, refundPercent: 50, ...over },
});
const queue = () => (fs.existsSync(DISPUTE_REPORTS_PATH) ? JSON.parse(fs.readFileSync(DISPUTE_REPORTS_PATH, 'utf8')) : {});
async function quiet(fn) {
  const said = []; const err = console.error; const log = console.log;
  console.error = (...a) => said.push(a.join(' ')); console.log = (...a) => said.push(a.join(' '));
  try { const out = await fn(); return { out, text: said.join('\n') }; } finally { console.error = err; console.log = log; }
}

test('R1: REFUND_UNCONFIRMED at the first submit → the txid is kept and submitted again each sweep until J41 records it; one send', async () => {
  reset();
  const j = fakeJ41([j41Error(400, 'REFUND_UNCONFIRMED'), j41Error(400, 'REFUND_UNCONFIRMED'), null]);
  const sends = []; const state = makeState(j, sends);
  fs.writeFileSync(LEDGER, JSON.stringify(approved(), null, 2));
  await quiet(() => drainPendingRefunds(state));
  assert.equal(sends.length, 1);
  assert.deepEqual(j.submits, [{ jobId: JOB, txid: TX('1') }]);
  assert.equal(queue()[JOB].txid, TX('1'));
  assert.equal(queue()[JOB].agentInfoId, 'agent-1');

  await quiet(() => sweepDisputesForRefund(state)); // still unconfirmed
  assert.equal(j.submits.length, 2);
  assert.equal(queue()[JOB].txid, TX('1'));

  const third = await quiet(() => sweepDisputesForRefund(state)); // recorded
  assert.equal(j.submits.length, 3);
  assert.deepEqual(queue(), {});
  assert.match(third.text, /J41 recorded the refund/);

  await quiet(() => sweepDisputesForRefund(state)); // nothing left to submit
  assert.equal(j.submits.length, 3);
  assert.equal(sends.length, 1, 'nothing is ever sent again');
  assert.ok(j.submits.every((s) => s.txid === TX('1')));
});

test('R2: the txid is queued BEFORE the first submit (a crash in between loses nothing)', async () => {
  reset();
  const j = fakeJ41([null]);
  let queuedAtSubmit = null;
  const real = j.client.submitRefundTxid;
  j.client.submitRefundTxid = async (...a) => { queuedAtSubmit = queue()[JOB] ? queue()[JOB].txid : null; return real(...a); };
  const sends = []; const state = makeState(j, sends);
  fs.writeFileSync(LEDGER, JSON.stringify(approved(), null, 2));
  await quiet(() => drainPendingRefunds(state));
  assert.equal(queuedAtSubmit, TX('1'));
  assert.deepEqual(queue(), {}, 'recorded at once: nothing left queued');
});

test('R3: ALREADY_SUBMITTED ends the queue only when J41 names this txid; a network failure and a 503 keep it', async () => {
  for (const [first, kept, onFile] of [[j41Error(409, 'ALREADY_SUBMITTED'), false, TX('1')], [j41Error(409, 'ALREADY_SUBMITTED'), true, null], [new Error('fetch failed'), true], [j41Error(503, 'RETRY'), true], [j41Error(429, 'RATE_LIMITED'), true], [j41Error(401, 'UNAUTHORIZED'), true]]) {
    reset();
    const j = fakeJ41([first]);
    if (onFile) j.client.getDispute = async () => ({ data: { id: 'disp-1', refund_txid: onFile } });
    const sends = []; const state = makeState(j, sends);
    fs.writeFileSync(LEDGER, JSON.stringify(approved(), null, 2));
    await quiet(() => drainPendingRefunds(state));
    assert.equal(sends.length, 1);
    assert.equal(!!queue()[JOB], kept, String(first.code || first.message));
  }
});

test('R4: NO_REFUND_PENDING (J41\'s watcher recorded it, the job is resolved) stops the re-submits', async () => {
  reset();
  const j = fakeJ41([j41Error(400, 'REFUND_UNCONFIRMED'), j41Error(400, 'NO_REFUND_PENDING')]);
  const sends = []; const state = makeState(j, sends);
  fs.writeFileSync(LEDGER, JSON.stringify(approved(), null, 2));
  await quiet(() => drainPendingRefunds(state));
  assert.ok(queue()[JOB]);
  const { text } = await quiet(() => sweepDisputesForRefund(state));
  assert.deepEqual(queue(), {});
  assert.match(text, /no refund pending/);
  await quiet(() => sweepDisputesForRefund(state));
  assert.equal(j.submits.length, 2);
});

test('R5: a refusal for good is kept as refused, said loudly, never re-submitted and never re-sent', async () => {
  reset();
  const j = fakeJ41([j41Error(400, 'REFUND_UNCONFIRMED'), j41Error(400, 'INSUFFICIENT_REFUND', 'Refund amount is insufficient')]);
  const sends = []; const state = makeState(j, sends);
  fs.writeFileSync(LEDGER, JSON.stringify(approved(), null, 2));
  await quiet(() => drainPendingRefunds(state));
  const { text } = await quiet(() => sweepDisputesForRefund(state));
  assert.match(text, /REFUSED the refund transaction/);
  assert.equal(queue()[JOB].refusedCode, 'INSUFFICIENT_REFUND');
  await quiet(() => sweepDisputesForRefund(state));
  await quiet(() => drainPendingRefunds(state));
  assert.equal(j.submits.length, 2);
  assert.equal(sends.length, 1);
  const listed = await quiet(() => refundsList(state, {}));
  assert.match(listed.text, /dispute refund\(s\) PAID and not yet recorded/);
  assert.match(listed.text, /J41 REFUSED it \(INSUFFICIENT_REFUND/);
});

test('R6: a queued txid of a sovagent that is not this sweep\'s is left alone', async () => {
  reset();
  queueDisputeReport(DISPUTE_REPORTS_PATH, 'job-other', { txid: TX('a'), agentInfoId: 'agent-2' });
  const j = fakeJ41([null]);
  await quiet(() => sweepDisputesForRefund(makeState(j, [])));
  assert.equal(j.submits.length, 0);
  assert.equal(queue()['job-other'].txid, TX('a'));
});

test('R7: an unreadable queue file stops the re-submits with a message and does not stop the sweep', async () => {
  reset();
  fs.writeFileSync(DISPUTE_REPORTS_PATH, '{ not json');
  const j = fakeJ41([null]);
  const { text } = await quiet(() => sweepDisputesForRefund(makeState(j, [])));
  assert.match(text, /unreadable dispute-refund-reports file/);
  assert.equal(j.submits.length, 0);
  assert.ok(j.listCalls > 0, 'the rest of the sweep still ran');
  fs.unlinkSync(DISPUTE_REPORTS_PATH);
});

test('R8: `refunds report` of an unconfirmed txid queues it; the sweep records it and lifts the blocked send', async () => {
  reset();
  const j = fakeJ41([j41Error(400, 'REFUND_UNCONFIRMED'), null]);
  const sends = []; const state = makeState(j, sends);
  fs.writeFileSync(LEDGER, JSON.stringify(approved(), null, 2));
  markRefundInflight(JOB, { buyerAddress: BUYER_I, amount: 1.5, currency: 'VRSC' }); // a send whose outcome is unknown
  const first = await quiet(() => refundsReport(state, JOB, TX('b')));
  assert.equal(first.out.recorded, false);
  assert.equal(first.out.queued, true);
  assert.match(first.text, /submitted again on every dispute sweep/);
  assert.ok(readRefundInflight(JOB), 'the block stays until J41 has recorded it');
  assert.equal(queue()[JOB].txid, TX('b'));
  await quiet(() => sweepDisputesForRefund(state));
  assert.deepEqual(queue(), {});
  assert.equal(readRefundInflight(JOB), null);
  assert.match(fs.readFileSync(REFUNDED, 'utf8'), new RegExp(JOB));
  assert.equal(sends.length, 0, 'a report never sends');
});

test('R9: the stale warning is said once, and the txid keeps being submitted', async () => {
  reset();
  queueDisputeReport(DISPUTE_REPORTS_PATH, JOB, { txid: TX('c'), agentInfoId: 'agent-1', queuedAt: new Date(Date.now() - STALE_DISPUTE_REPORT_MS - 60000).toISOString() });
  const j = fakeJ41([j41Error(400, 'TX_NOT_FOUND')]);
  const state = makeState(j, []);
  const a = await quiet(() => sweepDisputesForRefund(state));
  assert.match(a.text, /still does not see the refund transaction/);
  const b = await quiet(() => sweepDisputesForRefund(state));
  assert.doesNotMatch(b.text, /still does not see the refund transaction/);
  assert.equal(j.submits.length, 2);
  assert.ok(queue()[JOB].staleWarnedAt);
});

test('classifyDisputeRefundAnswer', () => {
  const c = (status, code) => { const r = classifyDisputeRefundAnswer(j41Error(status, code)); return r.done ? 'done' : r.closed ? 'closed' : r.retry ? 'retry' : 'refused'; };
  assert.equal(classifyDisputeRefundAnswer(null).done, true);
  assert.equal(c(409, 'ALREADY_SUBMITTED'), 'done');
  assert.equal(c(400, 'NO_REFUND_PENDING'), 'closed');
  for (const code of ['REFUND_UNCONFIRMED', 'TX_NOT_FOUND', 'TX_VERIFICATION_FAILED']) assert.equal(c(400, code), 'retry', code);
  assert.equal(c(503, 'RETRY'), 'retry');
  assert.equal(c(500, 'INTERNAL'), 'retry');
  assert.equal(c(429, 'RATE_LIMITED'), 'retry');
  assert.equal(c(408, 'TIMEOUT'), 'retry');
  assert.equal(c(401, 'UNAUTHORIZED'), 'retry');
  assert.equal(c(403, 'FORBIDDEN'), 'retry');
  assert.equal(classifyDisputeRefundAnswer(new Error('fetch failed')).retry, true);
  for (const [s, code] of [[409, 'TXID_REUSED'], [400, 'INSUFFICIENT_REFUND'], [403, 'REFUND_NOT_SELLER_FUNDED'], [403, 'NOT_SELLER'], [400, 'INVALID_TXID'], [404, 'NOT_FOUND'], [400, 'TX_PREDATES_JOB']]) {
    assert.equal(c(s, code), 'refused', code);
  }
});

test('the queue file: a txid is required, the same txid keeps its first date, unreadable throws', () => {
  reset();
  assert.throws(() => queueDisputeReport(DISPUTE_REPORTS_PATH, JOB, { txid: 'nope' }), /needs a txid/);
  queueDisputeReport(DISPUTE_REPORTS_PATH, JOB, { txid: TX('D'), agentInfoId: 'agent-1', queuedAt: '2026-12-01T00:00:00.000Z' });
  assert.equal(loadDisputeReports(DISPUTE_REPORTS_PATH)[JOB].txid, TX('d'), 'stored in lower case');
  queueDisputeReport(DISPUTE_REPORTS_PATH, JOB, { txid: TX('d'), agentInfoId: 'agent-1' });
  assert.equal(loadDisputeReports(DISPUTE_REPORTS_PATH)[JOB].queuedAt, '2026-12-01T00:00:00.000Z');
  settleDisputeReport(DISPUTE_REPORTS_PATH, JOB, null);
  assert.deepEqual(loadDisputeReports(DISPUTE_REPORTS_PATH), {});
  fs.writeFileSync(DISPUTE_REPORTS_PATH, '[]');
  assert.throws(() => loadDisputeReports(DISPUTE_REPORTS_PATH), /not an object/);
  fs.unlinkSync(DISPUTE_REPORTS_PATH);
});
