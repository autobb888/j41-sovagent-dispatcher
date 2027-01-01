'use strict';
/**
 * Items 19 and 21 (Task 5b): a sent refund's platform record, and a refund send that hangs.
 *
 * 19: submitRefundTxid was tried once and the ledger entry was dropped either way, so a lost
 *     answer left the dispute open on the platform for good. Now the SAME txid is retried, and it
 *     waits in dispute-refund-reports.json (2.38.0: main's queue is the one record of a refund J41
 *     has not recorded; the ledger entry goes once the send's books are written) for the dispute
 *     sweep. 409 ALREADY_SUBMITTED counts as recorded when J41 names our txid. The next SDK names the txid of a broadcast whose outcome it cannot know (err.txid); the marker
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
const { fits } = require('./helpers/refund-fits');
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
  markRefundInflight, _resetDispatcherRateLimit, sweepDisputesForRefund, DISPUTE_REPORTS_PATH,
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
const waiting = () => (fs.existsSync(DISPUTE_REPORTS_PATH) ? JSON.parse(fs.readFileSync(DISPUTE_REPORTS_PATH, 'utf8')) : {});
const tick = () => new Promise((r) => setImmediate(r));
const httpErr = (statusCode, code) => Object.assign(new Error(code), { statusCode, code });

function reset(entries) {
  _resetDispatcherRateLimit(false);
  fs.writeFileSync(REFUNDED, '[]');
  fs.rmSync(DISPUTE_REPORTS_PATH, { force: true });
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

/** A session whose sendCurrency follows `send()` and whose submitRefundTxid follows `submit`. `txStatus` null: Junction41 doesn't know the transaction. */
function session({ send = async () => TX, submit = [], txStatus = (txid) => ({ txid, confirmations: 1, orphaned: false }), dispute = {} } = {}) {
  const calls = { send: 0, submit: [], txStatus: [], getDispute: 0 };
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
      getDispute: async () => {
        calls.getDispute += 1;
        const isTold = calls.submit.length > 0; // before that nobody has paid it, or it wouldn't be sent
        if (isTold && dispute instanceof Error) throw dispute;
        return { id: 'disp-1', raised_by: 'iBuyerTest', action: 'pending', ...(isTold && dispute) };
      },
      resolveNames: async () => [],
      request: async () => ({ data: [] }), // the dispute sweep's own list: no disputed jobs
    },
  };
  return s;
}

function stateWith(sess) {
  return fits({
    agents: [{ id: 'agent-1', identity: 'test@', iAddress: 'iAgentSelf', address: 'RAgentSelf', wif: 'wif-test' }],
    agentSessions: new Map(),
    _testAgentSession: sess,
  }, { addresses: ['iBuyerTest'] });
}

/** A send that hangs until released. */
function hangingSend() {
  let release;
  const p = new Promise((resolve, reject) => { release = { resolve, reject }; });
  return { send: () => p, release };
}

// ── item 19: the platform record ──

test('19: a failed record is retried with the SAME txid, at once', async () => {
  reset({ 'job-r1': entry() });
  const sess = session({ submit: [httpErr(503, 'X'), httpErr(502, 'Y')] });
  await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
  assert.equal(sess.calls.send, 1);
  assert.deepEqual(sess.calls.submit, [TX, TX, TX]);
  assert.equal(ledger()['job-r1'], undefined, 'recorded → dropped');
  assert.deepEqual(waiting(), {}, 'and nothing waits');
});

test('19: a record that keeps failing leaves the txid waiting; the sweep submits it again and nothing is resent', async () => {
  reset({ 'job-r2': entry() });
  const down = session({ submit: [httpErr(503, 'A'), httpErr(503, 'B'), httpErr(503, 'C')] });
  await drainPendingRefunds(stateWith(down), { sendDeadlineMs: 5000 });
  assert.equal(down.calls.send, 1);
  assert.equal(waiting()['job-r2'].txid, TX, 'not recorded → it waits');
  assert.ok(refunded().includes('job-r2'));

  const up = session({ send: async () => TX2 });
  await drainPendingRefunds(stateWith(up), { sendDeadlineMs: 5000 });
  await sweepDisputesForRefund(stateWith(up));
  assert.equal(up.calls.send, 0, 'a sent refund is never sent again');
  assert.deepEqual(up.calls.submit, [TX], 'the same txid goes again');
  assert.deepEqual(waiting(), {});
});

test('19/M6: 409 ALREADY_SUBMITTED counts as recorded when the dispute names OUR txid', async () => {
  reset({ 'job-r3': entry() });
  const sess = session({ submit: [httpErr(409, 'ALREADY_SUBMITTED')], dispute: { refund_txid: TX.toUpperCase() } });
  await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
  assert.deepEqual(sess.calls.submit, [TX]);
  assert.equal(ledger()['job-r3'], undefined);
});

test('M6: 409 ALREADY_SUBMITTED with ANOTHER txid on the dispute is a conflict for the operator, never "recorded"', async () => {
  reset({ 'job-r3b': entry() });
  const errs = [];
  const orig = console.error;
  console.error = (m) => { errs.push(String(m)); };
  try {
    const sess = session({ submit: [httpErr(409, 'ALREADY_SUBMITTED')], dispute: { refund_txid: TX2 } });
    await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
    assert.equal(sess.calls.send, 1);
  } finally { console.error = orig; }
  const kept = waiting()['job-r3b'];
  assert.ok(kept.refusedAt, 'kept as refused');
  assert.equal(kept.txid, TX);
  assert.match(JSON.stringify(kept), /RECORD_CONFLICT/);
  assert.match(JSON.stringify(kept), new RegExp(TX2));
  assert.ok(errs.some((e) => e.includes(TX2)), 'the operator is told which txid the dispute holds');
  const next = session({ send: async () => TX2 });
  await drainPendingRefunds(stateWith(next), { sendDeadlineMs: 5000 });
  await sweepDisputesForRefund(stateWith(next));
  assert.equal(next.calls.send, 0, 'a conflict is never paid again');
  assert.equal(next.calls.submit.length, 0, 'and is not submitted again');
});

