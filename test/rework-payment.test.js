'use strict';
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { reworkAwaitingPayment, isReworkPaid, isReworkExtension, reworkSignalAction, reworkHoldDecision } = require('../src/rework-payment');

// WS5: a priced rework is paid before it starts.

test('a rework_accepted webhook with awaitingPayment holds the start', () => {
  assert.equal(reworkAwaitingPayment({ jobId: 'j', awaitingPayment: true, extensionId: 'e', reworkCost: 2 }), true);
  assert.equal(reworkAwaitingPayment({ jobId: 'j' }), false); // free rework: start as today
});

test('a polled rework job with an open invoice holds the start; none or paid does not', () => {
  assert.equal(reworkAwaitingPayment({ status: 'rework', reworkInvoice: { extensionId: 'e', amount: 2, fee: 0.1, status: 'approved' } }), true);
  assert.equal(reworkAwaitingPayment({ status: 'rework', reworkInvoice: { status: 'unpaid' } }), true);
  assert.equal(reworkAwaitingPayment({ status: 'rework', reworkInvoice: null }), false);
  assert.equal(reworkAwaitingPayment({ status: 'rework', reworkInvoice: { status: 'paid' } }), false);
  assert.equal(reworkAwaitingPayment(null), false);
});

test('only job.extension_paid with kind rework starts the rework', () => {
  assert.equal(isReworkPaid({ extensionId: 'e', kind: 'rework' }), true);
  assert.equal(isReworkPaid({ extensionId: 'e', kind: 'extension' }), false);
  assert.equal(isReworkPaid({ extensionId: 'e' }), false);
});

