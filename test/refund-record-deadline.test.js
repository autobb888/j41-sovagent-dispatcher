'use strict';
/**
 * Items 19 and 21 (Task 5b): a sent refund's platform record, and a refund send that hangs.
 *
 * 19: submitRefundTxid was tried once and the ledger entry was dropped either way, so a lost
 *     answer left the dispute open on the platform for good. Now the SAME txid is retried,
 *     409 ALREADY_SUBMITTED counts as recorded, and the entry stays until it is recorded. The
 *     next SDK names the txid of a broadcast whose outcome it cannot know (err.txid); the marker
 *     keeps it and the drain records the refund once the chain shows it.
 * 21: once the SDK resends a broadcast, a send can take ~95 s (~210 s through 429s). The drain
 *     stops waiting after a deadline, the send is ambiguous until it settles, and nothing pays the
 *     refund again meanwhile — not a second drain, not an approve, not an attempt whose lock was
 *     stolen. Exactly one broadcast, whatever interleaves.
 *
 * Errors of the next SDK are faked here (broadcastAmbiguous, txid); the dispatcher pins 2.16.1.
 * HOME is sandboxed before cli.js is required (same pattern as refund-queue.test.js).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-refund-record-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';

const j41Dir = path.join(TEST_HOME, '.j41');
const dispDir = path.join(j41Dir, 'dispatcher');
fs.mkdirSync(dispDir, { recursive: true });
fs.writeFileSync(path.join(j41Dir, 'financial-allowlist.json'), JSON.stringify({
  permanent: [{ address: 'iBuyerTest', added: '2026-01-01T00:00:00.000Z' }],
  operator: [],
  active_jobs: [],
}, null, 2));

const {
  attemptPendingRefund, drainPendingRefunds, refundsApprove, readRefundInflight, clearRefundInflight,
  markRefundInflight, _resetDispatcherRateLimit,
} = require('../src/cli.js');

// The refund paths console.log every step, and this file's late-settling sends log after their
// test has moved on. stdout is also the test runner's channel from this process: in combined runs
// the runner intermittently failed to deserialize this file's stream ("Unable to deserialize cloned
// data") right after such lines. Nothing here asserts on stdout, so it is kept quiet.
const quietLog = console.log;
console.log = () => {};
test.after(() => { console.log = quietLog; });

const LEDGER = path.join(dispDir, 'pending-refunds.json');
const REFUNDED = path.join(dispDir, 'refunded-jobs.json');
const LOCKS = path.join(dispDir, 'refund-locks');
const TX = 'ab'.repeat(32);
const TX2 = 'cd'.repeat(32);

const ledger = () => JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
const refunded = () => (fs.existsSync(REFUNDED) ? JSON.parse(fs.readFileSync(REFUNDED, 'utf8')) : []);
const tick = () => new Promise((r) => setImmediate(r));
const httpErr = (statusCode, code) => Object.assign(new Error(code), { statusCode, code });

function reset(entries) {
  _resetDispatcherRateLimit(false);
  fs.writeFileSync(REFUNDED, '[]');
  fs.writeFileSync(LEDGER, JSON.stringify(entries, null, 2));
  for (const id of Object.keys(entries)) clearRefundInflight(id);
}

function entry(over = {}) {
  return {
    status: 'approved',
    agentInfoId: 'agent-1',
    buyerAddress: 'iBuyerTest',
    disputeId: 'disp-1',
    orphan: { currency: 'VRSC', jobAmount: 1 },
    refundAmount: 1,
    refundPercent: 100,
    ...over,
  };
}

/** A session whose sendCurrency follows `send()` and whose submitRefundTxid follows `submit`. */
function session({ send = async () => TX, submit = [], txStatus = null } = {}) {
  const calls = { send: 0, submit: [], txStatus: [] };
  const plan = submit.slice();
  const s = {
    calls,
    sendCurrency: async (addr, amt) => { calls.send += 1; return send(addr, amt); },
    client: {
      submitRefundTxid: async (jobId, txid) => {
        calls.submit.push(txid);
        const step = plan.length ? plan.shift() : 'ok';
        if (step === 'ok') return { data: {} };
        throw step;
      },
      sendChatMessage: async () => {},
      getTxStatus: async (txid) => {
        calls.txStatus.push(txid);
        if (!txStatus) throw httpErr(404, 'TX_NOT_FOUND');
        return txStatus(txid);
      },
      // refundsApprove re-verifies the target before it sends.
      getJob: async (jid) => ({ id: jid, buyerVerusId: 'iBuyerTest', amount: 1, currency: 'VRSC' }),
      getDispute: async () => ({ id: 'disp-1', raised_by: 'iBuyerTest', action: 'pending' }),
      resolveNames: async () => [],
    },
  };
  return s;
}

