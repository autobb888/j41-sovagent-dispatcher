'use strict';
/**
 * A refund the owner paid by hand and reported (`refunds report`) is never sent again by itself, whatever
 * Junction41 answers to that transaction. A refused report keeps blocking the drain; only
 * `refunds approve <job>` at a terminal clears it, after saying what was refused (review of 2.38.0, I1).
 * And a dispute refund this dispatcher sent can still be reported once its ledger entry is gone (M2).
 */
const test = require('node:test');
const { fits } = require('./helpers/refund-fits');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-refund-refused-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';
const dispDir = path.join(TEST_HOME, '.j41', 'dispatcher');
fs.mkdirSync(dispDir, { recursive: true });

const cli = require('../src/cli.js');
const { DISPUTE_REPORTS_PATH, STRANDED_REPORTS_PATH } = cli;
const { loadDisputeReports } = require('../src/dispute-refund-reports.js');

const LEDGER = path.join(dispDir, 'pending-refunds.json');
const REFUNDED = path.join(dispDir, 'refunded-jobs.json');
const BUYER = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const SENT = 'ab'.repeat(32); // what sendCurrency answers
const HAND = 'ef'.repeat(32); // what the owner paid from another wallet
const JOB = 'job-refused-1';
const LEG = 'hire:job-leg-1';
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const entry = (over = {}) => ({
  status: 'approved', agentInfoId: 'agent-1', buyerAddress: BUYER, disputeId: 'disp-1',
  orphan: { currency: 'VRSC', jobAmount: 1 }, refundAmount: 1, refundPercent: 100, ...over,
});
const j41Error = (statusCode, code, message = code) => Object.assign(new Error(message), { statusCode, code });
const REFUSE = j41Error(403, 'REFUND_NOT_SELLER_FUNDED', 'refund was not funded by the seller');

