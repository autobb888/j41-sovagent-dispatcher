'use strict';
/**
 * After a kill the hire goes on, as after a stop, and it is never refunded as well (review of 2.38.0, I2).
 * The refund queue decides in one locked update: an unapproved crash refund is withdrawn when the hire is
 * claimed for a worker; one that is approved, being sent, reported or paid keeps the hire from starting.
 */
const test = require('node:test');
const { fits } = require('./helpers/refund-fits');
const { AS_PAID } = require('./helpers/signed-hire');
const { partyOf } = require('../src/job-parties');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-hire-or-refund-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';
const dir = path.join(TEST_HOME, '.j41', 'dispatcher');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ runtime: 'local' })); // no test here asks the Docker of this computer
const cli = require('../src/cli.js');
const { queueDisputeReport } = require('../src/dispute-refund-reports.js');

const F = Object.fromEntries(['pending-refunds', 'refunded-jobs', 'active-jobs', 'reactivation-queue'].map((n) => [n, path.join(dir, `${n}.json`)]));
const JOB = 'job-crashed-1';
const BUYER = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const crash = (over = {}) => ({
  agentInfoId: 'agent-1', orphan: { jobAmount: 5, buyerPayAddress: BUYER, currency: 'VRSC', agentInfoId: 'agent-1' },
  refundAmount: 5, refundPercent: 100, buyerAddress: BUYER, status: 'pending_approval', reason: 'crash-recovery: job interrupted (dispatcher restart) — undelivered paid job', ...over,
});
const row = (over = {}) => ({ agentId: 'agent-1', agentInfoId: 'agent-1', startedAt: 1000, jobAmount: 5, buyerPayAddress: BUYER, buyerVerusId: 'iBuyer', currency: 'VRSC', reworkCount: 0, ...over });
const read = (n) => { try { return JSON.parse(fs.readFileSync(F[n], 'utf8')); } catch { return null; } };
function files({ ledger = {}, refunded = [], active = {} } = {}) {
  fs.rmSync(path.join(dir, 'refund-locks'), { recursive: true, force: true });
  fs.rmSync(cli.DISPUTE_REPORTS_PATH, { force: true });
  fs.rmSync(F['reactivation-queue'], { force: true, recursive: true });
  fs.writeFileSync(F['pending-refunds'], JSON.stringify(ledger));
  fs.writeFileSync(F['refunded-jobs'], JSON.stringify(refunded));
  fs.writeFileSync(F['active-jobs'], JSON.stringify(active));
  cli._resetDispatcherRateLimit(false);
}
function state(getJob, over = {}) {
  const sends = [];
  return fits({
    sends,
    agents: [{ id: 'agent-1', identity: 'seller@', iAddress: 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D', address: 'RSELF', wif: 'x' }],
    agentSessions: new Map(), active: new Map(), seen: new Map([[JOB, 1]]), queue: [], reactivationQueue: [], disputePolicy: new Map(), emitEvent() {},
    _testAgentSession: { sendCurrency: async (to, amount) => { sends.push({ to, amount }); return 'ab'.repeat(32); }, client: { getJob, sendChatMessage: async () => {} } },
    paymentLook: AS_PAID, ...over,
  }, { addresses: [BUYER] });
}
const live = (over = {}) => ({ id: JOB, status: 'in_progress', amount: 5, currency: 'VRSC', buyerVerusId: BUYER, buyerPayAddress: BUYER, delivery: null, payment: { verified: true }, ...over });
async function quiet(fn) {
  const orig = { log: console.log, warn: console.warn, error: console.error };
  const lines = [];
  for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(a.join(' '));
  try { return { out: await fn(), text: lines.join('\n') }; } finally { Object.assign(console, orig); }
}

test('after a kill a live hire is set aside, on disk, with no refund; its row goes only then', async () => {
  files({ active: { [JOB]: row() } });
  const s = state(async () => live());
  await quiet(() => cli.handleCrashRecovery(s));
  const [e] = read('reactivation-queue');
  assert.equal(e.job.id, JOB);
  assert.deepEqual([e.setAside, e.readyToRespawn, e.setAsideAt, e.payee.buyerPayAddress], [true, true, 1000, BUYER]);
  assert.deepEqual(read('pending-refunds'), {});
  assert.deepEqual(read('active-jobs'), {});
});

for (const [name, err] of [['is down', new Error('ECONNREFUSED')], ['answers 503', Object.assign(new Error('x'), { statusCode: 503 })]]) {
  test(`after a kill while Junction41 ${name}: the hire waits, it is not refunded`, async () => {
    files({ active: { [JOB]: row() } });
    await quiet(() => cli.handleCrashRecovery(state(async () => { throw err; })));
    assert.equal(read('reactivation-queue')[0].job.id, JOB);
    assert.deepEqual(read('pending-refunds'), {});
  });
}

test('after a kill: whose hire it was is noted, if an older version took it', async () => {
  files({ active: { [JOB]: row({ buyerVerusId: BUYER }) } });
  await quiet(() => cli.handleCrashRecovery(state(async () => live())));
  assert.equal(partyOf(path.dirname(F['pending-refunds']), 'taken', JOB).who, BUYER);
});

test('after a kill: a hire Junction41 does not know, one whose sovagent is gone, and a rental cut off in setup are refunds to approve', async () => {
  const cases = [
    [state(async () => { throw Object.assign(new Error('Job not found'), { statusCode: 404 }); }), row()],
    [state(async () => live(), { agents: [] }), row()],
    [state(async () => live({ serviceType: 'gpu-rental' })), row()],
    [state(async () => { throw new Error('down'); }), row({ kind: 'gpu-rental' })],
  ];
  for (const [s, r] of cases) {
    files({ active: { [JOB]: r } });
    await quiet(() => cli.handleCrashRecovery(s));
    assert.equal(read('pending-refunds')[JOB].status, 'pending_approval');
    assert.equal(s.reactivationQueue.length, 0);
  }
});

test('the queue cannot be written: a refund is filed, as before, and the poll withdraws it when it starts the hire', async () => {
  files({ active: { [JOB]: row() } });
  fs.mkdirSync(path.join(F['reactivation-queue'], 'in-the-way'), { recursive: true });
  const s = state(async () => live());
  await quiet(() => cli.handleCrashRecovery(s));
  assert.equal(read('pending-refunds')[JOB].status, 'pending_approval');
  assert.equal(s.reactivationQueue.length, 0);
  assert.equal((await quiet(() => cli.openStrandedInProgress(s, s._testAgentSession, live(), s.agents[0]))).out, true);
  assert.deepEqual(read('pending-refunds'), {});
});

test('claim: an unapproved crash refund is withdrawn in the same write; an approved, sent, reported or paid one stops the hire', async () => {
  for (const status of ['pending_approval', 'needs_review']) {
    files({ ledger: { [JOB]: crash({ status }), other: crash() } });
    assert.equal((await quiet(() => cli.claimHireForWorker(JOB))).out.ok, true);
    assert.deepEqual(Object.keys(read('pending-refunds')), ['other']);
  }
  const no = async (setup, opts) => {
    files(opts); setup?.();
    const before = fs.readFileSync(F['pending-refunds'], 'utf8');
    const c = (await quiet(() => cli.claimHireForWorker(JOB))).out;
    assert.equal(c.ok, false);
    assert.equal(fs.readFileSync(F['pending-refunds'], 'utf8'), before);
    return c;
  };
  assert.equal((await no(null, { ledger: { [JOB]: crash({ status: 'approved' }) } })).definite, true);
  assert.equal((await no(null, { ledger: { [JOB]: crash({ status: 'refunded' }) } })).definite, true);
  assert.equal((await no(null, { ledger: { [JOB]: crash({ refundTxid: 'ab'.repeat(32) }) } })).definite, true);
  assert.equal((await no(null, { ledger: { [JOB]: crash({ abandoned: true }) } })).definite, true);
  assert.equal((await no(null, { refunded: [JOB] })).definite, true);
  assert.equal((await no(() => cli.markRefundInflight(JOB, { buyerAddress: BUYER, amount: 5 }), { ledger: { [JOB]: crash() } })).definite, true);
  assert.equal((await no(() => queueDisputeReport(cli.DISPUTE_REPORTS_PATH, JOB, { txid: 'cd'.repeat(32), agentInfoId: 'agent-1' }), {})).definite, true);
  // Books that cannot be read are no answer: the hire waits, it is not dropped.
  assert.equal((await no(() => fs.writeFileSync(F['pending-refunds'], '{"torn'), {})).definite, false);
  assert.equal((await no(() => fs.writeFileSync(F['refunded-jobs'], '{"torn'), { ledger: { [JOB]: crash() } })).definite, false);
  assert.equal((await no(() => fs.writeFileSync(cli.DISPUTE_REPORTS_PATH, '{"torn'), {})).definite, false);
  // The seller refused the refund: the hire goes on, and the entry says what was decided.
  files({ ledger: { [JOB]: crash({ status: 'rejected' }) } });
  assert.equal((await quiet(() => cli.claimHireForWorker(JOB))).out.ok, true);
  assert.equal(read('pending-refunds')[JOB].status, 'rejected');
});

test('an approval that was under way when the hire was claimed sends nothing', async () => {
  files({ ledger: { [JOB]: crash() } });
  const s = state(async () => live());
  await quiet(() => cli.refundsApprove(s, JOB, { confirmFn: async () => { assert.equal(cli.claimHireForWorker(JOB).ok, true); return true; } }));
  assert.equal(s.sends.length, 0);
  assert.deepEqual(read('pending-refunds'), {});
});

test('an approved refund wins: the set-aside hire leaves the queue and gets no worker', async () => {
  files({ ledger: { [JOB]: crash({ status: 'approved' }) } });
  const started = [];
  const s = state(async () => live(), { reactivationQueue: [{ job: live(), agentId: 'agent-1', readyToRespawn: true, pausedAt: 1, setAside: true }], _setAsideConfirmed: new Map([[JOB, Date.now()]]) });
  await quiet(() => cli.respawnReadyResumes(s, { startJob: async (st, j) => { started.push(j.id); st.active.set(j.id, {}); }, maxAgents: 4 }));
  assert.deepEqual(started, []);
  assert.deepEqual(s.reactivationQueue, []);
  assert.equal((await quiet(() => cli.openStrandedInProgress(s, s._testAgentSession, live(), s.agents[0]))).out, false);
  // Books that cannot be read: it stays set aside.
  files({}); fs.writeFileSync(F['pending-refunds'], '{"torn');
  s.reactivationQueue.push({ job: live(), agentId: 'agent-1', readyToRespawn: true, pausedAt: 1, setAside: true });
  await quiet(() => cli.respawnReadyResumes(s, { startJob: async (st, j) => { started.push(j.id); }, maxAgents: 4 }));
  assert.deepEqual(started, []);
  assert.equal(s.reactivationQueue.length, 1);
});

test('a hire whose worker keeps crashing: the refund comes back, and no poll starts the hire again', async () => {
  files({ ledger: { [JOB]: crash() } });
  const s = state(async () => live());
  await quiet(() => cli.claimHireForWorker(JOB));
  await quiet(() => cli.refundAbandonedJob(s, JOB, row()));
  assert.equal(read('pending-refunds')[JOB].status, 'pending_approval');
  for (let i = 0; i < 3; i++) assert.equal((await quiet(() => cli.openStrandedInProgress(s, s._testAgentSession, live(), s.agents[0]))).out, false);
  assert.ok(read('pending-refunds')[JOB], 'still for the seller to decide');
});

test('a hire that never gets a worker: after three starts its refund waits for the seller', async () => {
  files({ ledger: { [JOB]: crash() } });
  const s = state(async () => live());
  const open = async () => { s.seen.set(JOB, 1); return (await quiet(() => cli.openStrandedInProgress(s, s._testAgentSession, live(), s.agents[0]))).out; };
  assert.deepEqual([await open(), await open(), await open(), await open()], [true, true, true, false]);
  assert.equal(read('pending-refunds')[JOB].abandoned, true);
  assert.equal(await open(), false);
});

test('B4: a set-aside hire whose sovagent is gone, or that Junction41 does not know, goes to the refund queue; an outage does not', async () => {
  const sa = require('../src/set-aside.js');
  const entry = { job: live(), agentId: 'agent-1', readyToRespawn: true, pausedAt: 1, setAside: true, setAsideAt: 1 };
  const deps = (s, err) => ({
    getJob: async () => { throw err; }, stopOldWorker: async () => true, letGo: async () => {}, failPayment: async () => {}, respawn: async () => {}, persist: () => true,
    toRefund: (e, why) => cli.fileHireForRefund(s, e, why), log: { log() {}, warn() {}, error() {} },
  });
  for (const [over, err, filed] of [
    [{ agents: [] }, null, true],
    [{}, Object.assign(new Error('Job not found'), { statusCode: 404 }), true],
    [{}, Object.assign(new Error('bad gateway'), { statusCode: 502 }), false],
    [{}, new Error('ECONNREFUSED'), false],
  ]) {
    files();
    const s = state(null, { reactivationQueue: [{ ...entry }], ...over });
    await quiet(() => sa.resumeSetAside(s, deps(s, err)));
    assert.equal(!!read('pending-refunds')[JOB], filed);
    assert.equal(s.reactivationQueue.length, filed ? 0 : 1);
    if (filed) assert.equal(read('pending-refunds')[JOB].status, 'pending_approval');
  }
  // The refund cannot be written: the hire stays where it is.
  files(); fs.writeFileSync(F['pending-refunds'], '{"torn');
  const s = state(null, { reactivationQueue: [{ ...entry }], agents: [] });
  await quiet(() => sa.resumeSetAside(s, deps(s)));
  assert.equal(s.reactivationQueue.length, 1);
});

const SALE = '5f0c1f66-2f0e-4a39-9f5e-0c2f7d3b1a11';
const saleFile = () => {
  const folder = path.join(dir, 'agents', 'agent-1', 'datasets', 'sales');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, `${SALE}.json`), JSON.stringify({ v: 1, jobId: SALE, step: 'released', at: 1 }));
};
for (const [name, getJob] of [
  ['no answer', async () => { throw new Error('ECONNREFUSED'); }],
  ['404', async () => { throw Object.assign(new Error('gone'), { statusCode: 404 }); }],
  ['an answer that calls it an ordinary hire', async () => live({ id: SALE })],
]) {
  test(`an order of data is never set aside or refunded by crash recovery, with ${name}: its own file says how far it is`, async () => {
    saleFile();
    files({ active: { [SALE]: row() } });
    const s = state(getJob);
    await quiet(() => cli.handleCrashRecovery(s));
    assert.deepEqual([s.reactivationQueue, read('pending-refunds'), read('active-jobs')], [[], {}, {}]);
  });
  test(`an order of data in the queue of set-aside hires gets no worker and no refund, with ${name}`, async () => {
    saleFile();
    files();
    const s = state(getJob);
    s.reactivationQueue = [{ job: { id: SALE, amount: 5, buyerPayAddress: BUYER }, agentId: 'agent-1', setAside: true, readyToRespawn: true, setAsideAt: 1, startedAt: 1, payee: { jobAmount: 5, buyerPayAddress: BUYER } }];
    await quiet(() => cli.continueSetAsideHires(s));
    assert.deepEqual([read('pending-refunds'), s.active.size, s.reactivationQueue], [{}, 0, []]);
  });
}