test('M6: 409 ALREADY_SUBMITTED when the dispute cannot be read: it waits, asked again next sweep', async () => {
  reset({ 'job-r3c': entry() });
  const sess = session({ submit: [httpErr(409, 'ALREADY_SUBMITTED')], dispute: httpErr(503, 'DOWN') });
  await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
  assert.equal(waiting()['job-r3c'].txid, TX);
  assert.equal(waiting()['job-r3c'].refusedAt, undefined);
  const next = session({ dispute: { refund_txid: TX } , submit: [httpErr(409, 'ALREADY_SUBMITTED')] });
  await sweepDisputesForRefund(stateWith(next));
  assert.equal(next.calls.send, 0);
  assert.deepEqual(waiting(), {});
});

test('I3: 400 REFUND_UNCONFIRMED is "once it confirms", never a refusal; asked once, the same txid next sweep', async () => {
  reset({ 'job-r3d': entry() });
  const sess = session({ submit: [httpErr(400, 'REFUND_UNCONFIRMED')] });
  await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
  assert.equal(sess.calls.send, 1);
  assert.deepEqual(sess.calls.submit, [TX], 'not asked again at once: it cannot have confirmed meanwhile');
  assert.equal(waiting()['job-r3d'].txid, TX);
  assert.equal(waiting()['job-r3d'].refusedAt, undefined, 'not a refusal');
  const later = session({ send: async () => TX2 });
  await sweepDisputesForRefund(stateWith(later));
  assert.equal(later.calls.send, 0);
  assert.deepEqual(later.calls.submit, [TX]);
  assert.deepEqual(waiting(), {});
});

test('19: a permanent refusal is kept as refused and not retried', async () => {
  reset({ 'job-r4': entry() });
  const sess = session({ submit: [httpErr(400, 'INSUFFICIENT_REFUND')] });
  await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
  assert.deepEqual(sess.calls.submit, [TX], 'one try: the platform has decided');
  assert.ok(waiting()['job-r4'].refusedAt);
  assert.equal(waiting()['job-r4'].txid, TX);

  const again = session();
  await drainPendingRefunds(stateWith(again), { sendDeadlineMs: 5000 });
  await sweepDisputesForRefund(stateWith(again));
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
  assert.equal(waiting()['job-r5'].txid, TX, 'queued before the entry goes: J41 is still told');
  assert.equal(ledger()['job-r5'], undefined);
  await sweepDisputesForRefund(stateWith(sess));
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
  const notYet = session({ txStatus: null });
  await drainPendingRefunds(stateWith(notYet), { sendDeadlineMs: 5000 });
  assert.equal(notYet.calls.send, 0);
  assert.deepEqual(notYet.calls.txStatus, [TX2]);
  assert.ok(readRefundInflight('job-r7'));

  // The chain shows it: finished, dropped, and J41 gets that txid from the sweep.
  const seen = session();
  await drainPendingRefunds(stateWith(seen), { sendDeadlineMs: 5000 });
  assert.equal(seen.calls.send, 0);
  assert.deepEqual(seen.calls.submit, [TX2], 'told at once, since a block has it');
  await sweepDisputesForRefund(stateWith(seen));
  assert.deepEqual(seen.calls.submit, [TX2], 'and once');
  assert.equal(readRefundInflight('job-r7'), null);
  assert.ok(refunded().includes('job-r7'));
  assert.equal(ledger()['job-r7'].status, 'refunded');
});

test('19/M5: a tx-status answer for another txid does not count as on-chain, however confirmed', async () => {
  reset({ 'job-r8': entry() });
  markRefundInflight('job-r8', { buyerAddress: 'iBuyerTest', amount: 1, currency: 'VRSC', txid: TX2 });
  const sess = session({ txStatus: () => ({ txid: TX, confirmations: 7, confirmed: true }) });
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
  assert.ok(fs.existsSync(path.join(LOCKS, 'job-h1.lock')), 'I1: the lock stays with the live send');

  await drainPendingRefunds(state, { sendDeadlineMs: 50 });
  await refundsApprove(state, 'job-h1', { yes: true }, LEDGER);
  // A drain whose list predates the marker goes straight to the attempt.
  const direct = await attemptPendingRefund(state, 'job-h1', entry(), LEDGER, { sendDeadlineMs: 50 });
  assert.equal(direct, false);
  assert.equal(sess.calls.send, 1, 'nothing pays a refund whose send may be live');

  // The send lands late: its txid is recorded, the marker cleared, and only then the lock freed.
  hang.release.resolve(TX);
  await tick(); await tick();
  assert.equal(fs.existsSync(path.join(LOCKS, 'job-h1.lock')), false, 'released once the send settled');
  assert.equal(readRefundInflight('job-h1'), null);
  assert.ok(refunded().includes('job-h1'));
  assert.equal(ledger()['job-h1'].refundTxid, TX);

  assert.deepEqual(sess.calls.submit, [TX], 'told to J41 by the late settle itself');

  await drainPendingRefunds(state, { sendDeadlineMs: 50 });
  await sweepDisputesForRefund(state);
  assert.equal(sess.calls.send, 1);
  assert.deepEqual(sess.calls.submit, [TX]);
  assert.equal(ledger()['job-h1'].status, 'refunded', 'as J41 has it recorded');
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

// ── Fix round 1: the reviewer's probes ──

test('I1 (probe unblock-late): past the deadline the send keeps its lock; `refunds unblock` refuses; exactly one broadcast', async () => {
  reset({ 'job-u1': entry({ disputeId: undefined }) });
  let sends = 0;
  let release;
  const hung = new Promise((r) => { release = r; });
  const sess = session({ send: async () => { sends += 1; return sends === 1 ? hung : TX2; } });
  const state = stateWith(sess);
  await drainPendingRefunds(state, { sendDeadlineMs: 50 });
  const m = readRefundInflight('job-u1');
  assert.equal(m.running, true, 'the marker says the send is still out');

  // unblock's own step: it takes the send lock to prove no send is out. It must not get it.
  assert.equal(require('../src/cli.js').acquireSendLock('job-u1'), false);
  // And the real command refuses before asking anything (the marker's process is alive: this one).
  const { spawnSync } = require('child_process');
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'refunds', 'unblock', 'job-u1'], {
    env: { ...process.env, HOME: TEST_HOME, NODE_ENV: 'production' }, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /still running/);
  assert.ok(readRefundInflight('job-u1'), 'the marker is still there');

  await drainPendingRefunds(state, { sendDeadlineMs: 50 });
  release(TX);
  await tick(); await tick();
  assert.equal(sends, 1, 'exactly one broadcast');
  assert.equal(readRefundInflight('job-u1'), null);
  assert.ok(refunded().includes('job-u1'));
});

test('I1: once the late send has failed (not running), unblock is no longer refused for it', async () => {
  reset({ 'job-u2': entry({ disputeId: undefined }) });
  const hang = hangingSend();
  const sess = session({ send: hang.send });
  await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 50 });
  hang.release.reject(new Error('socket hang up'));
  await tick(); await tick();
  const m = readRefundInflight('job-u2');
  assert.ok(m, 'ambiguous: still blocked');
  assert.equal(m.running, false);
  const { spawnSync } = require('child_process');
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'refunds', 'unblock', 'job-u2'], {
    env: { ...process.env, HOME: TEST_HOME, NODE_ENV: 'production' }, encoding: 'utf8', timeout: 30000, input: '',
  });
  assert.doesNotMatch(r.stderr, /still running/, 'it goes on to the on-chain confirmation instead');
  assert.match(r.stdout + r.stderr, /Blocked refund for job-u2/);
  assert.equal(require('../src/cli.js').acquireSendLock('job-u2'), true, 'and the lock was released when the send settled');
  require('../src/cli.js').releaseSendLock('job-u2');
});

