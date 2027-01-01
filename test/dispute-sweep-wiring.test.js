'use strict';
// Task 7 wiring tests: sweepDisputesForRefund orchestration.
// Verifies:
//   (1) Refundable dispute (confident target) → respondToDispute called, ledger gains
//       pending_approval entry with correct buyerAddress, refund.pending_approval emitted.
//   (2) Unverified target (raised_by ≠ buyerVerusId → disputeSigner:false) → respondToDispute
//       STILL called, entry status is needs_review, refund.needs_review emitted, no send.
//   (3) Idempotency: second sweep run does NOT re-call respondToDispute or duplicate ledger entry.
//
// Uses sandbox HOME so PENDING_REFUNDS_PATH resolves inside the temp dir.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-dispute-sweep-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';

const j41Dir = path.join(TEST_HOME, '.j41');
const dispDir = path.join(j41Dir, 'dispatcher');
fs.mkdirSync(dispDir, { recursive: true });

const { sweepDisputesForRefund, OUTAGE_APOLOGY } = require('../src/cli.js');

// Valid Verus i-addresses (same as refund-target.test.js and refund-cli.test.js)
const BUYER_I = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const SELF_I  = 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D';

const LEDGER_PATH = path.join(dispDir, 'pending-refunds.json');

function clearLedger() {
  if (fs.existsSync(LEDGER_PATH)) fs.unlinkSync(LEDGER_PATH);
}

function readLedger() {
  if (!fs.existsSync(LEDGER_PATH)) return {};
  return JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
}

function makeUndeliveredJob(overrides = {}) {
  return {
    id: 'job-dispute-1',
    status: 'disputed',
    buyerVerusId: BUYER_I,
    amount: 2.5,
    currency: 'VRSCTEST',
    delivery: null,
    tokenUsage: null,
    ...overrides,
  };
}

// Opened by the platform, in the buyer's name: the only kind the sweep answers by itself.
function makeConfidentDispute() {
  return { id: 'dispute-d1', raised_by: BUYER_I, reason_signature: 'platform-auto', action: 'pending' };
}

function makeUnverifiedDispute() {
  // raised_by = SELF_I but job.buyerVerusId = BUYER_I → disputeSigner check fails → not confident
  return { id: 'dispute-d2', raised_by: SELF_I, reason_signature: 'platform-auto', action: 'pending' };
}

function makeState({ job, dispute, respondCalls, events, resolveNames }) {
  return {
    agents: [{
      id: 'agent-5',
      identity: 'testagent@',
      iAddress: SELF_I,
      address: 'RSELFADDRXXXXXXXXXXXXXXXXXXXXXX',
      wif: 'wif-test',
    }],
    agentSessions: new Map(),
    emitEvent: (t, d) => events.push({ t, d }),
    _testAgentSession: {
      respondToDispute: async (jobId, opts) => {
        respondCalls.push({ jobId, opts });
      },
      client: {
        getMyJobs: async () => ({ data: [job] }),
        getDispute: async () => dispute,
        getJob: async () => job,
        // Live resolveNames returns a MAP { iaddress: name }, not an array.
        resolveNames: resolveNames || (async () => ({})),
      },
    },
  };
}

// ── Test 1: Confident target → pending_approval entry, event emitted ──────────

