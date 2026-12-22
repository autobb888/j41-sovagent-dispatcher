'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { planHirePayment } = require('../src/hire-pay');

test('planHirePayment refuses an in-flight stamp and --force passes', () => {
  const now = 1_000_000;
  const blocked = planHirePayment({
    pending: { txid: 'abc', at: now - 60_000, kind: 'hire-pay' },
    now,
    force: false,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'PAY_PENDING');
  const forced = planHirePayment({
    pending: { txid: 'abc', at: now - 60_000, kind: 'hire-pay' },
    now,
    force: true,
  });
  assert.equal(forced.ok, true);
  const clear = planHirePayment({ pending: null, now, force: false });
  assert.equal(clear.ok, true);
  const malformed = planHirePayment({ pending: { at: null }, now, force: false });
  assert.equal(malformed.ok, false);
});

test('hire create-only copy does not say Pay later with --pay; CLI has pay complete review', () => {
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  assert.doesNotMatch(cli, /Pay later with --pay/);
  assert.match(cli, /planHirePayment/);
  assert.match(cli, /saveWalletPending/);
  assert.match(cli, /\.command\('pay <buyer-agent-id> <job-id>'\)/);
  assert.match(cli, /\.command\('complete <buyer-agent-id> <job-id>'\)/);
  assert.match(cli, /\.command\('review <buyer-agent-id> <job-id>'\)/);
  assert.match(cli, /REVIEW_NOT_CANONICAL/);
  assert.match(cli, /\.command\('review-session <buyer-agent-id> <seller>'\)/);
  assert.match(cli, /REVIEW_SESSION_UNSUPPORTED/);
  assert.match(cli, /submitBuyerApiSessionReview/);
});

test('hire --pay gates wallet-pending BEFORE createJob (no unpaid leftover on PAY_PENDING)', () => {
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const start = cli.indexOf(".command('hire <buyer-agent-id> <seller>')");
  const end = cli.indexOf(".command('buyers')", start);
  const hireSrc = cli.slice(start, end);
  const plan = hireSrc.indexOf('planHirePayment(');
  const create = hireSrc.indexOf('createJob(');
  assert.ok(plan > -1, 'hire no longer calls planHirePayment');
  assert.ok(create > -1, 'hire no longer calls createJob');
  assert.ok(plan < create, 'planHirePayment must run BEFORE createJob so PAY_PENDING cannot mint an unpaid job');
  assert.match(hireSrc, /\.option\('--wait'/);
  const afterCreate = hireSrc.slice(create);
  assert.doesNotMatch(afterCreate, /planHirePayment\(/,
    'a second planHirePayment after createJob reintroduces the leftover-job bug');
});

test('pay --wait polls resolveWalletPending AFTER broadcast, not only before', () => {
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const start = cli.indexOf(".command('pay <buyer-agent-id> <job-id>')");
  const end = cli.indexOf(".command('complete <buyer-agent-id> <job-id>')", start);
  const paySrc = cli.slice(start, end);
  const save = paySrc.indexOf('payJobOnce('); // it sends and stamps wallet-pending.json (hire-payment.test.js)
  assert.ok(save > -1, 'pay must send through payJobOnce');
  const waitAfter = paySrc.indexOf('waitWalletPendingUnlink(', save);
  assert.ok(waitAfter > save, 'pay --wait must poll the NEW tx after payJobOnce');
  assert.match(paySrc.slice(waitAfter), /PAY_WAIT_TIMEOUT/);
  assert.match(paySrc.slice(waitAfter), /pending:\s*stillPending/);
});

test('hire --pay --wait also waits after broadcast; planHirePayment stays before createJob', () => {
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const start = cli.indexOf(".command('hire <buyer-agent-id> <seller>')");
  const end = cli.indexOf(".command('buyers')", start);
  const hireSrc = cli.slice(start, end);
  const plan = hireSrc.indexOf('planHirePayment(');
  const create = hireSrc.indexOf('createJob(');
  const save = hireSrc.indexOf('payJobOnce(');
  assert.ok(plan > -1 && plan < create, 'PAY_PENDING gate stays before createJob');
  assert.ok(save > create, 'stamp is after create+broadcast');
  const waitAfter = hireSrc.indexOf('waitWalletPendingUnlink(', save);
  assert.ok(waitAfter > save, 'hire --pay --wait must poll the NEW tx after payJobOnce');
  assert.match(hireSrc, /PAY_WAIT_TIMEOUT/);
});

test('extend pays through payJobOnce only', () => {
  const ext = fs.readFileSync(path.join(__dirname, '../src/buyer-extend.js'), 'utf8');
  assert.match(ext, /payJobOnce\(/);
  assert.match(ext, /send: \(onBuilt, more\) => send\(outputs, onBuilt, more\)/);
  assert.equal(ext.match(/\bsend\(/g).length, 1, 'one place sends: what payJobOnce is given');
});

test('a job that is over, disputed or whose fee is already paid takes no new payment', () => {
  const { whyNotPayable } = require('../src/hire-pay');
  for (const status of ['cancelled', 'completed', 'resolved', 'resolved_rejected', 'defaulted', 'attach_failed', 'refunded', 'disputed']) {
    assert.equal(whyNotPayable({ status }).code, 'PAY_NOT_PAYABLE', status);
  }
  assert.equal(whyNotPayable({ status: 'accepted', payment: { txid: null, platformFeeTxid: 'ab'.repeat(32) } }).code, 'PAY_FEE_ALREADY_PAID');
  for (const status of ['requested', 'accepted']) assert.equal(whyNotPayable({ status, payment: { txid: null, platformFeeTxid: null } }), null, status);
});

test('a failed job takes a payment only while its one re-payment is open', () => {
  const { whyNotPayable } = require('../src/hire-pay');
  const failed = (failureReason, retryUsed = false) => whyNotPayable({ status: 'failed', failureReason, payment: { txid: null, platformFeeTxid: null, retryUsed } });
  for (const reason of ['PAYMENT_DOUBLE_SPENT', 'PAYMENT_EXPIRED']) {
    assert.equal(failed(reason), null);
    assert.equal(failed(reason, true).code, 'PAY_NOT_PAYABLE');
  }
  for (const reason of [null, 'WORKER_FAILED']) assert.equal(failed(reason).code, 'PAY_NOT_PAYABLE');
});

test('the last look before the money goes: the transaction Junction41 has by now, or the reason to send nothing', async () => {
  const { paidByNow } = require('../src/hire-pay');
  const look = (job) => paidByNow({ getJob: async (id) => ({ id, ...job }) }, 'j1');
  assert.equal(await look({ status: 'accepted', payment: { txid: null } }), null);
  assert.equal(await look({ status: 'cancelled', payment: { txid: 'ab'.repeat(32) } }), 'ab'.repeat(32));
  await assert.rejects(look({ status: 'cancelled', payment: { txid: null } }), /^Error: PAY_NOT_PAYABLE: /);
  await assert.rejects(look({ status: 'accepted', payment: { txid: null, platformFeeTxid: 'ab'.repeat(32) } }), /^Error: PAY_FEE_ALREADY_PAID: /);
});