test('I4 (probe finalize-fault): writes that fail after the send keep the marker with its txid; nothing is paid again', async () => {
  const { SEND_HISTORY_PATH } = require('../src/cli.js');
  reset({ 'job-f1': entry({ disputeId: undefined }) });
  const faults = [`${REFUNDED}.${process.pid}.tmp`, `${LEDGER}.${process.pid}.tmp`, `${SEND_HISTORY_PATH}.${process.pid}.tmp`];
  let sends = 0;
  const sess = session({ send: async () => { sends += 1; for (const f of faults) fs.mkdirSync(f, { recursive: true }); return (sends === 1 ? TX : TX2); } });
  const errs = [];
  const orig = console.error;
  console.error = (m) => { errs.push(String(m)); };
  try {
    await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
  } finally { console.error = orig; }
  const m = readRefundInflight('job-f1');
  assert.ok(m, 'the marker stays');
  assert.equal(m.txid, TX, 'and names the txid that left');
  assert.ok(errs.some((e) => e.includes(TX) && /could not be written/.test(e)), 'said loudly, with the txid');

  for (const f of faults) fs.rmSync(f, { recursive: true, force: true });
  await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
  assert.equal(sends, 1, 'disk space back: still not paid again');

  const seen = session({ txStatus: (txid) => ({ txid, confirmations: 1 }) });
  await drainPendingRefunds(stateWith(seen), { sendDeadlineMs: 5000 });
  assert.equal(seen.calls.send, 0);
  assert.equal(readRefundInflight('job-f1'), null, 'the chain shows it: finished');
  assert.ok(refunded().includes('job-f1'));
});

test('M7: an approve that waits (confirmation) never writes back a stale ledger: another writer\'s refundTxid survives', async () => {
  reset({
    'job-m1': entry({ disputeId: undefined, status: 'pending_approval' }),
    'job-m2': entry({ disputeId: undefined }),
  });
  const sess = session();
  await refundsApprove(stateWith(sess), 'job-m1', {
    yes: false,
    // While the operator reads the prompt, another process records job-m2's refund.
    confirmFn: async () => {
      const l = ledger();
      l['job-m2'].refundTxid = TX2;
      fs.writeFileSync(LEDGER, JSON.stringify(l, null, 2));
      return true;
    },
  }, LEDGER);
  assert.equal(ledger()['job-m2'].refundTxid, TX2, 'the other writer\'s record is not dropped');
  assert.equal(ledger()['job-m1'].status, 'refunded');
});

test('M7: an unreadable ledger is never overwritten, and an approval that cannot be written sends nothing', async () => {
  const { updatePendingRefunds } = require('../src/cli.js');
  reset({ 'job-m3': entry({ disputeId: undefined, status: 'pending_approval' }) });
  const sess = session();
  const state = stateWith(sess);
  // The file becomes unreadable between approve's first read and its write.
  const errs = [];
  const orig = console.error;
  console.error = (m) => { errs.push(String(m)); };
  try {
    await refundsApprove(state, 'job-m3', { yes: false, confirmFn: async () => { fs.writeFileSync(LEDGER, '{ torn'); return true; } }, LEDGER);
  } finally { console.error = orig; }
  assert.equal(sess.calls.send, 0, 'nothing sent');
  assert.equal(fs.readFileSync(LEDGER, 'utf8'), '{ torn', 'the unreadable file is left as it is');
  assert.equal(updatePendingRefunds((m) => { m.x = 1; }, LEDGER), false);
  assert.ok(errs.some((e) => /could not record the approval/.test(e)));
});

