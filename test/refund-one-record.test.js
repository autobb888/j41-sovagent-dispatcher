'use strict';
/**
 * 2.38.0 joined two answers to "the refund left, J41 has not recorded it yet": main's report queue
 * (dispute-refund-reports.json, stranded-reports.json) and the payment-integrity line's states in the
 * refund ledger. One is left, the queue. These tests hold the seams: every way a send is found to have
 * landed queues its txid before the in-flight marker goes; while it waits nothing sends, approves,
 * unblocks or files that refund again; and every write of those files is a fresh read under a lock.
 */
const test = require('node:test');
const { fits } = require('./helpers/refund-fits');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-refund-one-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';
const dispDir = path.join(TEST_HOME, '.j41', 'dispatcher');
fs.mkdirSync(dispDir, { recursive: true });

const cli = require('../src/cli.js');
const { DISPUTE_REPORTS_PATH } = cli;
const { queueDisputeReport, loadDisputeReports } = require('../src/dispute-refund-reports.js');
const { ownerToken } = require('../src/steal-gate.js');

const LEDGER = path.join(dispDir, 'pending-refunds.json');
const REFUNDED = path.join(dispDir, 'refunded-jobs.json');
const BUYER = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const TX = 'ab'.repeat(32);
const JOB = 'job-one-record-1';
const ledger = () => JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
const entry = (over = {}) => ({
  status: 'approved', agentInfoId: 'agent-1', buyerAddress: BUYER, disputeId: 'disp-1',
  orphan: { currency: 'VRSC', jobAmount: 1 }, refundAmount: 1, refundPercent: 100, ...over,
});