function stateWith(sess) {
  return {
    agents: [{ id: 'agent-1', identity: 'test@', iAddress: 'iAgentSelf', address: 'RAgentSelf', wif: 'wif-test' }],
    agentSessions: new Map(),
    _testAgentSession: sess,
  };
}

/** A send that hangs until released. */
function hangingSend() {
  let release;
  const p = new Promise((resolve, reject) => { release = { resolve, reject }; });
  return { send: () => p, release };
}

// ── item 19: the platform record ──

test('19: a failed record is retried with the SAME txid; the entry goes only once it is recorded', async () => {
  reset({ 'job-r1': entry() });
  const sess = session({ submit: [httpErr(503, 'X'), httpErr(502, 'Y')] });
  await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
  assert.equal(sess.calls.send, 1);
  assert.deepEqual(sess.calls.submit, [TX, TX, TX]);
  assert.equal(ledger()['job-r1'], undefined, 'recorded → dropped');
});

test('19: a record that keeps failing keeps the entry; the next drain resubmits and never resends', async () => {
  reset({ 'job-r2': entry() });
  const down = session({ submit: [httpErr(503, 'A'), httpErr(503, 'B'), httpErr(503, 'C')] });
  await drainPendingRefunds(stateWith(down), { sendDeadlineMs: 5000 });
  assert.equal(down.calls.send, 1);
  const kept = ledger()['job-r2'];
  assert.ok(kept, 'not recorded → the entry stays');
  assert.equal(kept.refundTxid, TX);
  assert.equal(kept.status, 'approved');

  const up = session({ send: async () => TX2 });
  await drainPendingRefunds(stateWith(up), { sendDeadlineMs: 5000 });
  assert.equal(up.calls.send, 0, 'a sent refund is never sent again');
  assert.deepEqual(up.calls.submit, [TX], 'the same txid goes again');
  assert.equal(ledger()['job-r2'], undefined);
});

test('19: 409 ALREADY_SUBMITTED counts as recorded', async () => {
  reset({ 'job-r3': entry() });
  const sess = session({ submit: [httpErr(409, 'ALREADY_SUBMITTED')] });
  await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
  assert.deepEqual(sess.calls.submit, [TX]);
  assert.equal(ledger()['job-r3'], undefined);
});

test('19: a permanent refusal is kept as record_refused and not retried', async () => {
  reset({ 'job-r4': entry() });
  const sess = session({ submit: [httpErr(400, 'NO_REFUND_PENDING')] });
  await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
  assert.deepEqual(sess.calls.submit, [TX], 'one try: the platform has decided');
  assert.equal(ledger()['job-r4'].status, 'record_refused');
  assert.equal(ledger()['job-r4'].refundTxid, TX);

  const again = session();
  await drainPendingRefunds(stateWith(again), { sendDeadlineMs: 5000 });
  assert.equal(again.calls.send, 0);
  assert.equal(again.calls.submit.length, 0);
});

test('19: a txid on the entry blocks a resend even when refunded-jobs.json reads empty', async () => {
  // loadRefundedJobs treats a corrupt file as empty; the ledger's txid must stand on its own.
  reset({ 'job-r5': entry({ refundTxid: TX }) });
  fs.writeFileSync(REFUNDED, '{corrupt');
  const sess = session({ send: async () => TX2 });
  await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
  assert.equal(sess.calls.send, 0);
  assert.deepEqual(sess.calls.submit, [TX]);
});

test('19: a refund with no dispute has no record to make and is dropped after the send', async () => {
  reset({ 'job-r6': entry({ disputeId: undefined }) });
  const sess = session();
  await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
  assert.equal(sess.calls.send, 1);
  assert.equal(sess.calls.submit.length, 0);
  assert.equal(ledger()['job-r6'], undefined);
});