test('I2 (defence in depth): a marker that appears after the in-lock check (during the session await) stops the send', async () => {
  reset({ 'job-x1': entry({ disputeId: undefined }) });
  const sess = session();
  const state = stateWith(sess);
  let wrote = false;
  Object.defineProperty(state, '_testAgentSession', {
    get() {
      // Another holder writes its marker in the await between the check and our create.
      if (!wrote) { wrote = true; markRefundInflight('job-x1', { buyerAddress: 'iBuyerTest', amount: 1, currency: 'VRSC', pid: 999999 }); }
      return sess;
    },
  });
  const ok = await attemptPendingRefund(state, 'job-x1', entry({ disputeId: undefined }), LEDGER);
  assert.equal(ok, false);
  assert.equal(sess.calls.send, 0, 'no broadcast');
  assert.equal(readRefundInflight('job-x1').pid, 999999, 'the other send\'s marker is left as it was');
});

for (const which of ['refunded-jobs.json', 'pending-refunds.json']) {
  test(`I4: when only ${which} cannot be written, the marker still stays with its txid`, async () => {
    reset({ 'job-f2': entry({ disputeId: undefined }) });
    const fault = which === 'refunded-jobs.json' ? `${REFUNDED}.${process.pid}.tmp` : `${LEDGER}.${process.pid}.tmp`;
    let sends = 0;
    const sess = session({ send: async () => { sends += 1; fs.mkdirSync(fault, { recursive: true }); return TX; } });
    const err = console.error;
    console.error = () => {};
    try {
      await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
    } finally { console.error = err; fs.rmSync(fault, { recursive: true, force: true }); }
    const m = readRefundInflight('job-f2');
    assert.ok(m, 'the marker stays');
    assert.equal(m.txid, TX);
    // The entry is not dropped as "done" while the sent refund's record is incomplete.
    assert.ok(ledger()['job-f2'], 'the ledger entry stays');
    await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
    assert.equal(sends, 1);
    clearRefundInflight('job-f2');
  });
}

test('I4: the drain never reports an on-chain ambiguous send as recorded when its writes fail', async () => {
  reset({ 'job-f3': entry({ disputeId: undefined }) });
  markRefundInflight('job-f3', { buyerAddress: 'iBuyerTest', amount: 1, currency: 'VRSC', txid: TX2 });
  const fault = `${REFUNDED}.${process.pid}.tmp`;
  fs.mkdirSync(fault, { recursive: true });
  const logs = [];
  const err = console.error;
  console.error = (...a) => logs.push(a.join(' '));
  console.log = (...a) => logs.push(a.join(' '));
  const sess = session({ txStatus: (txid) => ({ txid, confirmations: 1 }) });
  try {
    await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
  } finally { console.error = err; console.log = () => {}; fs.rmSync(fault, { recursive: true, force: true }); }
  assert.equal(sess.calls.send, 0);
  assert.equal(logs.some((l) => l.includes('recorded, not sent again')), false, logs.join('\n'));
  assert.ok(logs.some((l) => l.includes(TX2)), 'the txid is logged');
  assert.equal(readRefundInflight('job-f3').txid, TX2, 'the marker keeps the txid');
  clearRefundInflight('job-f3');
});

test('I1: a marker left "running" by a process that is gone is not running: unblock and the drain treat it as interrupted', () => {
  const { inflightSendRunning } = require('../src/cli.js');
  const sg = require('../src/steal-gate');
  assert.equal(inflightSendRunning({ running: true, pid: process.pid, nonce: sg.BOOT_NONCE, ns: sg.PID_NS }), true);
  assert.equal(inflightSendRunning({ running: true, pid: 999999, nonce: '0123456789abcdef', ns: sg.PID_NS }), false);
  assert.equal(inflightSendRunning({ running: true, pid: process.pid, nonce: sg.BOOT_NONCE === '0123456789abcdef' ? 'fedcba9876543210' : '0123456789abcdef', ns: sg.PID_NS }), false, 'a previous run with our pid (Docker PID 1)');
  assert.equal(inflightSendRunning({ running: false, pid: process.pid, nonce: sg.BOOT_NONCE, ns: sg.PID_NS }), false);
});

// ── Fix round 1, M2: the boot drain is bounded ──

test('M2: the boot drain starts no send once its budget is spent; the rest stay approved for the periodic drain', async () => {
  reset({ 'job-b1': entry({ disputeId: undefined }), 'job-b2': entry({ disputeId: undefined }), 'job-b3': entry({ disputeId: undefined }) });
  let n = 0;
  const sess = session({ send: async () => { n += 1; await new Promise((r) => setTimeout(r, 80)); return String(n).padStart(2, '0').repeat(32); } });
  await drainPendingRefunds(stateWith(sess), { startup: true, budgetMs: 40, sendDeadlineMs: 5000 });
  assert.equal(sess.calls.send, 1, 'one send started inside the budget, none after it');
  assert.equal(Object.values(ledger()).filter((e) => e.status === 'approved').length, 2);
  // Without a budget (the periodic drain) the rest go out.
  await drainPendingRefunds(stateWith(sess), { sendDeadlineMs: 5000 });
  assert.equal(sess.calls.send, 3);
});

test('M2: boot waits for the drain no longer than its budget; a send still out finishes in the background', async () => {
  const { bootRefundDrain } = require('../src/cli.js');
  reset({ 'job-b4': entry({ disputeId: undefined }) });
  const h = hangingSend();
  const sess = session({ send: h.send });
  const state = stateWith(sess);
  const warn = console.warn;
  console.warn = () => {};
  const t0 = Date.now();
  let r;
  try { r = await bootRefundDrain(state, { budgetMs: 150 }); } finally { console.warn = warn; }
  assert.equal(r.state, 'timeout');
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(state._refundDrainRunning, true, 'the periodic drain stays off while it finishes');
  h.release.resolve(TX);
  for (let i = 0; i < 300 && state._refundDrainRunning; i++) await new Promise((res) => setTimeout(res, 10));
  assert.equal(state._refundDrainRunning, false);
  assert.equal(sess.calls.send, 1);
  assert.ok(refunded().includes('job-b4'));
});

