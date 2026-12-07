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

function payOneHarness({ send, record = [] }) {
  const calls = [];
  const outcomes = [];
  let recorded = null;
  const plan = record.slice();
  const client = {
    async getJob(id) { return { id, amount: '10', status: 'requested', payment: { address: 'iAGENT', ...(recorded ? { txid: recorded } : {}) } }; },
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
  });
  return { run, calls, outcomes };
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
