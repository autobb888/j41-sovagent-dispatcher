/**
 * spend-policy.js — the extracted outbound-money gate (P1+).
 *
 * Task 1 asserts the move-verbatim preserved the export surface and that cli.js
 * re-exports the SAME function objects (so suites importing from cli.js are
 * unaffected). Later tasks add gateExternalSend / clamp / absolute-cap tests.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Sandbox HOME BEFORE requiring the modules: spend-policy resolves its paths from
// os.homedir() at require time (identical to the old cli.js behaviour).
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-sp-test-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const SP = require('../src/spend-policy.js');
const cli = require('../src/cli.js');

test('spend-policy exports the moved surface', () => {
  for (const n of [
    'loadFinancialAllowlist', 'isAddressInAllowlist', 'addActiveJobToAllowlist',
    'removeActiveJobFromAllowlist', 'addToRefundAllowlist',
    'loadSendHistory', 'saveSendHistory', 'withSendHistoryLock',
    'dispatcherRateLimits', 'checkDispatcherRateLimit', 'recordDispatcherSend',
    '_resetDispatcherRateLimit', 'isFinanciallySuspended', 'setFinancialSuspended',
  ]) {
    assert.equal(typeof SP[n], 'function', `${n} should be an exported function`);
  }
  for (const p of ['ALLOWLIST_PATH', 'SEND_HISTORY_PATH', 'FINANCIAL_SUSPENDED_PATH']) {
    assert.equal(typeof SP[p], 'string', `${p} should be an exported path`);
  }
});

test('cli re-exports the SAME function objects (identity preserved)', () => {
  assert.equal(cli.checkDispatcherRateLimit, SP.checkDispatcherRateLimit);
  assert.equal(cli.recordDispatcherSend, SP.recordDispatcherSend);
  assert.equal(cli.setFinancialSuspended, SP.setFinancialSuspended);
  assert.equal(cli.isFinanciallySuspended, SP.isFinanciallySuspended);
  assert.equal(cli.loadSendHistory, SP.loadSendHistory);
});

test('the limiter still enforces its documented defaults after the move', () => {
  SP._resetDispatcherRateLimit(false);
  // per-job cap default is 3; a 4th send for the same job is terminal-denied.
  for (let i = 0; i < 3; i++) SP.recordDispatcherSend('job-cap', 0.1, Date.now() - (i + 1) * 60_000);
  const r = SP.checkDispatcherRateLimit('job-cap', 0.1, 1);
  assert.equal(r.allowed, false);
  assert.equal(r.retryable, false);
});

// ── Task 2: the gateExternalSend / recordSendOutcome funnel ──
function seedAllowlist(addr, jobId = 'seed') {
  const list = SP.loadFinancialAllowlist();
  if (!list.permanent.some(e => e.address === addr)) list.permanent.push({ address: addr, jobId });
  fs.writeFileSync(SP.ALLOWLIST_PATH, JSON.stringify(list));
}

test('refund gate: allows an allowlisted address within limits', () => {
  SP._resetDispatcherRateLimit(false);
  seedAllowlist('iBUYER1');
  const r = SP.gateExternalSend({ jobId: 'g1', toAddress: 'iBUYER1', amount: 1, jobPrice: 1, kind: 'refund' });
  assert.equal(r.allowed, true);
  assert.equal(r.checks.counterparty, 'pass');
});

test('refund gate: denies a non-allowlisted address (terminal)', () => {
  SP._resetDispatcherRateLimit(false);
  const r = SP.gateExternalSend({ jobId: 'g2', toAddress: 'iSTRANGER', amount: 1, jobPrice: 1, kind: 'refund' });
  assert.equal(r.allowed, false);
  assert.equal(r.retryable, false);
  assert.equal(r.checks.counterparty, 'fail');
});

test('payment gate: destination must be in expectedRecipients', () => {
  SP._resetDispatcherRateLimit(false);
  const ok = SP.gateExternalSend({ jobId: 'p1', toAddress: 'iAGENT', amount: 1, jobPrice: 1, kind: 'payment', expectedRecipients: ['iAGENT', 'iFEE'] });
  assert.equal(ok.allowed, true);
  const bad = SP.gateExternalSend({ jobId: 'p2', toAddress: 'iEVIL', amount: 1, jobPrice: 1, kind: 'payment', expectedRecipients: ['iAGENT', 'iFEE'] });
  assert.equal(bad.allowed, false);
  assert.equal(bad.checks.counterparty, 'fail');
});

test('fleet_transfer gate: skips counterparty + value checks', () => {
  SP._resetDispatcherRateLimit(false);
  const r = SP.gateExternalSend({ jobId: null, toAddress: 'iOWN', amount: 5, jobPrice: 0, kind: 'fleet_transfer' });
  assert.equal(r.allowed, true);
  assert.equal(r.checks.counterparty, 'skip');
  assert.equal(r.checks.valueCeiling, 'skip');
});

test('refund gate: value ceiling is preserved (terminal)', () => {
  SP._resetDispatcherRateLimit(false);
  seedAllowlist('iBUYER3');
  const r = SP.gateExternalSend({ jobId: 'g3', toAddress: 'iBUYER3', amount: 100, jobPrice: 1, kind: 'refund' });
  assert.equal(r.allowed, false);
  assert.equal(r.retryable, false);
  assert.equal(r.checks.valueCeiling, 'fail');
});

// ── Task 5: compiled hard ceilings + absolute per-tx cap ──
test('effectiveLimits clamps raw config above the hard ceilings, records the key', () => {
  const lim = SP.effectiveLimits({ maxSendsPerJob: 999, maxValueMultiplier: 9, maxSendsPerHour: 99999, cooldownMs: 30000 });
  assert.ok(lim.maxValueMultiplier <= SP.HARD_MAX_VALUE_MULTIPLIER);
  assert.ok(lim.maxSendsPerJob <= SP.HARD_MAX_SENDS_PER_JOB);
  assert.ok(lim.maxSendsPerHour <= SP.HARD_MAX_SENDS_PER_HOUR);
  assert.ok(SP._clampedKeys().includes('max_value_multiplier'));
  assert.ok(SP._clampedKeys().includes('max_sends_per_job'));
});

test('effectiveLimits leaves within-ceiling config unchanged', () => {
  const lim = SP.effectiveLimits({ maxSendsPerJob: 3, maxValueMultiplier: 1.1, maxSendsPerHour: 10, cooldownMs: 30000 });
  assert.equal(lim.maxValueMultiplier, 1.1);
  assert.equal(lim.maxSendsPerJob, 3);
  assert.equal(lim.maxSendsPerHour, 10);
});

test('absolute per-tx cap denies an external send over 1000 VRSC (terminal)', () => {
  SP._resetDispatcherRateLimit(false);
  seedAllowlist('iBIG');
  // jobPrice 2000 keeps the value ceiling from firing first (2000*1.1=2200 > 1001).
  const r = SP.gateExternalSend({ jobId: 'big', toAddress: 'iBIG', amount: 1001, jobPrice: 2000, kind: 'refund' });
  assert.equal(r.allowed, false);
  assert.equal(r.retryable, false);
  assert.equal(r.checks.absoluteCap, 'fail');
});

test('absolute per-tx cap is ADVISORY for fee_sweep (never denies)', () => {
  SP._resetDispatcherRateLimit(false);
  const r = SP.gateExternalSend({ jobId: null, toAddress: 'iOWN', amount: 5000, jobPrice: 0, kind: 'fee_sweep' });
  assert.equal(r.allowed, true);
  assert.equal(r.checks.absoluteCap, 'warn');
});

test('an in-cap external send passes the absolute cap', () => {
  SP._resetDispatcherRateLimit(false);
  seedAllowlist('iSMALL');
  const r = SP.gateExternalSend({ jobId: 'small', toAddress: 'iSMALL', amount: 5, jobPrice: 10, kind: 'refund' });
  assert.equal(r.allowed, true);
  assert.equal(r.checks.absoluteCap, 'pass');
});

// ── Audit-fix regressions (would have caught the fail-open defects) ──

test('B1: a huge amount above parseVrscAmount ceiling is DENIED, not silently skipped', () => {
  SP._resetDispatcherRateLimit(false);
  seedAllowlist('iHuge');
  // 12M VRSC — above parseVrscAmount's 2^50-sat ceiling; the exploit that slipped the cap.
  const r = SP.gateExternalSend({ jobId: 'huge', toAddress: 'iHuge', amount: 12000000, jobPrice: 20000000, kind: 'refund' });
  assert.equal(r.allowed, false);
  assert.equal(r.checks.absoluteCap, 'fail');
});

test('B1: float-dust amounts are rounded and cap-checked (over → deny, under → pass, never skipped)', () => {
  SP._resetDispatcherRateLimit(false);
  seedAllowlist('iDustOver');
  const over = SP.gateExternalSend({ jobId: 'dustover', toAddress: 'iDustOver', amount: 1000.1999999999999, jobPrice: 2000, kind: 'refund' });
  assert.equal(over.allowed, false);
  assert.equal(over.checks.absoluteCap, 'fail');

  SP._resetDispatcherRateLimit(false);
  seedAllowlist('iDustUnder');
  const under = SP.gateExternalSend({ jobId: 'dustunder', toAddress: 'iDustUnder', amount: 0.1 + 0.2, jobPrice: 1, kind: 'refund' });
  assert.equal(under.allowed, true);
  assert.equal(under.checks.absoluteCap, 'pass'); // evaluated, not skipped
});

test('Finding 3: an uninterpretable external amount fails CLOSED', () => {
  SP._resetDispatcherRateLimit(false);
  seedAllowlist('iBad');
  for (const bad of [NaN, -5, 0, 'not-a-number', Infinity]) {
    const r = SP.gateExternalSend({ jobId: 'bad', toAddress: 'iBad', amount: bad, jobPrice: 1, kind: 'refund' });
    assert.equal(r.allowed, false, `amount ${bad} must be denied`);
  }
});

test('Finding 2: an unknown/typo\'d kind fails CLOSED (never default-allow)', () => {
  SP._resetDispatcherRateLimit(false);
  for (const k of [undefined, 'pay', 'Payment', '', 'transfer']) {
    const r = SP.gateExternalSend({ jobId: 'k', toAddress: 'iX', amount: 999999, jobPrice: 1, kind: k });
    assert.equal(r.allowed, false, `kind ${String(k)} must be denied`);
  }
});

test('B2: a payment does not deplete the same job\'s refund budget', () => {
  SP._resetDispatcherRateLimit(false);
  seedAllowlist('iBuyerB2');
  // Three payments to the job — would exhaust the per-job cap (3) if the budget were shared.
  for (let i = 0; i < 3; i++) {
    SP.recordSendOutcome({ kind: 'payment', jobId: 'sharedjob', toAddress: 'iAgent', amount: 1, amountSats: 100000000, txid: `p${i}`, now: Date.now() - (i + 1) * 60000 });
  }
  const r = SP.gateExternalSend({ jobId: 'sharedjob', toAddress: 'iBuyerB2', amount: 0.5, jobPrice: 1, kind: 'refund' });
  assert.equal(r.allowed, true, 'the refund budget must be independent of payments to the same job');
});

test('deposit kind is known/external and expectedRecipients is i-address only', () => {
  SP._resetDispatcherRateLimit(false);
  assert.equal(SP.EXTERNAL_KINDS.has('deposit'), true);
  const iAddr = 'iSellerDepositAddr';
  const rAddr = 'RSellerDepositAddr';
  const ok = SP.gateExternalSend({
    jobId: 'seller.agentplatform@',
    toAddress: iAddr,
    amount: 1,
    jobPrice: 1,
    kind: 'deposit',
    expectedRecipients: [iAddr],
  });
  assert.equal(ok.allowed, true);
  assert.equal(ok.checks.counterparty, 'pass');
  const rDeny = SP.gateExternalSend({
    jobId: 'seller.agentplatform@',
    toAddress: rAddr,
    amount: 1,
    jobPrice: 1,
    kind: 'deposit',
    expectedRecipients: [iAddr],
  });
  assert.equal(rDeny.allowed, false);
  assert.equal(rDeny.checks.counterparty, 'fail');
});

test('deposit limiter key is deposit:<sellerId> so it cannot burn a job-pay budget', () => {
  SP._resetDispatcherRateLimit(false);
  const iAddr = 'iDepSeller';
  const now = Date.now();
  for (let i = 0; i < 3; i++) {
    const t = now - (3 - i) * 60_000;
    const g = SP.gateExternalSend({
      jobId: 'seller@',
      toAddress: iAddr,
      amount: 1,
      jobPrice: 10,
      kind: 'deposit',
      expectedRecipients: [iAddr],
      now: t,
    });
    assert.equal(g.allowed, true, `deposit ${i} should pass`);
    SP.recordSendOutcome({
      kind: 'deposit', jobId: 'seller@', toAddress: iAddr, amount: 1,
      now: t,
    });
  }
  const fourth = SP.gateExternalSend({
    jobId: 'seller@', toAddress: iAddr, amount: 1, jobPrice: 10,
    kind: 'deposit', expectedRecipients: [iAddr],
  });
  assert.equal(fourth.allowed, false, 'fourth deposit to the same seller hits the per-key cap');

  const pay = SP.gateExternalSend({
    jobId: 'job-pay-1', toAddress: iAddr, amount: 1, jobPrice: 1,
    kind: 'payment', expectedRecipients: [iAddr],
  });
  assert.equal(pay.allowed, true, 'a job payment must not share the deposit:<seller> budget');
});

test('deposit kind allows a second similar top-up when jobPrice equals this send', () => {
  SP._resetDispatcherRateLimit(false);
  const iAddr = 'iDepRepeat';
  const now = Date.now();
  const g1 = SP.gateExternalSend({
    jobId: 'seller-repeat@',
    toAddress: iAddr,
    amount: 1,
    jobPrice: 1,
    kind: 'deposit',
    expectedRecipients: [iAddr],
    now,
  });
  assert.equal(g1.allowed, true);
  SP.recordSendOutcome({
    kind: 'deposit', jobId: 'seller-repeat@', toAddress: iAddr, amount: 1, now,
  });
  const g2 = SP.gateExternalSend({
    jobId: 'seller-repeat@',
    toAddress: iAddr,
    amount: 1,
    jobPrice: 1,
    kind: 'deposit',
    expectedRecipients: [iAddr],
    now: now + 60_000,
  });
  assert.equal(g2.allowed, true, 'second similar autonomous deposit must be allowed');

  // Mac run: history 0.10, next scripted top-up 0.01, ceiling was 0.033.
  const small = SP.gateExternalSend({
    jobId: 'seller-repeat@',
    toAddress: iAddr,
    amount: 0.01,
    jobPrice: 0.01 * 3,
    kind: 'deposit',
    expectedRecipients: [iAddr],
    now: now + 120_000,
  });
  assert.equal(small.allowed, true, 'a smaller later top-up must not be capped at 1.1x of itself');

  const pay1 = SP.gateExternalSend({
    jobId: 'job-once', toAddress: iAddr, amount: 1, jobPrice: 1,
    kind: 'payment', expectedRecipients: [iAddr], now,
  });
  assert.equal(pay1.allowed, true);
  SP.recordSendOutcome({
    kind: 'payment', jobId: 'job-once', toAddress: iAddr, amount: 1, now,
  });
  const pay2 = SP.gateExternalSend({
    jobId: 'job-once', toAddress: iAddr, amount: 1, jobPrice: 1,
    kind: 'payment', expectedRecipients: [iAddr], now: now + 60_000,
  });
  assert.equal(pay2.allowed, false, 'payment still uses the single-pay 1.1x ceiling');
});

// ---- Stage 1C Task 9 (M6, R11): the contract kinds ----

const NA = 'a1'.repeat(32);
const NB = 'b2'.repeat(32);
const CPAY = 'iSELLERPAYxxxxxxxxxxxxxxxxxxxxxxxx';

test('contract kinds: the payment address is allowed for this contract only, and only while it is allowed', () => {
  SP._resetDispatcherRateLimit(false);
  const gate = (jobId) => SP.gateExternalSend({ kind: 'contract_initial', jobId, toAddress: CPAY, amount: 1, jobPrice: 10 });
  assert.equal(gate(NA).allowed, false, 'nothing approved yet');
  SP.allowContractRecipient(NA, CPAY);
  assert.equal(gate(NA).allowed, true);
  assert.equal(gate(NB).allowed, false, 'another contract to the same seller is not covered');
  assert.equal(SP.gateExternalSend({ kind: 'contract_initial', jobId: NA, toAddress: 'iOTHERxxxxxxxxxxxxxxxxxxxxxxxxxxxx', amount: 1, jobPrice: 10 }).allowed, false);
  assert.equal(SP.isAddressInAllowlist(SP.loadFinancialAllowlist(), CPAY), false, 'a contract entry never widens the refund allowlist');
  SP.addActiveJobToAllowlist('job-refund-x', CPAY);
  assert.equal(gate(NB).allowed, false, 'nor does a refund entry widen a contract');
  SP.removeActiveJobFromAllowlist('job-refund-x');
  SP.removeContractRecipient(NA);
  assert.equal(gate(NA).allowed, false, 'removed when the contract settles');
});

test('a send recorded with its amount as a decimal string still counts toward the ceiling (amounts are summed as numbers)', () => {
  SP._resetDispatcherRateLimit(false);
  SP.allowContractRecipient(NA, CPAY);
  const t0 = 1_900_000_000_000;
  SP.recordSendOutcome({ kind: 'contract_initial', jobId: NA, toAddress: CPAY, amount: '1.05', txid: 'aa'.repeat(32), now: t0 });
  assert.equal(typeof SP.loadSendHistory().perJob[`contract:${NA}`][0].amount, 'number');
  const g = SP.gateExternalSend({ kind: 'contract_topup', jobId: NA, toAddress: CPAY, amount: '9.45', jobPrice: 10, now: t0 + 3_600_000 });
  assert.equal(g.allowed, false, '1.05 + 9.45 is over 10');
  assert.match(g.reason, /contract budget/);
  // Recorded with sats only: counted from the sats.
  SP.recordSendOutcome({ kind: 'payment', jobId: 'sats-only', toAddress: CPAY, amountSats: 200000000, txid: 'cc'.repeat(32), now: t0 });
  assert.equal(SP.loadSendHistory().perJob['payment:sats-only'][0].amount, 2);
  // A history written before this fix, holding a string, is summed as a number too.
  const h = SP.loadSendHistory();
  h.perJob['legacy-job'] = [{ timestamp: t0, amount: '5' }];
  SP.saveSendHistory(h);
  const legacy = SP.checkDispatcherRateLimit('legacy-job', 6, 10, t0 + 3_600_000, true);
  assert.equal(legacy.allowed, false);
  SP.removeContractRecipient(NA);
});

test('contract kinds: one limiter key contract:<nonce> for initial and top-ups, 100 sends, and the budget as the ceiling', () => {
  SP._resetDispatcherRateLimit(false);
  SP.allowContractRecipient(NA, CPAY);
  const t0 = 1_900_000_000_000;
  const HOUR = 3_600_000;
  SP.recordSendOutcome({ kind: 'contract_initial', jobId: NA, toAddress: CPAY, amount: 1, txid: 'aa'.repeat(32), now: t0 });
  SP.recordSendOutcome({ kind: 'contract_topup', jobId: NA, toAddress: CPAY, amount: 1, txid: 'bb'.repeat(32), now: t0 + HOUR });
  assert.equal(SP.loadSendHistory().perJob[`contract:${NA}`].length, 2);
  const g = (amount, jobPrice, now = t0 + 2 * HOUR) => SP.gateExternalSend({ kind: 'contract_topup', jobId: NA, toAddress: CPAY, amount, jobPrice, now });
  assert.equal(g(8, 10).allowed, true, '1 + 1 + 8 = the budget');
  const over = g(8.00000001, 10);
  assert.equal(over.allowed, false);
  assert.match(over.reason, /contract budget/);
  assert.equal(over.checks.valueCeiling, 'fail');
  assert.match(g(1, undefined).reason, /No contract budget/, 'no budget, no send');
  for (let i = 2; i < 100; i += 1) SP.recordSendOutcome({ kind: 'contract_topup', jobId: NA, toAddress: CPAY, amount: 0.01, txid: null, now: t0 + (i + 1) * HOUR });
  const capped = g(0.01, 1000, t0 + 200 * HOUR);
  assert.equal(capped.allowed, false);
  assert.match(capped.reason, /Max sends per contract \(100\)/);
  assert.equal(capped.checks.perJobCap, 'fail');
  SP.removeContractRecipient(NA);
});