test('sweepDisputesForRefund: confident target → respondToDispute called, pending_approval entry, event emitted', async () => {
  clearLedger();
  const respondCalls = [];
  const events = [];
  const job = makeUndeliveredJob();
  const dispute = makeConfidentDispute();
  const state = makeState({ job, dispute, respondCalls, events });

  await sweepDisputesForRefund(state);

  // respondToDispute called with correct args
  assert.equal(respondCalls.length, 1, 'respondToDispute must be called once');
  assert.equal(respondCalls[0].jobId, 'job-dispute-1');
  assert.deepEqual(respondCalls[0].opts, {
    action: 'refund',
    refundPercent: 100,
    message: OUTAGE_APOLOGY,
  });

  // Ledger entry exists with correct shape
  const ledger = readLedger();
  assert.ok(ledger['job-dispute-1'], 'ledger must have an entry for job-dispute-1');
  const entry = ledger['job-dispute-1'];
  assert.equal(entry.status, 'pending_approval', 'entry status must be pending_approval');
  assert.equal(entry.buyerAddress, BUYER_I, 'buyerAddress must be BUYER_I');
  assert.equal(entry.refundPercent, 100);
  assert.equal(entry.agentInfoId, 'agent-5');
  assert.ok(entry.disputeId, 'entry must have a disputeId');

  // Event emitted
  assert.equal(events.length, 1, 'exactly one event emitted');
  assert.equal(events[0].t, 'refund.pending_approval');
  assert.equal(events[0].d.jobId, 'job-dispute-1');
  assert.equal(events[0].d.buyerAddress, BUYER_I);
});

// ── A dispute the buyer filed is the seller's to answer ──

test('sweepDisputesForRefund: a dispute signed by the buyer is left pending: no answer, no refund, no event', async () => {
  clearLedger();
  const respondCalls = [];
  const events = [];
  const dispute = { ...makeConfidentDispute(), reason_signature: 'AgXoJAEB-a-real-signature' };
  await sweepDisputesForRefund(makeState({ job: makeUndeliveredJob({ id: 'job-buyer-filed' }), dispute, respondCalls, events }));
  assert.deepEqual([respondCalls, events, readLedger()], [[], [], {}]);
});

test('sweepDisputesForRefund: in a hire of an offer the buyer gets the share that it promises, and nobody promises one in the seller\'s name', async () => {
  const { newBuyer, newJob, offerFacts } = require('./helpers/signed-hire');
  const { REVIEW } = require('./helpers/offers');
  const buyer = { ...newBuyer(), iAddress: BUYER_I };
  const done = {};
  for (const [id, terms] of [['half', { refundPercent: 50 }], ['silent', undefined], ['nothing', { refundPercent: 0 }]]) {
    clearLedger();
    const { value, ...order } = offerFacts({ ...REVIEW, ...(terms && { terms }) });
    const { hire } = newJob({ buyer, order });
    const [respondCalls, events] = [[], []];
    const job = makeUndeliveredJob({ id, hire, terms: { form: 'offer', ruleVersion: '0', text: value } });
    const state = makeState({ job, dispute: makeConfidentDispute(), respondCalls, events });
    await sweepDisputesForRefund(state);
    await sweepDisputesForRefund(state);
    done[id] = [respondCalls.map((c) => [c.opts.refundPercent, /in full/.test(c.opts.message)]), readLedger()[id]?.refundPercent, readLedger()[id]?.refundAmount];
  }
  assert.deepEqual(done, { half: [[[50, false]], 50, 1.25], silent: [[], undefined, undefined], nothing: [[], undefined, undefined] });
});

/** A hire of an offer that says nothing of money back, or that nothing comes back, where nothing was delivered. */
function silentHire(events, { id = 'job-silent', dispute = {}, terms, ...job } = {}) {
  const { newBuyer, newJob, offerFacts } = require('./helpers/signed-hire');
  const { REVIEW } = require('./helpers/offers');
  const { value, ...order } = offerFacts({ ...REVIEW, ...(terms && { terms }) });
  const { hire } = newJob({ buyer: { ...newBuyer(), iAddress: BUYER_I }, order });
  const state = makeState({ job: makeUndeliveredJob({ id, hire, terms: { form: 'offer', ruleVersion: '0', text: value }, ...job }), dispute: { ...makeConfidentDispute(), ...dispute }, respondCalls: [], events });
  const said = [];
  state._testAgentSession.client.sendChatMessage = async (jobId, text) => { if (state.isChatDown) throw new Error('503'); said.push([jobId, text]); };
  return { state, said };
}
async function heard(work) {
  const lines = [];
  const { log } = console;
  console.log = (line) => lines.push(line);
  try { await work(); } finally { console.log = log; }
  return lines.join('\n');
}