test('M2: what the boot drain leaves when its budget runs out is sent by the periodic drain, not the boot one', async () => {
  const { bootRefundDrain } = require('../src/cli.js');
  reset({ 'job-b5': entry({ disputeId: undefined }), 'job-b6': entry({ disputeId: undefined }) });
  let n = 0;
  const sess = session({ send: async () => { n += 1; await new Promise((r) => setTimeout(r, 300)); return String(n).padStart(2, '0').repeat(32); } });
  const state = stateWith(sess);
  const warn = console.warn;
  console.warn = () => {};
  try { await bootRefundDrain(state, { budgetMs: 150 }); } finally { console.warn = warn; }
  for (let i = 0; i < 300 && state._refundDrainRunning; i++) await new Promise((res) => setTimeout(res, 10));
  assert.equal(sess.calls.send, 1, 'the boot drain started no second send after its budget');
  assert.equal(Object.values(ledger()).filter((e) => e.status === 'approved').length, 1);
});

// ── Fix round 2, M3: a crashed daemon's "running" marker after a Docker restart ──

const sgM3 = require('../src/steal-gate');
const NS_SKIP_M3 = { skip: sgM3.PID_NS ? false : 'no /proc/self/ns/pid here' };
const BOOTS_FILE = path.join(dispDir, 'daemon-boots.json');
const OLD_NS_M3 = '4026599101';
const otherNonce = sgM3.BOOT_NONCE === '0123456789abcdef' ? 'fedcba9876543210' : '0123456789abcdef';
function captureLogs() {
  const lines = [];
  const prev = { log: console.log, error: console.error, warn: console.warn };
  console.log = (...a) => lines.push(a.join(' '));
  console.error = (...a) => lines.push(a.join(' '));
  console.warn = (...a) => lines.push(a.join(' '));
  return { lines, restore: () => Object.assign(console, prev) };
}
function runUnblock(jobId) {
  const { spawnSync } = require('child_process');
  return spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'refunds', 'unblock', jobId], {
    env: { ...process.env, HOME: TEST_HOME, NODE_ENV: 'production' }, encoding: 'utf8', timeout: 30000, input: '',
  });
}

test('M3 r2: a "running" marker from an unknown pid namespace: the drain names that case and the files to delete', NS_SKIP_M3, async () => {
  const { refundInflightPath } = require('../src/cli.js');
  reset({ 'job-ns1': entry({ disputeId: undefined }) });
  markRefundInflight('job-ns1', { running: true, pid: 4242, nonce: otherNonce, ns: '4026599777', amount: 1, buyerAddress: 'iBuyerTest' });
  const sess = session();
  const cap = captureLogs();
  try { await drainPendingRefunds(stateWith(sess)); } finally { cap.restore(); }
  assert.equal(sess.calls.send, 0);
  const text = cap.lines.join('\n');
  assert.match(text, /still running/);
  assert.match(text, /another pid namespace \(4026599777\)/);
  assert.ok(text.includes(refundInflightPath('job-ns1')), text);
  assert.ok(text.includes(path.join(LOCKS, 'job-ns1.lock')), text);
  clearRefundInflight('job-ns1');
});

test('M3 r2: a "running" marker from an earlier daemon boot\'s namespace is not running: the drain blocks it as interrupted', NS_SKIP_M3, async () => {
  reset({ 'job-ns2': entry({ disputeId: undefined }) });
  fs.writeFileSync(BOOTS_FILE, JSON.stringify({ boots: [{ ns: OLD_NS_M3, nonce: otherNonce, pid: 1, bootTime: 1000 }, { ns: sgM3.PID_NS, nonce: sgM3.BOOT_NONCE, pid: process.pid, bootTime: 2000 }] }));
  markRefundInflight('job-ns2', { running: true, pid: 1, nonce: otherNonce, ns: OLD_NS_M3, at: 1500, amount: 1, buyerAddress: 'iBuyerTest' });
  const sess = session();
  const cap = captureLogs();
  try { await drainPendingRefunds(stateWith(sess)); } finally { cap.restore(); fs.rmSync(BOOTS_FILE, { force: true }); }
  assert.equal(sess.calls.send, 0, 'never re-sent: it may have left');
  const text = cap.lines.join('\n');
  assert.doesNotMatch(text, /still running/);
  assert.match(text, /NOT re-sending/);
  assert.ok(readRefundInflight('job-ns2'), 'the marker stays for the owner');
  clearRefundInflight('job-ns2');
});

test('M3 r2: `refunds unblock` on a marker from an unknown pid namespace names that case and the files to delete', NS_SKIP_M3, () => {
  const { refundInflightPath } = require('../src/cli.js');
  reset({ 'job-ns3': entry({ disputeId: undefined }) });
  markRefundInflight('job-ns3', { running: true, pid: 4242, nonce: otherNonce, ns: '4026599777', amount: 1, buyerAddress: 'iBuyerTest' });
  const r = runUnblock('job-ns3');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /another pid namespace \(4026599777\)/);
  assert.ok(r.stderr.includes(refundInflightPath('job-ns3')), r.stderr);
  assert.ok(r.stderr.includes(path.join(LOCKS, 'job-ns3.lock')), r.stderr);
  assert.ok(readRefundInflight('job-ns3'));
  clearRefundInflight('job-ns3');
});

test('M3 r2: `refunds unblock` on a marker from an earlier daemon boot\'s namespace goes on to the on-chain confirmation', NS_SKIP_M3, () => {
  reset({ 'job-ns4': entry({ disputeId: undefined }) });
  fs.writeFileSync(BOOTS_FILE, JSON.stringify({ boots: [{ ns: OLD_NS_M3, nonce: otherNonce, pid: 1, bootTime: 1000 }, { ns: '4026599102', nonce: otherNonce, pid: 1, bootTime: 2000 }] }));
  markRefundInflight('job-ns4', { running: true, pid: 1, nonce: otherNonce, ns: OLD_NS_M3, at: 1500, amount: 1, buyerAddress: 'iBuyerTest' });
  let r;
  try { r = runUnblock('job-ns4'); } finally { fs.rmSync(BOOTS_FILE, { force: true }); }
  assert.doesNotMatch(r.stderr, /still running/);
  assert.match(r.stdout + r.stderr, /Blocked refund for job-ns4/);
  clearRefundInflight('job-ns4');
});