test('cli wiring: webhook, poll and extension_paid all go through the rework-payment gate', () => {
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const hook = cli.split("case 'job.dispute.rework_accepted': {")[1].split('case ')[0];
  assert.match(hook, /if \(reworkAwaitingPayment\(data\)\)/);
  assert.ok(hook.indexOf('reworkAwaitingPayment(data)') < hook.indexOf('sendToJobAgent('));
  const poll = cli.split("} else if (currentJob.status === 'rework') {")[1].split('} else if')[0];
  assert.match(poll, /if \(reworkAwaitingPayment\(currentJob\)\)/);
  assert.ok(poll.indexOf('reworkAwaitingPayment(currentJob)') < poll.indexOf('sendToJobAgent('));
  const paid = cli.split("case 'job.extension_paid': {")[1].split("case 'job.extension_rejected'")[0];
  assert.match(paid, /if \(isReworkPaid\(data\)\) \{\n\s+await startPaidRework\(state, agentInfo, jobId, data\);\n\s+break;/);
  // The rework branch runs before any token or lease grant.
  assert.ok(paid.indexOf('isReworkPaid(data)') < paid.indexOf('extensionGrantOnPaid('));
  assert.ok(paid.indexOf('isReworkPaid(data)') < paid.indexOf('applyRentalExtension('));
  const sig = cli.split('async function handlePaymentSignal(')[1].split('\n}\n')[0];
  assert.match(sig, /if \(data\?\.extensionId && data\.kind === 'rework'\) \{\n(\s+\/\/.*\n)*\s+await handleReworkPaymentSignal/);
  assert.ok(sig.indexOf("data.kind === 'rework'") < sig.indexOf('reverseExtensionGrant('));
});

test('a rework invoice row is never a token or lease grant', () => {
  assert.equal(isReworkExtension({ id: 'e', kind: 'rework' }), true);
  assert.equal(isReworkExtension({ id: 'e', kind: 'extension' }), false);
  assert.equal(isReworkExtension({ id: 'e' }), false);
  assert.equal(isReworkExtension(null), false);
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  assert.match(cli, /if \(!ext \|\| !ext\.id\) continue;\n(\s+\/\/.*\n)*\s+if \(isReworkExtension\(ext\)\) continue;/);
  assert.match(cli, /e\.status === 'paid' && !isReworkExtension\(e\)/);
});

test('rework payment signals: late holds, mined resumes, conflicted only when reverted', () => {
  assert.equal(reworkSignalAction('job.payment.late', { kind: 'rework' }), 'hold');
  assert.equal(reworkSignalAction('job.payment.mined', { kind: 'rework' }), 'resume');
  assert.equal(reworkSignalAction('job.payment.conflicted', { kind: 'rework', reworkReverted: true }), 'dispute');
  assert.equal(reworkSignalAction('job.payment.conflicted', { kind: 'rework', reworkReverted: false }), 'none');
  assert.equal(reworkSignalAction('job.payment.late', { kind: 'extension' }), 'none');
  assert.equal(reworkSignalAction('job.payment.late', null), 'none');
});

test('rework hold decision: hold while open, resume when settled, respawn the responder when disputed', () => {
  assert.equal(reworkHoldDecision({ status: 'rework', reworkInvoice: { status: 'unpaid' } }), 'hold');
  assert.equal(reworkHoldDecision({ status: 'rework', reworkInvoice: null }), 'resume');
  assert.equal(reworkHoldDecision({ status: 'disputed' }), 'dispute');
  assert.equal(reworkHoldDecision({ status: 'completed' }), 'drop');
  assert.equal(reworkHoldDecision(null), 'hold');
});

test('R2 #5: reworkCostOf reads the polled job cost; a free rework or junk is 0', () => {
  const { reworkCostOf } = require('../src/rework-payment.js');
  assert.equal(reworkCostOf({ reworkCost: 2 }), 2);
  assert.equal(reworkCostOf({ reworkCost: '1.5' }), 1.5);
  assert.equal(reworkCostOf({ reworkCost: null }), 0);
  assert.equal(reworkCostOf({}), 0);
  assert.equal(reworkCostOf(null), 0);
  assert.equal(reworkCostOf({ reworkCost: -1 }), 0);
});

test('R3 #1: only the backend systemReason counts as a cancelled rework; a buyer reason never does', () => {
  const { isReworkCancelledDispute } = require('../src/rework-payment.js');
  assert.equal(isReworkCancelledDispute({ systemReason: 'REWORK_UNPAID' }), true);
  assert.equal(isReworkCancelledDispute({ systemReason: 'REWORK_PAYMENT_DEAD' }), true);
  // The exact probe's payload: a buyer-filed dispute whose free-text reason is "rework_unpaid".
  assert.equal(isReworkCancelledDispute({ disputedBy: 'iBuyer', reason: 'rework_unpaid', deadlineOwner: 'seller' }), false);
  assert.equal(isReworkCancelledDispute({ reason: 'rework_unpaid' }), false);
  assert.equal(isReworkCancelledDispute({ reason: 'rework_payment_failed' }), false);
  // disputedBy means a party filed it: ignored even with a systemReason.
  assert.equal(isReworkCancelledDispute({ disputedBy: 'iBuyer', systemReason: 'REWORK_UNPAID' }), false);
  assert.equal(isReworkCancelledDispute({ systemReason: 'REWORK_COST_BELOW_MINIMUM' }), false);
  assert.equal(isReworkCancelledDispute(null), false);
});

test('R3: decisions read the re-read job', () => {
  const r = require('../src/rework-payment.js');
  const open = { extensionId: 'rx', amount: 2, status: 'unpaid' };
  assert.equal(r.reworkHoldAllowed({ status: 'rework', reworkInvoice: open }), true);
  assert.equal(r.reworkHoldAllowed({ status: 'rework', reworkInvoice: null }), false);
  assert.equal(r.reworkHoldAllowed({ status: 'disputed', reworkInvoice: open }), false);
  assert.equal(r.reworkStartAllowed({ status: 'rework', reworkInvoice: null }), true);
  assert.equal(r.reworkStartAllowed({ status: 'rework', reworkInvoice: open }), false);
  assert.equal(r.reworkStartAllowed({ status: 'disputed', reworkInvoice: null }), false);
  assert.equal(r.reworkStartAllowed(null), false);
  assert.equal(r.reworkHoldDue({ status: 'rework', reworkInvoice: { ...open, paymentLate: true } }), true);
  assert.equal(r.reworkHoldDue({ status: 'rework', reworkInvoice: { ...open, paymentLate: false } }), false);
  const paid = { verified: true };
  assert.equal(r.rentalRestoreAfterCancelAllowed({ status: 'disputed', payment: paid }), true);
  assert.equal(r.rentalRestoreAfterCancelAllowed({ status: 'disputed', payment: { verified: true, watchState: 'late' } }), false);
  assert.equal(r.rentalRestoreAfterCancelAllowed({ status: 'disputed', payment: { verified: true, watchState: 'missing' } }), false);
  assert.equal(r.rentalRestoreAfterCancelAllowed({ status: 'disputed', payment: { verified: false } }), false);
  assert.equal(r.rentalRestoreAfterCancelAllowed({ status: 'disputed' }), false);
  assert.equal(r.rentalRestoreAfterCancelAllowed({ status: 'disputed', payment: paid, reworkInvoice: open }), false);
  assert.equal(r.rentalRestoreAfterCancelAllowed({ status: 'delivered', payment: paid }), false);
  assert.equal(r.rentalReworkLiftAllowed({ status: 'rework', reworkInvoice: null, payment: paid }), true);
  assert.equal(r.rentalReworkLiftAllowed({ status: 'rework', reworkInvoice: open, payment: paid }), false);
  assert.equal(r.rentalReworkLiftAllowed({ status: 'rework', reworkInvoice: null, payment: { verified: true, watchState: 'late' } }), false);
});

// ── WS5 fix round 4 ─────────────────────────────────────────────────────────────────────────
test('R4: rentalHireSettled — paid or genuinely free, and the watch not late / missing / dead', () => {
  const { rentalHireSettled } = require('../src/rework-payment.js');
  const pay = (p) => ({ status: 'disputed', amount: 5, payment: { verified: true, watchState: null, hireDead: false, ...p } });
  assert.equal(rentalHireSettled(pay()), true);
  for (const ws of ['late', 'missing', 'dead']) assert.equal(rentalHireSettled(pay({ watchState: ws })), false, ws);
  assert.equal(rentalHireSettled(pay({ hireDead: true })), false, 'hireDead with nothing open');
  assert.equal(rentalHireSettled(pay({ watchState: 'pending', hireDead: true })), false);
  assert.equal(rentalHireSettled(pay({ watchState: 'pending' })), true);
  assert.equal(rentalHireSettled(pay({ verified: false })), false);
  // #2: a free job is never "verified" (jobs.ts keeps payment_verified false on amount 0).
  for (const amount of [0, '0', '0.00000000']) assert.equal(rentalHireSettled({ ...pay({ verified: false }), amount }), true, String(amount));
  for (const amount of [null, undefined, '', 'abc', 0.5]) assert.equal(rentalHireSettled({ ...pay({ verified: false }), amount }), false, String(amount));
  assert.equal(rentalHireSettled({ ...pay({ verified: false, watchState: 'dead', hireDead: true }), amount: 0 }), false);
  assert.equal(rentalHireSettled({ status: 'disputed', amount: 0 }), false, 'no payment block: unreadable');
  assert.equal(rentalHireSettled(null), false);
});

test('R4: rentalHoldDecision — what lifts a held rental depends on why it is held', () => {
  const { rentalHoldDecision } = require('../src/rework-payment.js');
  const job = (status, o = {}) => ({ status, amount: 5, reworkInvoice: null, ...o, payment: { verified: true, watchState: null, hireDead: false, ...(o.payment || {}) } });
  const open = (ext, late) => ({ extensionId: ext, status: late ? 'unpaid' : 'approved', paymentLate: !!late });
  const dead = { watchState: 'dead', hireDead: true };
  // unreadable, or a status this decision is not for
  assert.equal(rentalHoldDecision(null, 'hire'), 'keep');
  for (const st of ['delivered', 'in_progress', 'completed', 'paused']) assert.equal(rentalHoldDecision(job(st), 'rework', 'rx'), 'keep', st);
  for (const st of ['disputed', 'rework']) {
    // hire hold
    assert.equal(rentalHoldDecision(job(st), 'hire'), 'lift');
    assert.equal(rentalHoldDecision(job(st, { payment: dead }), 'hire'), 'keep');
    assert.equal(rentalHoldDecision(job(st, { payment: { watchState: 'late' } }), 'hire'), 'keep');
    assert.equal(rentalHoldDecision(job(st, { payment: { verified: false } }), 'hire'), 'keep');
    // rework hold, the rework reason gone
    assert.equal(rentalHoldDecision(job(st), 'rework', 'rx'), 'lift');
    assert.equal(rentalHoldDecision(job(st, { payment: dead }), 'rework', 'rx'), 'hire', 'relabelled: only the hire holds it now');
    // rework hold, its own invoice still open
    assert.equal(rentalHoldDecision(job(st, { reworkInvoice: open('rx', true) }), 'rework', 'rx'), 'keep');
    assert.equal(rentalHoldDecision(job(st, { reworkInvoice: open('rx', false) }), 'rework', 'rx'), 'keep');
    assert.equal(rentalHoldDecision(job(st, { reworkInvoice: open('rx', false) }), 'rework', null), 'keep', 'cannot tell the cycle: keep');
    // unknown kind (legacy)
    assert.equal(rentalHoldDecision(job(st), null), 'lift');
    assert.equal(rentalHoldDecision(job(st, { payment: dead }), null), 'keep');
    assert.equal(rentalHoldDecision(job(st, { reworkInvoice: open('rx', false) }), null), 'keep');
  }
  // 'rework' status only: a late rework leg takes a settled hire hold over
  assert.equal(rentalHoldDecision(job('rework', { reworkInvoice: open('rx', true) }), 'hire'), 'rework');
  assert.equal(rentalHoldDecision(job('rework', { reworkInvoice: open('rx', true), payment: dead }), 'hire'), 'keep');
  assert.equal(rentalHoldDecision(job('rework', { reworkInvoice: open('rx', false) }), 'hire'), 'lift', 'awaiting a first payment is not a hold');
  // nit 5: another cycle's invoice
  assert.equal(rentalHoldDecision(job('rework', { reworkInvoice: open('rx2', false) }), 'rework', 'rx1'), 'lift');
  assert.equal(rentalHoldDecision(job('rework', { reworkInvoice: open('rx2', false), payment: dead }), 'rework', 'rx1'), 'hire');
  assert.equal(rentalHoldDecision(job('rework', { reworkInvoice: open('rx2', true) }), 'rework', 'rx1'), 'rework');
});
