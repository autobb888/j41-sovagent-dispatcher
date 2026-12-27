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

test('a fee of more than 5 % is never sent', () => {
  const of = (feeAmount) => planPayJob({ amount: '10', payment: { address: 'iAGENT', feeAmount } }, { platformFeeAddress: 'iFEE' }).gate.allowed;
  assert.deepEqual([of('0.5'), of('0.51'), of('10')], [true, false, false]);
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

// How a payment is made, finished and taken over from an older version: pay-cli.test.js and pay-upgrade.test.js.
const { payOneJob } = require('../scripts/pay-jobs.js');
const PJ_TX = 'ab'.repeat(32);
const PJ_TX2 = 'cd'.repeat(32);
const ME = { identity: 'me@', iAddress: 'iMe' };
const AGENT = 'iAgentAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

const fs = require('fs');
const os = require('os');
const path = require('path');

function payOneHarness({ send = async () => PJ_TX, record = [], history = { ok: true }, job = {} } = {}) {
  const calls = [];
  const outcomes = [];
  const gate = [];
  let recorded = null;
  const node = { isAway: false };
  const plan = record.slice();
  const client = {
    async getJob(id) { return { id, amount: '10', status: 'requested', buyerVerusId: ME.iAddress, sellerVerusId: AGENT, ...job, payment: { address: AGENT, ...(job.payment || {}), ...(recorded ? { txid: recorded } : {}) } }; },
    async getTxStatus(txid) { return { txid, confirmations: 1 }; },
    async getChainInfo() { return { blockHeight: 1000 }; },
    async recordPaymentCombined(jobId, txid) {
      calls.push(txid);
      const step = plan.length ? plan.shift() : 'ok';
      if (step === 'ok') { recorded = txid; return {}; }
      throw step;
    },
  };
  const run = () => payOneJob({
    client, ...ME,
    send: async (o, onBuilt) => { calls.push('send'); await onBuilt(PJ_TX, { rawhex: '00', expiryHeight: 1060 }); return send(o); },
    jobId: 'job-pj-1',
    notesDir: run.dir,
    seller: AGENT,
    most: '1000000',
    chain: {
      describe: () => ({ state: 'configured', network: 'verustest' }), getHeight: async () => 1000, getTransaction: async (txid) => ({ txid, confirmations: 1 }),
      // Nobody runs this seller for an owner.
      getIdentityNow: async (who) => {
        if (node.isAway) throw new Error('the node is away');
        return { iAddress: who, name: null, identity: { identityaddress: who, contentmultimap: {} }, state: { primaryaddresses: [], minimumsignatures: 1, revoked: false } };
      },
    },
    gateExternalSend: (a) => { gate.push(a); return { allowed: true }; },
    recordSendOutcome: (l) => outcomes.push(l),
    log: () => {}, logError: () => {},
    sendHistoryReadable: () => history,
  });
  run.dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'j41-payjobs-')), 'payments');
  return { run, calls, outcomes, gate, node };
}

test('payOneJob: a failed record is retried with the SAME txid; the ledger line carries exact sats', async () => {
  const h = payOneHarness({ record: [Object.assign(new Error('bad gateway'), { statusCode: 502 })] });
  const out = await h.run();
  assert.equal(out.ok, true, out.reason);
  assert.deepEqual(h.calls, ['send', PJ_TX, PJ_TX]);
  assert.equal(h.outcomes.length, 1);
  assert.equal(h.outcomes[0].txid, PJ_TX);
  assert.equal(h.outcomes[0].amountSats, 1000000000);
});

test('payOneJob: a payment that Junction41 refuses is reported again by the next run, before the spend gate, and never sent again', async () => {
  const no = () => Object.assign(new Error('no'), { statusCode: 400, code: 'INVALID_PAYMENT' });
  const h = payOneHarness({ record: [no(), no()] });
  assert.equal((await h.run()).code, 'PAY_NOT_REPORTED');
  // Whose address it is, is asked before the money leaves and not after it: also where the note of the seller is lost and the node is away.
  h.node.isAway = true;
  const home = path.dirname(h.run.dir);
  const notes = fs.readdirSync(home).filter((f) => f !== 'payments');
  assert.ok(notes.length > 0, 'whom it was ordered from is noted beside the payments');
  for (const f of notes) fs.rmSync(path.join(home, f), { recursive: true });
  assert.equal((await h.run()).code, 'PAY_NOT_REPORTED');
  assert.equal((await h.run()).ok, true);
  assert.deepEqual([h.calls, h.gate.length, h.outcomes.length], [['send', PJ_TX, PJ_TX, PJ_TX], 1, 1]);
});

test('payOneJob: nothing is paid while the node can\'t say whether somebody runs the seller', async () => {
  const h = payOneHarness();
  h.node.isAway = true;
  assert.equal((await h.run()).code, 'PAY_NOT_CHECKED');
  assert.deepEqual([h.calls, h.gate], [[], []]);
});

test('I6 (iv): a job the platform holds a payment txid for is not paid, verified or not', async () => {
  for (const verified of [true, false]) {
    const h = payOneHarness({ job: { payment: { txid: PJ_TX2, verified } } });
    assert.equal((await h.run()).code, verified ? 'SKIPPED' : 'PAY_ALREADY_SENT');
    assert.deepEqual(h.calls, []);
  }
});

test('a sealed hire isn\'t paid here: its numbers are in what both sides signed, and Junction41\'s aren\'t taken for them', async () => {
  const h = payOneHarness({ job: { sealed: { v: 2, accepted: true, last: 0 } } });
  assert.equal((await h.run()).code, 'PAY_SEALED');
  assert.deepEqual([h.calls, h.gate], [[], []]);
});

test('M1: an unreadable send history refuses (its per-job cap cannot be applied)', async () => {
  const h = payOneHarness({ history: { ok: false, error: 'Unexpected token' } });
  assert.equal((await h.run()).code, 'REFUSED');
  assert.deepEqual([h.calls, h.gate], [[], []]);
});

test('M1: sendHistoryReadable tells absent and valid from corrupt', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-sh-'));
  const { spawnSync } = require('child_process');
  const probe = `const sp=require(${JSON.stringify(path.join(__dirname, '../src/spend-policy.js'))});const fs=require('fs');const out=[sp.sendHistoryReadable().ok];fs.mkdirSync(require('path').dirname(sp.SEND_HISTORY_PATH),{recursive:true});fs.writeFileSync(sp.SEND_HISTORY_PATH,'{"global":[],"perJob":{}}');out.push(sp.sendHistoryReadable().ok);fs.writeFileSync(sp.SEND_HISTORY_PATH,'{ torn');out.push(sp.sendHistoryReadable().ok);console.log(JSON.stringify(out));`;
  const r = spawnSync(process.execPath, ['-e', probe], { encoding: 'utf8', env: { ...process.env, HOME: home, NODE_ENV: 'test' } });
  assert.deepEqual(JSON.parse(r.stdout.trim()), [true, true, false], r.stderr);
});