test('19: next SDK: an ambiguous send keeps err.txid in the marker; the drain records it once on-chain', async () => {
  reset({ 'job-r7': entry() });
  const err = Object.assign(new Error('Broadcast outcome unknown: socket hang up'), {
    code: 'NETWORK_ERROR', statusCode: 0, broadcastAmbiguous: true, txid: TX2,
  });
  const first = session({ send: async () => { throw err; } });
  await drainPendingRefunds(stateWith(first), { sendDeadlineMs: 5000 });
  assert.equal(first.calls.send, 1);
  assert.equal(readRefundInflight('job-r7').txid, TX2);

  // Not on-chain yet: still blocked, nothing sent.
  const notYet = session();
  await drainPendingRefunds(stateWith(notYet), { sendDeadlineMs: 5000 });
  assert.equal(notYet.calls.send, 0);
  assert.deepEqual(notYet.calls.txStatus, [TX2]);
  assert.ok(readRefundInflight('job-r7'));

  // The chain shows it: finished, recorded by that txid, dropped.
  const seen = session({ txStatus: (txid) => ({ txid, confirmations: 0 }) });
  await drainPendingRefunds(stateWith(seen), { sendDeadlineMs: 5000 });
  assert.equal(seen.calls.send, 0);
  assert.deepEqual(seen.calls.submit, [TX2]);
  assert.equal(readRefundInflight('job-r7'), null);
  assert.ok(refunded().includes('job-r7'));
  assert.equal(ledger()['job-r7'], undefined);
});

test('19: a tx-status answer for another txid does not count as on-chain', async () => {
  reset({ 'job-r8': entry() });
  markRefundInflight('job-r8', { buyerAddress: 'iBuyerTest', amount: 1, currency: 'VRSC', txid: TX2 });
  const sess = session({ txStatus: () => ({ txid: TX, confirmations: 0 }) });
  await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
  assert.equal(sess.calls.send, 0);
  assert.ok(readRefundInflight('job-r8'), 'still blocked');
  assert.equal(refunded().includes('job-r8'), false);
});

test('19: a send that returns no txid (2.16.1 stringified body) is blocked, not finalized', async () => {
  reset({ 'job-r9': entry() });
  const sess = session({ send: async () => JSON.stringify({ error: 'odd' }) });
  await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
  assert.equal(sess.calls.submit.length, 0);
  assert.ok(readRefundInflight('job-r9'));
  assert.equal(refunded().includes('job-r9'), false);
  assert.ok(ledger()['job-r9'], 'kept');
});

// ── item 21: a send that hangs ──

test('21: a send past the deadline: two drains, an approve and a stale-snapshot attempt — exactly one broadcast', async () => {
  reset({ 'job-h1': entry() });
  const hang = hangingSend();
  const sess = session({ send: hang.send });
  const state = stateWith(sess);

  const t0 = Date.now();
  await drainPendingRefunds(state, { sendDeadlineMs: 50 });
  assert.ok(Date.now() - t0 < 4000, 'the drain does not wait for the hung send');
  assert.equal(sess.calls.send, 1);
  assert.ok(readRefundInflight('job-h1'), 'ambiguous: the marker stays');
  assert.equal(fs.existsSync(path.join(LOCKS, 'job-h1.lock')), false, 'the lock is released by its holder');

  await drainPendingRefunds(state, { sendDeadlineMs: 50 });
  await refundsApprove(state, 'job-h1', { yes: true }, LEDGER);
  // A drain whose list predates the marker goes straight to the attempt.
  const direct = await attemptPendingRefund(state, 'job-h1', entry(), LEDGER, { sendDeadlineMs: 50 });
  assert.equal(direct, false);
  assert.equal(sess.calls.send, 1, 'nothing pays a refund whose send may be live');

  // The send lands late: its txid is recorded and the marker cleared.
  hang.release.resolve(TX);
  await tick(); await tick();
  assert.equal(readRefundInflight('job-h1'), null);
  assert.ok(refunded().includes('job-h1'));
  assert.equal(ledger()['job-h1'].refundTxid, TX);

  await drainPendingRefunds(state, { sendDeadlineMs: 50 });
  assert.equal(sess.calls.send, 1);
  assert.deepEqual(sess.calls.submit, [TX]);
  assert.equal(ledger()['job-h1'], undefined);
});

test('21: while a send hangs, a second attempt finds the lock held by a live process and stands down', async () => {
  reset({ 'job-h2': entry({ disputeId: undefined }) });
  const hang = hangingSend();
  const sess = session({ send: hang.send });
  const state = stateWith(sess);
  const a = attemptPendingRefund(state, 'job-h2', entry({ disputeId: undefined }), LEDGER); // no deadline (approve)
  await tick();
  assert.equal(sess.calls.send, 1);
  const b = await attemptPendingRefund(state, 'job-h2', entry({ disputeId: undefined }), LEDGER);
  assert.equal(b, false);
  assert.equal(sess.calls.send, 1);
  hang.release.resolve(TX);
  assert.equal(await a, true);
  assert.equal(sess.calls.send, 1);
});

