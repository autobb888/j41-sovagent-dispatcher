/**
 * scripts/pay-jobs.js — the payment backfill script, no longer a bypass (P4, C2).
 *
 * Tests the pure planner: BigInt amounts (never parseFloat), NO invented fee, and
 * unit-level counterparty authorization against the authoritative recipient set.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { planPayJob } = require('../scripts/pay-jobs.js');

test('no stated fee → a single agent output (never a computed 5%)', () => {
  const p = planPayJob({ amount: '10', payment: { address: 'iAGENT' } }, { platformFeeAddress: 'iFEE' });
  assert.equal(p.gate.allowed, true);
  assert.equal(p.outputs.length, 1);
  assert.equal(p.outputs[0].address, 'iAGENT');
  assert.equal(typeof p.outputs[0].amountSats, 'number'); // parseVrscAmount caps at 2^50, exact as Number
  assert.equal(p.outputs[0].amountSats, 1000000000); // 10 VRSC
});

test('stated fee → agent + fee outputs, exact BigInt sats', () => {
  const p = planPayJob({ amount: '10', payment: { address: 'iAGENT', feeAmount: '0.5' } }, { platformFeeAddress: 'iFEE' });
  assert.equal(p.gate.allowed, true);
  assert.equal(p.outputs.length, 2);
  assert.equal(p.outputs[1].address, 'iFEE');
  assert.equal(p.outputs[1].amountSats, 50000000); // 0.5 VRSC
});

test('a fee is stated but no fee address configured → denied (never send an orphan fee)', () => {
  const p = planPayJob({ amount: '10', payment: { address: 'iAGENT', feeAmount: '0.5' } }, { platformFeeAddress: null });
  assert.equal(p.gate.allowed, false);
});

test('destination not in expectedRecipients → whole tx denied (no laundering)', () => {
  const p = planPayJob({ amount: '10', payment: { address: 'iHIJACK' } }, { platformFeeAddress: 'iFEE', expected: ['iAGENT', 'iFEE'] });
  assert.equal(p.gate.allowed, false);
});

test('a non-decimal amount is rejected, not floated', () => {
  const p = planPayJob({ amount: '10.000000001', payment: { address: 'iAGENT' } }, { platformFeeAddress: 'iFEE' });
  assert.equal(p.gate.allowed, false); // >8 decimals: parseVrscAmount refuses
});

test('missing payment address → denied', () => {
  const p = planPayJob({ amount: '10', payment: {} }, { platformFeeAddress: 'iFEE' });
  assert.equal(p.gate.allowed, false);
});

// ── Item 18 (Task 5b): payOneJob — ledger first, then the record by the same txid ──

const { payOneJob } = require('../scripts/pay-jobs.js');
const PJ_TX = 'ab'.repeat(32);
const PJ_TX2 = 'cd'.repeat(32);

const fs = require('fs');
const os = require('os');
const path = require('path');
const { unrecordedStore } = require('../src/unrecorded-payments');

function payOneHarness({ send, record = [], store = unrecordedStore(fs.mkdtempSync(path.join(os.tmpdir(), 'j41-payjobs-'))), history = { ok: true }, job = {} }) {
  const calls = [];
  const outcomes = [];
  let recorded = null;
  const plan = record.slice();
  const client = {
    async getJob(id) { return { id, amount: '10', status: 'requested', ...job, payment: { address: 'iAGENT', ...(job.payment || {}), ...(recorded ? { txid: recorded } : {}) } }; },
    async recordPaymentCombined(jobId, txid) {
      calls.push(txid);
      const step = plan.length ? plan.shift() : 'ok';
      if (step === 'ok') { recorded = txid; return {}; }
      throw step;
    },
  };
  const run = () => payOneJob({
    client,
    send: async (o) => { calls.push('send'); return send(o); },
    jobId: 'job-pj-1',
    gateExternalSend: () => ({ allowed: true }),
    recordSendOutcome: (l) => outcomes.push(l),
    log: () => {}, logError: () => {}, sleep: async () => {},
    store,
    sendHistoryReadable: () => history,
  });
  return { run, calls, outcomes, store };
}

test('payOneJob: a failed record is retried with the SAME txid; the ledger line carries exact sats', async () => {
  const h = payOneHarness({ send: async () => PJ_TX, record: [Object.assign(new Error('bad gateway'), { statusCode: 502 })] });
  const out = await h.run();
  assert.equal(out.ok, true);
  assert.deepEqual(h.calls, ['send', PJ_TX, PJ_TX]);
  assert.equal(h.outcomes.length, 1);
  assert.equal(h.outcomes[0].txid, PJ_TX);
  assert.equal(h.outcomes[0].amountSats, 1000000000);
});

test('payOneJob: a 2.16.1 send that throws is ledgered with no txid, so the per-job cap counts it', async () => {
  const h = payOneHarness({ send: async () => { throw new Error('socket hang up'); } });
  const out = await h.run();
  assert.equal(out.code, 'PAY_AMBIGUOUS');
  assert.deepEqual(h.calls, ['send'], 'nothing to record, and never a second send');
  assert.equal(h.outcomes.length, 1);
  assert.equal(h.outcomes[0].txid, null);
});

test('payOneJob: a next-SDK ambiguous send is recorded by err.txid', async () => {
  const h = payOneHarness({
    send: async () => { throw Object.assign(new Error('Broadcast outcome unknown'), { broadcastAmbiguous: true, txid: PJ_TX2, statusCode: 0 }); },
  });
  const out = await h.run();
  assert.equal(out.ok, true);
  assert.deepEqual(h.calls, ['send', PJ_TX2]);
});

// ── Fix round 1: I5 (intent before the send), I6 (iv) and M1 for the backfill script ──

test('I5: a run killed mid-send leaves its intent; the next run pays nothing and says why (no --force here)', async () => {
  const store = unrecordedStore(fs.mkdtempSync(path.join(os.tmpdir(), 'j41-payjobs-')));
  // The killed run: its intent is on file, naming a process that is gone.
  store.cas('job-pj-1', null, { txid: null, inflight: true, startedAt: 1, at: 1, kind: 'hire-pay', amount: 10, owner: '999999:1:b0123456789abcdef:s-:aaaaaaaaaaaa' });
  const h = payOneHarness({ send: async () => PJ_TX, store });
  const out = await h.run();
  assert.equal(out.code, 'PAY_AMBIGUOUS');
  assert.deepEqual(h.calls, [], 'nothing sent, nothing recorded');
  assert.doesNotMatch(out.message, /--force/, 'M1: this script has no --force');
  assert.match(out.message, /remove the "job-pj-1" entry/);
});

test('I5: the intent is on file while the send is out', async () => {
  let seen = null;
  const store = unrecordedStore(fs.mkdtempSync(path.join(os.tmpdir(), 'j41-payjobs-')));
  const h = payOneHarness({ send: async () => { seen = store.get('job-pj-1'); return PJ_TX; }, store });
  const out = await h.run();
  assert.equal(out.ok, true);
  assert.equal(seen.txid, null);
  assert.equal(seen.inflight, true);
  assert.equal(store.get('job-pj-1'), null, 'dropped once recorded');
});

test('I5: a payment whose record failed is resubmitted by the next run with the SAME txid, never sent again', async () => {
  const store = unrecordedStore(fs.mkdtempSync(path.join(os.tmpdir(), 'j41-payjobs-')));
  const refused = Object.assign(new Error('nope'), { statusCode: 409, code: 'X' });
  const first = payOneHarness({ send: async () => PJ_TX, record: [refused], store });
  assert.equal((await first.run()).code, 'PAY_RECORD_FAILED');
  const again = payOneHarness({ send: async () => PJ_TX2, store });
  const out = await again.run();
  assert.equal(out.ok, true);
  assert.equal(out.resubmitted, true);
  assert.deepEqual(again.calls, [PJ_TX]);
});

test('I6 (iv): a job the platform holds a payment txid for is skipped, verified or not', async () => {
  const h = payOneHarness({ send: async () => PJ_TX, job: { payment: { txid: PJ_TX2, verified: false } } });
  const out = await h.run();
  assert.equal(out.code, 'SKIPPED');
  assert.deepEqual(h.calls, []);
});

test('M1: an unreadable send history refuses (its per-job cap cannot be applied)', async () => {
  const h = payOneHarness({ send: async () => PJ_TX, history: { ok: false, error: 'Unexpected token' } });
  const out = await h.run();
  assert.equal(out.code, 'REFUSED');
  assert.deepEqual(h.calls, []);
});

test('M1: sendHistoryReadable tells absent and valid from corrupt', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-sh-'));
  const { spawnSync } = require('child_process');
  const probe = `const sp=require(${JSON.stringify(path.join(__dirname, '../src/spend-policy.js'))});const fs=require('fs');const out=[sp.sendHistoryReadable().ok];fs.mkdirSync(require('path').dirname(sp.SEND_HISTORY_PATH),{recursive:true});fs.writeFileSync(sp.SEND_HISTORY_PATH,'{"global":[],"perJob":{}}');out.push(sp.sendHistoryReadable().ok);fs.writeFileSync(sp.SEND_HISTORY_PATH,'{ torn');out.push(sp.sendHistoryReadable().ok);console.log(JSON.stringify(out));`;
  const r = spawnSync(process.execPath, ['-e', probe], { encoding: 'utf8', env: { ...process.env, HOME: home, NODE_ENV: 'test' } });
  assert.deepEqual(JSON.parse(r.stdout.trim()), [true, true, false], r.stderr);
});