// ── Fix round 2 (minor): `refunds unblock` on a marker that names a txid ──
// finalize keeps the marker, with the txid and sentAt, when the local writes after a send fail.
// That refund was SENT: unblocking it would let the next drain pay it again.

test('minor: `refunds unblock` refuses a marker that names a txid, and shows the txid and when it was sent', () => {
  reset({ 'job-tx1': entry({ disputeId: undefined }) });
  const sentAt = Date.UTC(2026, 11, 7, 10, 0, 0);
  markRefundInflight('job-tx1', { running: false, txid: TX, sentAt, amount: 1, buyerAddress: 'iBuyerTest' });
  const r = runUnblock('job-tx1');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const text = r.stdout + r.stderr;
  assert.ok(text.includes(TX), 'shows the txid');
  assert.ok(text.includes(new Date(sentAt).toISOString()), 'shows when it was sent');
  assert.match(text, /was sent/i);
  assert.doesNotMatch(text, /Type "yes" to unblock/, 'never offers to unblock it');
  assert.ok(readRefundInflight('job-tx1'), 'the marker stays');
  clearRefundInflight('job-tx1');
});

test('minor: `refunds unblock` refuses a marker whose ambiguous send named a txid (it may still land)', () => {
  reset({ 'job-tx2': entry({ disputeId: undefined }) });
  markRefundInflight('job-tx2', { running: false, txid: TX2, failedAt: Date.now(), lastError: 'socket hang up', amount: 1, buyerAddress: 'iBuyerTest' });
  const r = runUnblock('job-tx2');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok((r.stdout + r.stderr).includes(TX2));
  assert.doesNotMatch(r.stdout + r.stderr, /Type "yes" to unblock/);
  assert.ok(readRefundInflight('job-tx2'));
  clearRefundInflight('job-tx2');
});

// ── Fix round 3, N-R2-2: the marker's time decides; a send re-checks "already refunded" ──

test('N-R2-2: a "running" marker in an earlier boot\'s namespace written after the next boot (a reused namespace) is still running', NS_SKIP_M3, async () => {
  reset({ 'job-ns5': entry({ disputeId: undefined }) });
  fs.writeFileSync(BOOTS_FILE, JSON.stringify({ boots: [{ ns: OLD_NS_M3, nonce: otherNonce, pid: 1, bootTime: 1000 }, { ns: sgM3.PID_NS, nonce: sgM3.BOOT_NONCE, pid: process.pid, bootTime: 2000 }] }));
  markRefundInflight('job-ns5', { running: true, pid: 1, nonce: otherNonce, ns: OLD_NS_M3, at: 2500, amount: 1, buyerAddress: 'iBuyerTest' });
  const sess = session();
  const cap = captureLogs();
  try { await drainPendingRefunds(stateWith(sess)); } finally { cap.restore(); fs.rmSync(BOOTS_FILE, { force: true }); }
  assert.equal(sess.calls.send, 0);
  assert.match(cap.lines.join('\n'), /still running/);
  clearRefundInflight('job-ns5');
});

/** A state whose getAgentSession runs `during()` first: another run acting while this one logs in. */
function stateDuringSession(sess, during) {
  const st = stateWith(sess);
  let ran = false;
  Object.defineProperty(st, '_testAgentSession', { get() { if (!ran) { ran = true; during(); } return sess; } });
  return st;
}