function clean(entries) {
  fs.rmSync(path.join(dispDir, 'refund-locks'), { recursive: true, force: true });
  fs.rmSync(path.join(dispDir, 'paid-back'), { recursive: true, force: true });
  fs.rmSync(DISPUTE_REPORTS_PATH, { force: true });
  fs.writeFileSync(path.join(TEST_HOME, '.j41', 'financial-allowlist.json'), JSON.stringify({ permanent: [{ address: BUYER, added: '2026-01-01T00:00:00.000Z' }], operator: [], active_jobs: [] }));
  fs.writeFileSync(REFUNDED, '[]');
  fs.writeFileSync(LEDGER, JSON.stringify(entries));
}
/** `isRestart`: over the files that are there. */
function setup(entries, client = {}, { isRestart = false } = {}) {
  cli._resetDispatcherRateLimit(false);
  if (!isRestart) clean(entries);
  const sends = [];
  const responses = [];
  const state = fits({
    agents: [{ id: 'agent-1', identity: 'seller@', iAddress: 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D', address: 'RSELF', wif: 'x' }],
    agentSessions: new Map(),
    emitEvent() {},
    _testAgentSession: {
      sendCurrency: async (to, amount) => { sends.push({ to, amount }); return TX; },
      respondToDispute: async (id, body) => { responses.push(id); return body; },
      client: {
        submitRefundTxid: async () => { throw Object.assign(new Error('not yet'), { statusCode: 400, code: 'REFUND_UNCONFIRMED' }); },
        sendChatMessage: async () => {},
        getTxStatus: async (txid) => ({ txid, confirmations: 1 }),
        getJob: async (id) => ({ id, status: 'disputed', buyerVerusId: BUYER, amount: 1, currency: 'VRSC' }),
        getDispute: async () => ({ id: 'disp-1', raised_by: BUYER, action: 'pending' }),
        resolveNames: async () => ({}),
        request: async () => ({ data: [] }),
        ...client,
      },
    },
  });
  return { state, sends, responses };
}
async function quiet(fn) {
  const orig = { log: console.log, warn: console.warn, error: console.error };
  const lines = [];
  for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(a.join(' '));
  try { return { out: await fn(), text: () => lines.join('\n') }; } finally { Object.assign(console, orig); }
}

test('a sent refund whose txid cannot be queued for J41 keeps its marker, with the txid, and is never sent again', async () => {
  const { state, sends } = setup({ [JOB]: entry() });
  fs.writeFileSync(DISPUTE_REPORTS_PATH, '{"torn');
  // The unreadable file refuses the send up front.
  await quiet(() => cli.drainPendingRefunds(state));
  assert.equal(sends.length, 0, 'an unreadable queue may say it was paid: nothing is sent');
  // It breaks while the send is out: the money left, so the marker must stay.
  fs.rmSync(DISPUTE_REPORTS_PATH);
  const realSend = state._testAgentSession.sendCurrency;
  state._testAgentSession.sendCurrency = async (...a) => { fs.writeFileSync(DISPUTE_REPORTS_PATH, '{"torn'); return realSend(...a); };
  const r = await quiet(() => cli.drainPendingRefunds(state));
  assert.equal(sends.length, 1);
  assert.equal(cli.readRefundInflight(JOB).txid, TX, r.text());
  assert.match(r.text(), /dispute-refund-reports\.json could not be written/);
  assert.equal(ledger()[JOB].refundTxid, TX, 'the entry stays, with its txid');
  fs.rmSync(DISPUTE_REPORTS_PATH);
  state._testAgentSession.client.getTxStatus = async (txid) => ({ txid, confirmations: 0 }); // another block took the place of its own
  await quiet(() => cli.drainPendingRefunds(state));
  assert.equal(sends.length, 1, 'nothing pays it again');
  assert.equal(cli.readRefundInflight(JOB).txid, TX);
  // Once a block has the txid the books are finished, and J41 is told from the queue.
  state._testAgentSession.client.getTxStatus = async (txid) => ({ txid, confirmations: 1 });
  await quiet(() => cli.drainPendingRefunds(state));
  assert.equal(cli.readRefundInflight(JOB), null);
  assert.equal(loadDisputeReports(DISPUTE_REPORTS_PATH)[JOB].txid, TX);
  assert.equal(sends.length, 1);
});

test('while a dispute refund reported by hand waits for J41, approve, the drain and unblock all refuse', async () => {
  const { state, sends } = setup({ [JOB]: entry({ status: 'pending_approval' }) });
  queueDisputeReport(DISPUTE_REPORTS_PATH, JOB, { txid: TX, agentInfoId: 'agent-1' });
  const a = await quiet(() => cli.refundsApprove(state, JOB, { yes: true }));
  assert.equal(sends.length, 0);
  assert.match(a.text(), new RegExp(`REFUSED.*${TX}`));
  assert.equal(ledger()[JOB].status, 'pending_approval');
  fs.writeFileSync(LEDGER, JSON.stringify({ [JOB]: entry() })); // approved before the report
  await quiet(() => cli.drainPendingRefunds(state));
  assert.equal(sends.length, 0, 'the drain does not pay it either');
  assert.match(cli.refundsUnblockRefusal(JOB), new RegExp(TX));
  fs.writeFileSync(DISPUTE_REPORTS_PATH, '{"torn');
  assert.ok(cli.refundsUnblockRefusal(JOB), 'an unreadable queue refuses too');
});

test('an approval whose entry was rejected while it ran sends nothing', async () => {
  const { state, sends } = setup({ [JOB]: entry({ status: 'pending_approval' }) });
  const real = state._testAgentSession.client.getJob;
  state._testAgentSession.client.getJob = async (id) => {
    const l = ledger(); l[JOB].status = 'rejected'; fs.writeFileSync(LEDGER, JSON.stringify(l)); // `refunds reject` in another process
    return real(id);
  };
  const r = await quiet(() => cli.refundsApprove(state, JOB, { yes: true }));
  assert.equal(sends.length, 0, r.text());
  assert.equal(ledger()[JOB].status, 'rejected');
  assert.match(r.text(), /changed while this approval ran; nothing sent/);
});

test('the dispute sweep files nothing for a refund already sent or reported, nor while its books cannot be read', async () => {
  const job = { id: JOB, status: 'disputed', buyerVerusId: BUYER, amount: 1, currency: 'VRSC', hasDelivery: false };
  const dispute = { id: 'disp-1', raised_by: 'system', system_reason: 'x', action: 'refund', refund_percent: 100 };
  const client = {
    request: async (method, p) => (p.startsWith('/v1/me/jobs') ? { data: [job], meta: { total: 1 } } : { data: [] }),
    getDispute: async () => dispute,
  };
  // The case is real: with clean books this dispute is filed for approval.
  let s = setup({}, client);
  const filed = await quiet(() => cli.sweepDisputesForRefund(s.state));
  assert.ok(ledger()[JOB], filed.text());
  // Sent (its ledger entry is gone), refunded-jobs.json torn since.
  s = setup({}, client);
  fs.writeFileSync(REFUNDED, '{"torn');
  const torn = await quiet(() => cli.sweepDisputesForRefund(s.state));
  assert.deepEqual(ledger(), {}, 'not filed a second time');
  assert.match(torn.text(), /NOT queued — pending-refunds\.json or refunded-jobs\.json cannot be read/);
  // Reported by hand: only the queue knows.
  s = setup({}, client);
  queueDisputeReport(DISPUTE_REPORTS_PATH, JOB, { txid: TX, agentInfoId: 'agent-1' });
  await quiet(() => cli.sweepDisputesForRefund(s.state));
  assert.deepEqual(ledger(), {});
});

test('another process holds the queue longer than the lock waits: the refund that was sent keeps its marker, and is reported by the drain after a restart', async () => {
  const { state, sends } = setup({ [JOB]: entry() });
  const lock = `${DISPUTE_REPORTS_PATH}.lock`;
  const realSend = state._testAgentSession.sendCurrency;
  state._testAgentSession.sendCurrency = async (...a) => { fs.writeFileSync(lock, ownerToken()); return realSend(...a); };
  const r = await quiet(() => cli.drainPendingRefunds(state));
  assert.match(r.text(), /dispute-refund-reports\.json could not be written/);
  assert.deepEqual([sends.length, cli.readRefundInflight(JOB).txid, ledger()[JOB].refundTxid, fs.existsSync(DISPUTE_REPORTS_PATH)], [1, TX, TX, false]);
  fs.rmSync(lock);
  const after = setup(null, {}, { isRestart: true });
  await quiet(() => cli.drainPendingRefunds(after.state));
  assert.deepEqual([after.sends.length, cli.readRefundInflight(JOB), loadDisputeReports(DISPUTE_REPORTS_PATH)[JOB].txid], [0, null, TX]);
});

test('two processes queueing reports at once lose none (the file\'s own lock)', async () => {
  fs.rmSync(DISPUTE_REPORTS_PATH, { force: true });
  const script = `
    const { queueDisputeReport } = require(${JSON.stringify(path.join(__dirname, '../src/dispute-refund-reports.js'))});
    while (Date.now() < Number(process.argv[2])) { /* start together */ }
    // On a slow disk one of them waits longer than the lock allows (5 s), and is told so. The next drain queues it again (the test before this one), as here.
    const queue = (i) => { try { queueDisputeReport(${JSON.stringify(DISPUTE_REPORTS_PATH)}, process.argv[1] + '-' + i, { txid: 'ab'.repeat(32), agentInfoId: 'a' }); } catch (e) { if (!/is busy/.test(e.message)) throw e; queue(i); } };
    for (let i = 0; i < 40; i++) queue(i);
  `;
  const at = String(Date.now() + 700);
  const codes = await Promise.all(['p', 'q', 'r'].map((n) => new Promise((resolve) => {
    spawn(process.execPath, ['-e', script, n, at], { stdio: 'inherit' }).on('close', resolve);
  })));
  assert.deepEqual(codes, [0, 0, 0]);
  assert.equal(Object.keys(loadDisputeReports(DISPUTE_REPORTS_PATH)).length, 120);
});

test('the refund ledger is written in one place, under its lock', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const calls = src.split('\n').filter((l) => /savePendingRefunds\(/.test(l) && !/^function savePendingRefunds/.test(l));
  assert.equal(calls.length, 1, calls.join('\n'));
  const at = src.indexOf('function updatePendingRefunds');
  assert.ok(src.indexOf(calls[0].trim(), at) > at && src.indexOf(calls[0].trim(), at) - at < 2500, 'inside updatePendingRefunds');
});