function setup(entries, { answer = null, client = {} } = {}) {
  cli._resetDispatcherRateLimit(false);
  fs.rmSync(path.join(dispDir, 'refund-locks'), { recursive: true, force: true });
  fs.rmSync(path.join(dispDir, 'paid-back'), { recursive: true, force: true });
  fs.rmSync(DISPUTE_REPORTS_PATH, { force: true });
  fs.rmSync(STRANDED_REPORTS_PATH, { force: true });
  fs.writeFileSync(path.join(TEST_HOME, '.j41', 'financial-allowlist.json'), JSON.stringify({ permanent: [{ address: BUYER, added: '2026-01-01T00:00:00.000Z' }], operator: [], active_jobs: [] }));
  fs.writeFileSync(REFUNDED, '[]');
  fs.writeFileSync(LEDGER, JSON.stringify(entries));
  const sends = []; const submits = [];
  const j = { answer };
  const state = fits({
    agents: [{ id: 'agent-1', identity: 'seller@', iAddress: 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D', address: 'RSELF', wif: 'x' }],
    agentSessions: new Map(),
    emitEvent() {},
    _testAgentSession: {
      sendCurrency: async (to, amount) => { sends.push({ to, amount }); return SENT; },
      respondToDispute: async (id, body) => body,
      client: {
        submitRefundTxid: async (job, txid) => { submits.push(txid); const a = typeof j.answer === 'function' ? j.answer(txid) : j.answer; if (a) throw a; return { ok: true }; },
        sendChatMessage: async () => {},
        getTxStatus: async (txid) => ({ txid, confirmations: 1 }),
        getJob: async (id) => ({ id, status: 'disputed', buyerVerusId: BUYER, amount: 1, currency: 'VRSC', buyerPayAddress: BUYER }),
        getDispute: async () => ({ id: 'disp-1', raised_by: BUYER, action: 'refund', refundPercent: 100 }),
        resolveNames: async () => ({}),
        request: async (m, url, body) => {
          if (String(url).includes('stranded-refunds/claim')) return { data: { legId: body.legId, jobId: 'job-leg-1', kind: 'hire', amount: 1, amountSats: 100000000, currency: 'VRSC', payAddress: BUYER, buyerVerusId: BUYER, claimId: body.claimId } };
          if (String(url).includes('stranded-refunds/refund-txid')) { submits.push(body.txid); const a = typeof j.answer === 'function' ? j.answer(body.txid) : j.answer; if (a) throw a; return {}; }
          return { data: [] };
        },
        ...client,
      },
    },
  });
  return { state, sends, submits, j };
}
async function quiet(fn) {
  const orig = { log: console.log, warn: console.warn, error: console.error };
  const lines = [];
  for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(a.join(' '));
  try { return { out: await fn(), text: lines.join('\n') }; } finally { Object.assign(console, orig); }
}

test('J41 first says "not yet", then refuses the reported transaction for good: the drain still sends nothing', async () => {
  const { state, sends, j } = setup({ [JOB]: entry() }, { answer: j41Error(400, 'REFUND_UNCONFIRMED') });
  await quiet(() => cli.refundsReport(state, JOB, HAND));
  await quiet(() => cli.drainPendingRefunds(state));
  assert.equal(sends.length, 0);
  j.answer = REFUSE;
  const swept = await quiet(() => cli.sweepDisputesForRefund(state));
  assert.match(swept.text, /REFUSED the refund transaction/);
  assert.equal(loadDisputeReports(DISPUTE_REPORTS_PATH)[JOB].refusedCode, 'REFUND_NOT_SELLER_FUNDED');
  const drained = await quiet(() => cli.drainPendingRefunds(state));
  assert.equal(sends.length, 0, 'the buyer has the money the owner sent by hand');
  assert.match(drained.text, new RegExp(`NOT sending.*${HAND}`));
  assert.match(drained.text, new RegExp(`refunds approve ${JOB}`));
});

for (const [name, answer] of [['refuses it at once', REFUSE], ['is down', j41Error(503, 'UNAVAILABLE')], ['cannot be asked at all', 'session']]) {
  test(`a dispute refund reported by hand while J41 ${name}: kept, and the drain sends nothing`, async () => {
    const { state, sends } = setup({ [JOB]: entry() }, { answer: answer === 'session' ? null : answer });
    const live = state._testAgentSession;
    if (answer === 'session') Object.defineProperty(state, '_testAgentSession', { configurable: true, get() { throw new Error('login failed: J41 unreachable'); } });
    const r = await quiet(() => cli.refundsReport(state, JOB, HAND).catch((e) => ({ threw: e.message })));
    Object.defineProperty(state, '_testAgentSession', { configurable: true, value: live, writable: true });
    assert.notEqual(r.out.recorded, true);
    assert.equal(loadDisputeReports(DISPUTE_REPORTS_PATH)[JOB].txid, HAND, r.text);
    await quiet(() => cli.drainPendingRefunds(state));
    assert.equal(sends.length, 0);
  });
}

test('a stranded payment paid by hand whose transaction J41 refuses at once: kept, and the drain sends nothing', async () => {
  const KEY = `stranded:${LEG}`;
  const { state, sends } = setup({ [KEY]: entry({ disputeId: undefined, legId: LEG, strandedJobId: 'job-leg-1', strandedTxid: 'cd'.repeat(32), kind: 'stranded', legKind: 'hire', refundAmountSats: 100000000, orphan: { currency: 'VRSC', buyerVerusId: BUYER } }) }, { answer: REFUSE });
  const r = await quiet(() => cli.refundsReport(state, KEY, HAND));
  assert.match(r.text, /REFUSED/);
  assert.equal(read(STRANDED_REPORTS_PATH)[KEY].refusedCode, 'REFUND_NOT_SELLER_FUNDED');
  await quiet(() => cli.drainPendingRefunds(state));
  assert.equal(sends.length, 0);
  // At a terminal, after the owner was told: it goes out once.
  const seen = [];
  await quiet(() => cli.refundsApprove(state, KEY, { confirmFn: async () => true, confirmRefused: async (rep) => { seen.push(rep.txid); return true; } }));
  assert.deepEqual(seen, [HAND]);
  assert.equal(sends.length, 1);
});

test('a refused report is cleared only by `refunds approve` at a terminal, after it named what was refused', async () => {
  const { state, sends, j } = setup({ [JOB]: entry() }, { answer: REFUSE });
  await quiet(() => cli.refundsReport(state, JOB, HAND));
  // --yes, and --all --yes: refused, with the transaction, J41's reason and the command.
  for (const run of [() => cli.refundsApprove(state, JOB, { yes: true }), () => cli.refundsApproveAll(state, { yes: true })]) {
    const r = await quiet(run);
    assert.equal(sends.length, 0);
    assert.match(r.text, new RegExp(HAND));
    assert.match(r.text, /REFUND_NOT_SELLER_FUNDED/);
    assert.match(r.text, /at a terminal/);
  }
  // The owner says no: nothing changes.
  const asked = [];
  await quiet(() => cli.refundsApprove(state, JOB, { confirmFn: async () => true, confirmRefused: async (rep) => { asked.push(rep); return false; } }));
  assert.equal(asked[0].txid, HAND);
  assert.equal(asked[0].refusedCode, 'REFUND_NOT_SELLER_FUNDED');
  assert.ok(loadDisputeReports(DISPUTE_REPORTS_PATH)[JOB].refusedAt);
  await quiet(() => cli.drainPendingRefunds(state));
  assert.equal(sends.length, 0);
  // Yes: one send, and the entry keeps what was refused.
  j.answer = null;
  await quiet(() => cli.refundsApprove(state, JOB, { confirmFn: async () => true, confirmRefused: async () => true }));
  assert.equal(sends.length, 1);
  assert.equal(read(LEDGER)[JOB].status, 'refunded');
  assert.equal(read(LEDGER)[JOB].overriddenReport.txid, HAND);
  await quiet(() => cli.drainPendingRefunds(state));
  assert.equal(sends.length, 1);
});

test('a transaction reported anew while the owner is being asked stops that approval', async () => {
  const { state, sends } = setup({ [JOB]: entry() }, { answer: REFUSE });
  await quiet(() => cli.refundsReport(state, JOB, HAND));
  const other = '12'.repeat(32);
  const r = await quiet(() => cli.refundsApprove(state, JOB, {
    confirmFn: async () => true,
    confirmRefused: async () => { await cli.refundsReport(state, JOB, other); return true; },
  }));
  assert.equal(sends.length, 0, r.text);
  assert.equal(loadDisputeReports(DISPUTE_REPORTS_PATH)[JOB].txid, other);
});

test('a blocked send with a refused report: unblock lifts only the block, the report still holds the refund', async () => {
  const { state, sends } = setup({ [JOB]: entry() }, { answer: REFUSE });
  cli.markRefundInflight(JOB, { buyerAddress: BUYER, amount: 1, currency: 'VRSC' });
  await quiet(() => cli.refundsReport(state, JOB, HAND));
  assert.equal(cli.refundsUnblockRefusal(JOB), null, 'the owner is not locked out');
  cli.clearRefundInflight(JOB);
  await quiet(() => cli.drainPendingRefunds(state));
  assert.equal(sends.length, 0);
});

test('a crash refund paid by hand is noted once the seller\'s node shows that the transaction pays it', async () => {
  const { state, sends } = setup({ [JOB]: entry({ disputeId: undefined }) });
  await assert.rejects(() => cli.refundsReport(state, JOB, HAND), /pays \S+ nothing/);
  assert.equal(read(LEDGER)[JOB].status, entry().status);
  state.chainSource.getTransaction = async (txid) => ({ txid, confirmations: 20, blockhash: 'aa', vin: [], vout: [{ valueSat: 1e8, scriptPubKey: { addresses: [entry().buyerAddress], hex: `76a914${'0'.repeat(40)}88ac` } }] });
  await quiet(() => cli.refundsReport(state, JOB, HAND));
  assert.deepEqual([read(LEDGER)[JOB].status, read(LEDGER)[JOB].refundTxid], ['refunded', HAND]);
  await quiet(() => cli.drainPendingRefunds(state));
  assert.equal(sends.length, 0);
});

test('M2: a dispute refund the drain sent and J41 refused can be reported with its entry gone', async () => {
  const { state, sends, submits, j } = setup({ [JOB]: entry() }, { answer: REFUSE });
  await quiet(() => cli.drainPendingRefunds(state));
  assert.equal(sends.length, 1);
  assert.equal(read(LEDGER)[JOB], undefined, 'the drain removed the entry');
  assert.equal(loadDisputeReports(DISPUTE_REPORTS_PATH)[JOB].refusedCode, 'REFUND_NOT_SELLER_FUNDED');
  // The same one again, still refused: nothing thrown, still kept.
  const again = await quiet(() => cli.refundsReport(state, JOB, SENT));
  assert.equal(again.out.recorded, false);
  assert.ok(loadDisputeReports(DISPUTE_REPORTS_PATH)[JOB].refusedAt);
  // Another one, paid by hand, that J41 takes.
  j.answer = (txid) => (txid === HAND ? null : REFUSE);
  const done = await quiet(() => cli.refundsReport(state, JOB, HAND));
  assert.equal(done.out.recorded, true);
  assert.equal(submits.at(-1), HAND);
  assert.equal(loadDisputeReports(DISPUTE_REPORTS_PATH)[JOB], undefined);
  assert.equal(sends.length, 1);
});

test('M2: only refunded-jobs.json knows the refund: its report goes to J41; a job nobody knows is still an error', async () => {
  const { state } = setup({});
  fs.writeFileSync(REFUNDED, JSON.stringify([JOB]));
  assert.equal((await quiet(() => cli.refundsReport(state, JOB, SENT))).out.recorded, true);
  await assert.rejects(() => cli.refundsReport(state, 'job-unknown', SENT), /No pending refund entry/);
});

test('M2: while the sent transaction may still confirm, no other one takes its place', async () => {
  const { state, j } = setup({ [JOB]: entry() }, { answer: j41Error(400, 'REFUND_UNCONFIRMED') });
  await quiet(() => cli.drainPendingRefunds(state));
  await assert.rejects(() => quiet(() => cli.refundsReport(state, JOB, HAND)), /may still confirm/);
  assert.equal(loadDisputeReports(DISPUTE_REPORTS_PATH)[JOB].txid, SENT);
  // Not on chain hours after it was sent: replaced.
  const all = read(DISPUTE_REPORTS_PATH); all[JOB].queuedAt = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  fs.writeFileSync(DISPUTE_REPORTS_PATH, JSON.stringify(all));
  j.answer = (txid) => (txid === HAND ? null : j41Error(404, 'TX_NOT_FOUND'));
  assert.equal((await quiet(() => cli.refundsReport(state, JOB, HAND))).out.recorded, true);
});

test('M3: both report files are replaced durably (synced before the marker of the send goes)', () => {
  for (const f of ['dispute-refund-reports.js', 'stranded-refunds.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8');
    assert.match(src, /\breplace\(file, /, f); // disk-files.js: file and folder are synced
    assert.doesNotMatch(src, /renameSync\(/, f);
  }
});