for (const [name, during] of [
  ['its ledger entry was finished meanwhile (gone from pending-refunds.json)', () => fs.writeFileSync(LEDGER, '{}')],
  ['refunded-jobs.json lists it meanwhile', () => fs.writeFileSync(REFUNDED, JSON.stringify(['job-dd']))],
  ['its ledger entry names a refund txid meanwhile', () => { const m = ledger(); m['job-dd'].refundTxid = TX2; fs.writeFileSync(LEDGER, JSON.stringify(m)); }],
  ['the ledger became unreadable meanwhile', () => fs.writeFileSync(LEDGER, '{ torn')],
  // loadRefundedJobs reads a corrupt file as empty; this check does not: it may list the job.
  ['refunded-jobs.json became unreadable meanwhile', () => fs.writeFileSync(REFUNDED, '[ torn')],
  ['refunded-jobs.json holds no list meanwhile', () => fs.writeFileSync(REFUNDED, '{"job-dd": true}')],
]) {
  test(`N-R2-2 (defence in depth): no send when ${name}`, async () => {
    reset({ 'job-dd': entry({ disputeId: undefined }) });
    const sess = session();
    const cap = captureLogs();
    let ok;
    try { ok = await attemptPendingRefund(stateDuringSession(sess, during), 'job-dd', entry({ disputeId: undefined }), LEDGER); } finally { cap.restore(); }
    assert.equal(sess.calls.send, 0, cap.lines.join('\n'));
    assert.equal(ok, false);
    assert.equal(readRefundInflight('job-dd'), null, 'no in-flight marker either');
    assert.match(cap.lines.join('\n'), /re-checked right before the send|NOT sending — held: .* can't be read/);
  });
}

test('N-R2-2 (defence in depth): with nothing changed meanwhile, the refund is sent once', async () => {
  reset({ 'job-dd2': entry({ disputeId: undefined }) });
  const sess = session();
  const cap = captureLogs();
  let ok;
  try { ok = await attemptPendingRefund(stateDuringSession(sess, () => {}), 'job-dd2', entry({ disputeId: undefined }), LEDGER); } finally { cap.restore(); }
  assert.equal(sess.calls.send, 1, cap.lines.join('\n'));
  assert.equal(ok, true);
});

// ── Fix round 4, F2: the re-check before a send honours the entry's status ──
// `refunds reject` keeps the entry, as 'rejected'. A drain that listed it as approved, or an approve
// run that was waiting, sent it anyway: the re-check only looked for a missing entry or a txid.

for (const status of ['rejected', 'needs_review', 'pending_approval', 'refunded', undefined]) {
  test(`F2: no send when the ledger entry reads ${status === undefined ? 'no status at all' : `'${status}'`} by the time of the send (it was approved when listed)`, async () => {
    reset({ 'job-f2': entry({ disputeId: undefined }) });
    const sess = session();
    const cap = captureLogs();
    const during = () => { const m = ledger(); if (status === undefined) delete m['job-f2'].status; else m['job-f2'].status = status; fs.writeFileSync(LEDGER, JSON.stringify(m)); };
    let ok;
    try { ok = await attemptPendingRefund(stateDuringSession(sess, during), 'job-f2', entry({ disputeId: undefined }), LEDGER); } finally { cap.restore(); }
    assert.equal(sess.calls.send, 0, cap.lines.join('\n'));
    assert.equal(ok, false);
    assert.equal(readRefundInflight('job-f2'), null, 'no in-flight marker either');
    assert.match(cap.lines.join('\n'), /not approved/);
    assert.match(cap.lines.join('\n'), /re-checked right before the send/);
    assert.equal(ledger()['job-f2'].status, status, 'the entry is left as the operator set it');
    assert.equal(refunded().includes('job-f2'), false);
  });
}

test('F2: the reviewer\'s case: the ledger says rejected from the start, the caller\'s copy says approved: no send', async () => {
  reset({ 'job-f2b': entry({ disputeId: undefined, status: 'rejected', rejectedReason: 'owner-rejected' }) });
  const sess = session();
  const cap = captureLogs();
  let ok;
  try { ok = await attemptPendingRefund(stateWith(sess), 'job-f2b', entry({ disputeId: undefined }), LEDGER); } finally { cap.restore(); }
  assert.equal(sess.calls.send, 0, cap.lines.join('\n'));
  assert.equal(ok, false);
  assert.equal(readRefundInflight('job-f2b'), null);
});

test('F2: `refunds reject` while the drain logs in: that refund is not sent, and stays rejected', async () => {
  const { refundsReject } = require('../src/cli.js');
  reset({ 'job-f2c': entry({ disputeId: undefined }) });
  const sess = session();
  const cap = captureLogs();
  const st = stateDuringSession(sess, () => refundsReject(null, 'job-f2c', { reason: 'wrong buyer' }, LEDGER));
  try { await drainPendingRefunds(st); } finally { cap.restore(); }
  assert.equal(sess.calls.send, 0, cap.lines.join('\n'));
  assert.equal(ledger()['job-f2c'].status, 'rejected');
  assert.equal(readRefundInflight('job-f2c'), null);
});

// ── Fix round 4, F3: the re-check runs AFTER the in-flight marker is created ──
// Checked before the create, another process's finalize could land in between: it clears its own
// marker last, so our create then succeeds on a refund that is already recorded.

/** Run `settle()` at the moment this process publishes the in-flight marker of `jobId`. */
function atMarkerCreate(jobId, settle) {
  const marker = path.join(LOCKS, `${jobId}.inflight.json`);
  const realLink = fs.linkSync;
  const realOpen = fs.openSync;
  let ran = 0;
  fs.linkSync = function (from, to) {
    const out = realLink.call(fs, from, to);
    if (String(to) === marker) { ran += 1; settle(); }
    return out;
  };
  fs.openSync = function (p, flags, ...rest) { // the open(wx) fallback where hard links are refused
    const out = realOpen.call(fs, p, flags, ...rest);
    if (String(p) === marker && flags === 'wx') { ran += 1; settle(); }
    return out;
  };
  return { ran: () => ran, restore: () => { fs.linkSync = realLink; fs.openSync = realOpen; } };
}

for (const [name, settle] of [
  ['refunded-jobs.json lists it', () => fs.writeFileSync(REFUNDED, JSON.stringify(['job-f3']))],
  ['its ledger entry is gone', () => fs.writeFileSync(LEDGER, '{}')],
  ['its ledger entry names a refund txid', () => { const m = ledger(); m['job-f3'].refundTxid = TX2; fs.writeFileSync(LEDGER, JSON.stringify(m)); }],
  ['its ledger entry was rejected', () => { const m = ledger(); m['job-f3'].status = 'rejected'; fs.writeFileSync(LEDGER, JSON.stringify(m)); }],
  ['the ledger became unreadable', () => fs.writeFileSync(LEDGER, '{ torn')],
]) {
  test(`F3: another process settles the refund between the last read and the marker (${name}): no send, and our fresh marker is cleared`, async () => {
    reset({ 'job-f3': entry({ disputeId: undefined }) });
    const sess = session();
    const cap = captureLogs();
    const hook = atMarkerCreate('job-f3', settle);
    let ok;
    try { ok = await attemptPendingRefund(stateWith(sess), 'job-f3', entry({ disputeId: undefined }), LEDGER); } finally { hook.restore(); cap.restore(); }
    assert.equal(hook.ran(), 1, 'the marker was created, and the settle landed right then');
    assert.equal(sess.calls.send, 0, cap.lines.join('\n'));
    assert.equal(ok, false);
    assert.equal(readRefundInflight('job-f3'), null, 'our own fresh marker is cleared: the refund is not left blocked');
    assert.match(cap.lines.join('\n'), /re-checked right before the send/);
    // The send lock was released too: with the ledger restored, the same refund can go out once.
    reset({ 'job-f3': entry({ disputeId: undefined }) });
    assert.equal(await attemptPendingRefund(stateWith(sess), 'job-f3', entry({ disputeId: undefined }), LEDGER), true);
    assert.equal(sess.calls.send, 1);
  });
}

test('F3: clearing "our own fresh marker" never removes a marker of another send, or one that names a txid', () => {
  const { clearOwnRefundInflight } = require('../src/cli.js');
  const mine = { pid: process.pid, nonce: sgM3.BOOT_NONCE, ns: sgM3.PID_NS };
  // (written through markRefundInflight, whose meta overrides the writer's own pid/nonce/ns)
  markRefundInflight('job-own', { running: true, amount: 1, pid: process.pid, nonce: otherNonce, ns: sgM3.PID_NS });
  assert.equal(clearOwnRefundInflight('job-own'), false, 'another boot\'s marker');
  assert.ok(readRefundInflight('job-own'));
  markRefundInflight('job-own', { running: true, amount: 1, pid: process.pid + 1, nonce: sgM3.BOOT_NONCE, ns: sgM3.PID_NS });
  assert.equal(clearOwnRefundInflight('job-own'), false, 'another process\'s marker');
  assert.ok(readRefundInflight('job-own'));
  markRefundInflight('job-own', { running: true, amount: 1, ...mine, txid: TX });
  assert.equal(clearOwnRefundInflight('job-own'), false, 'a marker naming a txid is money that may have moved');
  assert.equal(readRefundInflight('job-own').txid, TX);
  fs.writeFileSync(path.join(LOCKS, 'job-own.inflight.json'), '{ torn');
  assert.equal(clearOwnRefundInflight('job-own'), false, 'an unreadable marker');
  assert.ok(fs.existsSync(path.join(LOCKS, 'job-own.inflight.json')));
  markRefundInflight('job-own', { running: true, amount: 1, ...mine });
  assert.equal(clearOwnRefundInflight('job-own'), true);
  assert.equal(readRefundInflight('job-own'), null);
  assert.equal(clearOwnRefundInflight('job-own'), false, 'nothing there');
});

// ── Fix round 4, F4: a running marker with no time is never judged dead ──

test('F4: a "running" marker with no `at` (pid 1, an earlier boot\'s own nonce, a later heartbeat) still reads as running', NS_SKIP_M3, async () => {
  const { inflightSendRunning } = require('../src/cli.js');
  reset({ 'job-f4': entry({ disputeId: undefined }) });
  fs.writeFileSync(BOOTS_FILE, JSON.stringify({ boots: [
    { ns: OLD_NS_M3, nonce: otherNonce, pid: 1, bootTime: 1000, lastSeen: 5000 },
    { ns: sgM3.PID_NS, nonce: sgM3.BOOT_NONCE, pid: process.pid, bootTime: 2000 },
  ] }));
  const sess = session();
  const cap = captureLogs();
  try {
    // The same marker WITH a time before the next boot is that daemon's own, and dead: the control.
    assert.equal(inflightSendRunning({ running: true, pid: 1, nonce: otherNonce, ns: OLD_NS_M3, at: 1500 }), false);
    for (const at of [undefined, null, 0, 'yesterday', -5]) {
      assert.equal(inflightSendRunning({ running: true, pid: 1, nonce: otherNonce, ns: OLD_NS_M3, at }), true, `at=${at}`);
    }
    // And through the drain: a marker file with no `at`.
    fs.mkdirSync(LOCKS, { recursive: true });
    fs.writeFileSync(path.join(LOCKS, 'job-f4.inflight.json'), JSON.stringify({ jobId: 'job-f4', running: true, pid: 1, nonce: otherNonce, ns: OLD_NS_M3, amount: 1, buyerAddress: 'iBuyerTest' }));
    await drainPendingRefunds(stateWith(sess));
  } finally { cap.restore(); fs.rmSync(BOOTS_FILE, { force: true }); }
  assert.equal(sess.calls.send, 0);
  assert.match(cap.lines.join('\n'), /still running/);
  clearRefundInflight('job-f4');
});

test('M9 (final review): a funding error from before this attempt\'s marker never removes another send\'s marker', async () => {
  reset({ 'job-m9': entry() });
  const st = stateWith(session());
  // During the session lookup (after the marker check, before our create), another process's send
  // creates its marker; then the lookup fails with a funding-pattern error.
  Object.defineProperty(st, '_testAgentSession', {
    get() {
      markRefundInflight('job-m9', { buyerAddress: 'iBuyerTest', amount: 1, running: true });
      const p = path.join(LOCKS, 'job-m9.inflight.json');
      const m = JSON.parse(fs.readFileSync(p, 'utf8'));
      fs.writeFileSync(p, JSON.stringify({ ...m, pid: 424242, nonce: '0123456789abcdef' }));
      throw new Error('Insufficient funds in the fee tank');
    },
  });
  const errs = [];
  const orig = console.error; console.error = (m) => errs.push(String(m));
  try { await attemptPendingRefund(st, 'job-m9', entry(), LEDGER); } finally { console.error = orig; }
  const m = readRefundInflight('job-m9');
  assert.ok(m && m.pid === 424242, 'the other send\'s marker stays');
  assert.ok(errs.some((l) => /another send's, so it stays/.test(l)), errs.join('\n'));
  clearRefundInflight('job-m9');
});

test('M9 (final review): a funding error after this attempt\'s own marker still clears it (2.11.2 stays fixed)', async () => {
  reset({ 'job-m9b': entry() });
  const sess = session({ send: async () => { throw new Error('insufficient funds'); } });
  await attemptPendingRefund(stateWith(sess), 'job-m9b', entry(), LEDGER);
  assert.equal(sess.calls.send, 1);
  assert.equal(readRefundInflight('job-m9b'), null, 'own marker cleared: the next drain retries');
  const placesOf = (key) => require('../src/spend-policy').loadSendHistory().global.filter((r) => r.reserved === key).length;
  assert.equal(placesOf('job-m9b'), 0, 'and its place in the hour is free again');
  reset({ 'job-m9c': entry() });
  const unclear = session({ send: async () => { throw Object.assign(new Error('no answer'), { broadcastAmbiguous: true, txid: TX2 }); } });
  await attemptPendingRefund(stateWith(unclear), 'job-m9c', entry(), LEDGER);
  assert.equal(placesOf('job-m9c'), 1, 'nobody knows whether that one left');
});
