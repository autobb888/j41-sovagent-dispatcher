'use strict';
// Money fix round 2, N2 (a regression from M7): crash recovery wrote its refunds through
// updatePendingRefunds and ignored the result. With an unreadable pending-refunds.json (or its lock
// busy for more than 5 s) the refunds went nowhere, the jobs were dropped from active-jobs.json
// anyway, and "Queued for owner approval" was still announced. An owed refund was lost.
//
// Now: when the ledger cannot be written, those jobs stay in active-jobs.json (the next boot tries
// again), no event is emitted, and the failure is logged loudly.
//
// HOME is sandboxed before cli.js is required (same pattern as refund-record-deadline.test.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-crash-ledger-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';

const dispDir = path.join(TEST_HOME, '.j41', 'dispatcher');
fs.mkdirSync(dispDir, { recursive: true });
const ACTIVE = path.join(dispDir, 'active-jobs.json');
const LEDGER = path.join(dispDir, 'pending-refunds.json');

const { handleCrashRecovery } = require('../src/cli.js');

const JOB_ID = 'job-n2-00000001';
const ORPHAN = {
  agentId: 'agent-n2', pid: null, startedAt: 1, jobAmount: 5, buyerPayAddress: 'iBuyerN2',
  buyerVerusId: 'buyer-n2@', currency: 'VRSCTEST', agentInfoId: 'agent-n2', reworkCount: 0,
};

function stateWith(events) {
  return {
    agents: [{ id: 'agent-n2', identity: 'seller-n2@', iAddress: 'iSellerN2', wif: 'wif-n2' }],
    agentSessions: new Map(),
    reactivationQueue: [],
    disputePolicy: new Map(),
    emitEvent: (type, data) => events.push({ type, data }),
    _testAgentSession: {
      client: {
        // A rental cut off while it was being set up: the crash that still ends in a refund (labour goes on).
        getJob: async () => ({ id: JOB_ID, serviceType: 'gpu-rental', status: 'in_progress', amount: 5, buyerPayAddress: 'iBuyerN2', buyerVerusId: 'buyer-n2@' }),
        sendChatMessage: async () => {},
      },
    },
  };
}

async function quietly(fn) {
  const lines = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...a) => lines.push(a.join(' '));
  console.warn = (...a) => lines.push(a.join(' '));
  console.error = (...a) => lines.push(a.join(' '));
  try { await fn(); } finally { Object.assign(console, orig); }
  return lines;
}

function reset({ ledger }) {
  fs.writeFileSync(ACTIVE, JSON.stringify({ [JOB_ID]: ORPHAN }, null, 2));
  if (ledger === undefined) fs.rmSync(LEDGER, { force: true });
  else fs.writeFileSync(LEDGER, ledger);
  for (const f of fs.readdirSync(dispDir)) if (f.startsWith('pending-refunds.json.lock')) fs.rmSync(path.join(dispDir, f), { force: true, recursive: true });
}

test('N2: a crash refund is written to the ledger, then the job leaves active-jobs and the owner is told', async () => {
  reset({ ledger: undefined });
  const events = [];
  await quietly(() => handleCrashRecovery(stateWith(events)));
  const ledger = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
  assert.equal(ledger[JOB_ID] && ledger[JOB_ID].status, 'pending_approval', 'the refund is on the ledger');
  assert.equal(ledger[JOB_ID].refundAmount, 5);
  assert.deepEqual(JSON.parse(fs.readFileSync(ACTIVE, 'utf8')), {}, 'only then dropped from active-jobs');
  assert.deepEqual(events.map((e) => e.type), ['refund.pending_approval']);
});

test('N2: an unreadable ledger keeps the job in active-jobs, emits nothing, and says so loudly', async () => {
  reset({ ledger: '{ torn' });
  const events = [];
  const lines = await quietly(() => handleCrashRecovery(stateWith(events)));
  assert.equal(fs.readFileSync(LEDGER, 'utf8'), '{ torn', 'never overwritten');
  const active = JSON.parse(fs.readFileSync(ACTIVE, 'utf8'));
  assert.ok(active[JOB_ID], 'the job stays in active-jobs, so the next boot tries again');
  assert.equal(active[JOB_ID].jobAmount, 5, 'with what the refund needs');
  assert.equal(active[JOB_ID].buyerPayAddress, 'iBuyerN2');
  assert.deepEqual(events, [], 'no "queued for owner approval" for a refund that is nowhere');
  assert.ok(lines.some((l) => /NOT written/.test(l) && /pending-refunds\.json/.test(l) && l.includes(JOB_ID.substring(0, 8))), lines.join('\n'));
  assert.ok(!lines.some((l) => /Queued for owner approval/.test(l)), 'never claims it is queued');
});

test('N2: a ledger lock held by a live process for longer than the wait keeps the job too', async () => {
  reset({ ledger: '{}' });
  const sg = require('../src/steal-gate');
  fs.writeFileSync(`${LEDGER}.lock`, sg.ownerToken()); // this process: alive, so never stale
  const events = [];
  try {
    await quietly(() => handleCrashRecovery(stateWith(events)));
  } finally {
    fs.rmSync(`${LEDGER}.lock`, { force: true });
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(LEDGER, 'utf8')), {});
  assert.ok(JSON.parse(fs.readFileSync(ACTIVE, 'utf8'))[JOB_ID], 'kept in active-jobs');
  assert.deepEqual(events, []);
});