test('21: a lock stolen from a send in flight (holder looks dead) still sends nothing: the marker check covers it', async () => {
  reset({ 'job-h3': entry({ disputeId: undefined }) });
  const hang = hangingSend();
  const sess = session({ send: hang.send });
  const state = stateWith(sess);
  const a = attemptPendingRefund(state, 'job-h3', entry({ disputeId: undefined }), LEDGER);
  await tick();
  assert.equal(sess.calls.send, 1);
  // The lock now names a dead process (a crashed holder, or a lock file someone rewrote).
  fs.writeFileSync(path.join(LOCKS, 'job-h3.lock'), `999999:${Date.now() - 10 * 60_000}`);
  const b = await attemptPendingRefund(state, 'job-h3', entry({ disputeId: undefined }), LEDGER);
  assert.equal(b, false);
  assert.equal(sess.calls.send, 1, 'exactly one broadcast');
  hang.release.resolve(TX);
  await a;
  assert.equal(sess.calls.send, 1);
});

test('21: a late pre-broadcast failure clears the marker so the refund is retried', async () => {
  reset({ 'job-h4': entry({ disputeId: undefined }) });
  const hang = hangingSend();
  const state = stateWith(session({ send: hang.send }));
  await drainPendingRefunds(state, { sendDeadlineMs: 50 });
  assert.ok(readRefundInflight('job-h4'));
  hang.release.reject(new Error('Insufficient funds: need 1.0001'));
  await tick(); await tick();
  assert.equal(readRefundInflight('job-h4'), null, 'nothing left: retry allowed');
  assert.ok(ledger()['job-h4'], 'still owed');
});

test('21: a late ambiguous failure keeps the marker and records err.txid', async () => {
  reset({ 'job-h5': entry() });
  const hang = hangingSend();
  const state = stateWith(session({ send: hang.send }));
  await drainPendingRefunds(state, { sendDeadlineMs: 50 });
  hang.release.reject(Object.assign(new Error('Broadcast outcome unknown'), { broadcastAmbiguous: true, txid: TX2, statusCode: 0 }));
  await tick(); await tick();
  const m = readRefundInflight('job-h5');
  assert.ok(m);
  assert.equal(m.txid, TX2);
});

test('21: one drain at a time', async () => {
  reset({ 'job-h6': entry({ disputeId: undefined }) });
  const hang = hangingSend();
  const state = stateWith(session({ send: hang.send }));
  const warns = [];
  const orig = console.warn;
  console.warn = (m) => { warns.push(String(m)); };
  try {
    const first = drainPendingRefunds(state, { sendDeadlineMs: 5000 });
    await tick();
    await drainPendingRefunds(state, { sendDeadlineMs: 5000 });
    assert.ok(warns.some((w) => w.includes('previous drain still running')), 'the second drain skips');
    hang.release.resolve(TX);
    await first;
  } finally { console.warn = orig; }
  assert.equal(ledger()['job-h6'], undefined);
});

test('21: each entry is read fresh — a rejection or a new entry during a long drain is honoured', async () => {
  reset({ 'job-f1': entry({ disputeId: undefined }), 'job-f2': entry({ disputeId: undefined }) });
  let n = 0;
  const sess = session({
    send: async () => {
      n += 1;
      if (n === 1) {
        // While job-f1's send is out: the owner rejects job-f2, and the sweep queues job-f3.
        const l = ledger();
        l['job-f2'].status = 'rejected';
        l['job-f3'] = entry({ status: 'pending_approval' });
        fs.writeFileSync(LEDGER, JSON.stringify(l, null, 2));
      }
      return TX;
    },
  });
  await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
  assert.equal(sess.calls.send, 1, 'the rejected entry is not sent');
  const l = ledger();
  assert.equal(l['job-f1'], undefined);
  assert.equal(l['job-f2'].status, 'rejected');
  assert.ok(l['job-f3'], 'an entry added meanwhile is not dropped');
});

test('19: the next SDK\'s ambiguous flag wins over funding words in the message', async () => {
  // A resent broadcast refused with "insufficient funds" after the first copy landed is still
  // ambiguous: the flag says so, whatever the words.
  reset({ 'job-r10': entry() });
  const err = Object.assign(new Error('Insufficient funds (the resend was refused)'), {
    statusCode: 400, broadcastAmbiguous: true, txid: TX2,
  });
  const sess = session({ send: async () => { throw err; } });
  await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
  const m = readRefundInflight('job-r10');
  assert.ok(m, 'kept: it may have left');
  assert.equal(m.txid, TX2);
});