test('a dispute that only the seller can answer is said at each start and once a day, with the time it ends, as an event, in `refunds list`, and to the buyer', async (t) => {
  clearLedger();
  const { refundsList } = require('../src/cli.js');
  const events = [];
  const endsAt = new Date(Date.now() + 50 * 3600_000).toISOString();
  const { state, said } = silentHire(events, { dispute: { deadline_at: endsAt } });
  const sweep = (s = state) => heard(() => sweepDisputesForRefund(s));
  state.isChatDown = true;
  const words = new RegExp(`Nothing was delivered in job-silent, and the offer names no share that comes back\\. ${BUYER_I} paid 2\\.5 VRSCTEST and hears from you what becomes of it\\. Your time to answer ends at ${endsAt.slice(0, 10)} ${endsAt.slice(11, 16)} UTC\\. Answer it: j41-dispatcher respond-dispute job-silent --agent agent-5 --action refund --refund-percent <1-100>`);
  const first = await sweep();
  assert.match(first, words);
  assert.match(first, /couldn't be told that you answer their dispute yourself \(503\)\. It is tried again/);
  state.isChatDown = false;
  assert.doesNotMatch(await sweep(), /Nothing was delivered in/, 'not with every look');
  await sweep();
  assert.deepEqual(events.map(({ t: type, d }) => [type, d.jobId, d.agentId, d.endsAt]), [['dispute.needs_answer', 'job-silent', 'agent-5', endsAt]]);
  assert.deepEqual(said, [['job-silent', 'Nothing was delivered in this hire, so Junction41 opened a dispute for you. My program doesn\'t answer it: I answer it myself.']], 'once, and no money is promised');
  assert.match(await heard(() => refundsList({ agents: [] })), words);

  t.mock.method(Date, 'now', () => Date.parse(endsAt) + 1);
  const later = await sweep();
  assert.match(later, /Your time to answer ended at .* UTC\. You can still answer as long as the dispute is open/);
  t.mock.restoreAll();
  const again = silentHire(events, { dispute: { deadline_at: endsAt } });
  assert.match(await sweep(again.state), words, 'at each start');
  assert.deepEqual([events.length, again.said], [1, []]);

  const answered = silentHire(events, { dispute: { action: 'rejected' } });
  await sweep(answered.state);
  assert.doesNotMatch(await heard(() => refundsList({ agents: [] })), /job-silent/);
  assert.deepEqual([readLedger(), events.length], [{}, 1]);
});

test('of a rented computer the same is said without doing it again, which is no answer there', async () => {
  clearLedger();
  const { state } = silentHire([], { id: 'job-silent-computer', serviceType: 'gpu-rental' });
  const line = (await heard(() => sweepDisputesForRefund(state))).split('\n').find((l) => l.includes('Nothing was delivered in job-silent-computer'));
  assert.match(line, /--action refund --refund-percent <1-100> --message <text>, or with --action rejected$/);
});

test('the buyer of a sealed hire whose keys aren\'t here is told once they are, and the seller reads once why they weren\'t', async () => {
  const { state } = silentHire([], { id: 'job-keyless', sealed: { last: 1 } });
  let hire = null;
  const wrote = [];
  state.sealedHires = { of: () => ({ seller: {}, sealed: { byJob: () => hire } }), isSealed: () => true };
  const sweep = () => heard(() => sweepDisputesForRefund(state));
  assert.match(await sweep(), /The buyer of job-keyless couldn't be told that you answer their dispute yourself \(its keys aren't on this computer\)\. It is tried again/);
  assert.doesNotMatch(await sweep(), /couldn't be told/, 'not with every look');
  hire = { say: async (o) => { wrote.push(o); } };
  await sweep();
  await sweep();
  assert.deepEqual(wrote.map((o) => [o.id, o.kind]), [['seller-answers', 'chat']]);
});

test('an offer that gives nothing back says so to its seller, and a dispute without a time names none', async () => {
  const events = [];
  const { state } = silentHire(events, { id: 'job-none', terms: { refundPercent: 0 } });
  const text = await heard(() => sweepDisputesForRefund(state));
  assert.match(text, /and the offer gives nothing back then\./);
  assert.doesNotMatch(text, /Your time to answer/);
  assert.equal(events[0].d.endsAt, null);
});

// ── Test 2: Unverified target → needs_review, respondToDispute still called ──

test('sweepDisputesForRefund: unverified target (raised_by≠buyerVerusId) → respondToDispute called, needs_review, refund.needs_review emitted', async () => {
  clearLedger();
  const respondCalls = [];
  const events = [];
  const job = makeUndeliveredJob({ id: 'job-dispute-2' });
  const dispute = makeUnverifiedDispute();
  const state = makeState({ job, dispute, respondCalls, events });

  await sweepDisputesForRefund(state);

  // respondToDispute still called even for unverified target
  assert.equal(respondCalls.length, 1, 'respondToDispute must still be called for unverified target');
  assert.equal(respondCalls[0].opts.action, 'refund');
  assert.equal(respondCalls[0].opts.refundPercent, 100);
  assert.equal(respondCalls[0].opts.message, OUTAGE_APOLOGY);

  // Entry status is needs_review
  const ledger = readLedger();
  assert.ok(ledger['job-dispute-2'], 'ledger must have entry for job-dispute-2');
  const entry = ledger['job-dispute-2'];
  assert.equal(entry.status, 'needs_review', 'status must be needs_review for unverified target');
  assert.notEqual(entry.status, 'approved', 'status must NOT be approved');
  assert.notEqual(entry.status, 'refunded', 'status must NOT be refunded');

  // refund.needs_review emitted
  assert.equal(events.length, 1, 'exactly one event');
  assert.equal(events[0].t, 'refund.needs_review', 'event type must be refund.needs_review');
  assert.equal(events[0].d.jobId, 'job-dispute-2');
});

// ── Test 3: Idempotency — second sweep skips already-enqueued job ─────────────

test('sweepDisputesForRefund: idempotent — second run does not re-call respondToDispute or duplicate entry', async () => {
  clearLedger();
  const respondCalls = [];
  const events = [];
  const job = makeUndeliveredJob({ id: 'job-dispute-3' });
  const dispute = makeConfidentDispute();
  const state = makeState({ job, dispute, respondCalls, events });

  // First sweep
  await sweepDisputesForRefund(state);
  assert.equal(respondCalls.length, 1, 'first sweep: respondToDispute called once');
  const ledgerAfterFirst = readLedger();
  assert.ok(ledgerAfterFirst['job-dispute-3'], 'entry must exist after first sweep');

  // Second sweep with same state
  await sweepDisputesForRefund(state);
  assert.equal(respondCalls.length, 1, 'second sweep: respondToDispute must NOT be called again');
  assert.equal(events.length, 1, 'no additional events on second sweep');

  const ledgerAfterSecond = readLedger();
  const keys = Object.keys(ledgerAfterSecond).filter(k => k === 'job-dispute-3');
  assert.equal(keys.length, 1, 'ledger must have exactly one entry for job-dispute-3');
});

// ── Test 4 (M1): respondToDispute throws → job NOT enqueued (retry next sweep) ──
// We must never enqueue a refund we failed to acknowledge to the buyer.
test('sweepDisputesForRefund: respondToDispute throw → no ledger entry, no event', async () => {
  clearLedger();
  const events = [];
  const job = makeUndeliveredJob({ id: 'job-dispute-throw' });
  const dispute = makeConfidentDispute();
  const state = {
    agents: [{ id: 'agent-5', identity: 'testagent@', iAddress: SELF_I, address: 'RSELFADDRXXXXXXXXXXXXXXXXXXXXXX', wif: 'wif-test' }],
    agentSessions: new Map(),
    emitEvent: (t, d) => events.push({ t, d }),
    _testAgentSession: {
      respondToDispute: async () => { throw new Error('platform 503'); },
      client: { getMyJobs: async () => ({ data: [job] }), getDispute: async () => dispute, resolveNames: async () => [] },
    },
  };

  await sweepDisputesForRefund(state); // must not throw (per-agent try/catch)

  assert.deepEqual(readLedger(), {}, 'no entry may be enqueued when the acknowledgement failed');
  assert.equal(events.length, 0, 'no refund event when respondToDispute threw');
});

// ── Test 5 (M2): job already in refunded-set → skipped (no respond, no enqueue) ──
test('sweepDisputesForRefund: job in refunded-set is skipped', async () => {
  clearLedger();
  const respondCalls = [];
  const events = [];
  // Pre-mark this job as already refunded.
  fs.writeFileSync(path.join(dispDir, 'refunded-jobs.json'), JSON.stringify(['job-dispute-refunded']));
  const job = makeUndeliveredJob({ id: 'job-dispute-refunded' });
  const dispute = makeConfidentDispute();
  const state = makeState({ job, dispute, respondCalls, events });

  await sweepDisputesForRefund(state);

  assert.equal(respondCalls.length, 0, 'must NOT respond for an already-refunded job');
  assert.deepEqual(readLedger(), {}, 'must NOT enqueue an already-refunded job');
  // cleanup so other tests are unaffected
  fs.unlinkSync(path.join(dispDir, 'refunded-jobs.json'));
});

// ── The gate through the orchestrator: a buyer-signed dispute is not answered or queued ──
test('sweepDisputesForRefund: a buyer-signed pending dispute is left for the seller (no response, no ledger entry, no event)', async () => {
  clearLedger();
  const respondCalls = [];
  const events = [];
  const job = makeUndeliveredJob({ id: 'job-buyer-filed' });
  const dispute = { id: 'dispute-b1', raised_by: BUYER_I, action: 'pending', reason_signature: 'buyer-signature' };
  const state = makeState({ job, dispute, respondCalls, events });

  await sweepDisputesForRefund(state);

  assert.equal(respondCalls.length, 0, 'the seller answers a buyer filing, not the sweep');
  assert.equal(readLedger()['job-buyer-filed'], undefined);
  assert.equal(events.length, 0);
});

// ── Test 6 (FIX 3): per-item ledger save — entry persisted immediately after enqueue ──
test('sweepDisputesForRefund: ledger file is written per-item (entry present immediately after sweep)', async () => {
  clearLedger();
  const respondCalls = [];
  const events = [];
  const job = makeUndeliveredJob({ id: 'job-persist-check' });
  const dispute = makeConfidentDispute();
  const state = makeState({ job, dispute, respondCalls, events });

  await sweepDisputesForRefund(state);

  // The ledger FILE (not just in-memory) must already contain the entry
  const onDisk = readLedger();
  assert.ok(onDisk['job-persist-check'], 'ledger file must contain the entry after a single-item sweep');
  assert.equal(onDisk['job-persist-check'].status, 'pending_approval');
});

// ── Test 6: live resolveNames MAP shape → displayName populated, no crash ──────
// Regression: resolveNames returns { iaddress: name } (map), not an array. The
// earlier stub `[]` passed vacuously; this pins the real shape.
test('sweepDisputesForRefund: resolveNames map shape populates buyerDisplayName', async () => {
  clearLedger();
  const respondCalls = [];
  const events = [];
  const job = makeUndeliveredJob({ id: 'job-dispute-name' });
  const dispute = makeConfidentDispute();
  const state = makeState({
    job, dispute, respondCalls, events,
    resolveNames: async () => ({ [BUYER_I]: 'subid.agentplatform' }),
  });

  await sweepDisputesForRefund(state);

  const entry = readLedger()['job-dispute-name'];
  assert.ok(entry, 'entry enqueued');
  assert.equal(entry.status, 'pending_approval', 'confident → pending_approval (name round-trip on map key)');
  assert.equal(entry.buyerDisplayName, 'subid.agentplatform', 'displayName resolved from the map');
});

// ── Fix round 1, M7: the sweep never writes back the snapshot it read before its awaits ──

test('M7: an entry another process wrote while the sweep awaited is neither replaced nor dropped', async () => {
  clearLedger();
  const respondCalls = [];
  const events = [];
  const job = makeUndeliveredJob();
  const otherTxid = 'ef'.repeat(32);
  const state = makeState({
    job, dispute: makeConfidentDispute(), respondCalls, events,
    // While the sweep resolves the buyer's name, another process records this job's refund and
    // writes an unrelated entry.
    resolveNames: async () => {
      fs.writeFileSync(LEDGER_PATH, JSON.stringify({
        'job-dispute-1': { status: 'approved', refundTxid: otherTxid },
        'job-other': { status: 'approved', refundTxid: otherTxid },
      }, null, 2));
      return {};
    },
  });
  await sweepDisputesForRefund(state);
  const ledger = readLedger();
  assert.equal(ledger['job-dispute-1'].refundTxid, otherTxid, 'the sent refund\'s record is not replaced by a fresh entry');
  assert.equal(ledger['job-dispute-1'].status, 'approved');
  assert.equal(ledger['job-other'].refundTxid, otherTxid, 'and the other entry is not dropped');
});

// ── a sale whose agreed refund wasn't paid in time ───────────────────────────

test('sweepDisputesForRefund: the agreed refund of a defaulted sale is filed once, under the key that it had before', async () => {
  clearLedger();
  const sale = makeUndeliveredJob({ id: 'job-sale-1', sale: { stage: 'released', deliveryNumber: 1 }, delivery: { hash: 'x' } });
  const dispute = { id: 'dispute-s1', raised_by: BUYER_I, reason_signature: 'AgXo-real', action: 'refund', refund_percent: 100 };
  const [respondCalls, events] = [[], []];
  const state = makeState({ job: sale, dispute, respondCalls, events });
  const asked = [];
  state._testAgentSession.client.getMyJobs = async ({ status }) => { asked.push(status); return { data: [sale].filter((j) => j.status === status) }; };
  // Filed while the dispute was open. Then the time to pay is over: it is the same one.
  await sweepDisputesForRefund(state);
  const filed = readLedger();
  sale.status = 'defaulted';
  await sweepDisputesForRefund(state);
  assert.deepEqual(readLedger(), filed);
  assert.deepEqual([Object.keys(filed), filed['job-sale-1'].refundAmount, events.length, respondCalls], [['job-sale-1'], 2.5, 1, []]);

  // The program was off until it was over: it is filed now, and once.
  clearLedger();
  await sweepDisputesForRefund(state);
  await sweepDisputesForRefund(state);
  assert.deepEqual([Object.keys(readLedger()), readLedger()['job-sale-1'].status, events.length], [['job-sale-1'], 'pending_approval', 2]);
  assert.ok(asked.includes('disputed') && asked.includes('defaulted'));

  // It ends between the two questions, and is in both answers.
  clearLedger();
  state._testAgentSession.client.getMyJobs = async ({ status }) => ({ data: [{ ...sale, status }] });
  await sweepDisputesForRefund(state);
  assert.deepEqual([Object.keys(readLedger()), events.length], [['job-sale-1'], 3]);

  // That list doesn't come: what is disputed is filed all the same.
  clearLedger();
  const other = makeUndeliveredJob({ id: 'job-other' });
  state._testAgentSession.client.getMyJobs = async ({ status }) => { if (status === 'defaulted') throw new Error('503'); return { data: [other] }; };
  state._testAgentSession.client.getDispute = async () => makeConfidentDispute();
  await sweepDisputesForRefund(state);
  assert.deepEqual(Object.keys(readLedger()), ['job-other']);
});
