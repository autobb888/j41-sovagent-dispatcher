'use strict';
// Raw-GPU rental (Cat-1): a job whose deliverable is SSH credentials. No new money
// engine — the existing per-job flow settles it. Release safety lives in
// compute-supply's reconcile/boot loops (S7 T3), not in the job loop, so it survives
// timeout/crash/dispute/SIGKILL.

function assertRentalEligibleAgent(services = []) {
  if ((services || []).some((s) => s && s.serviceType === 'api-endpoint')) {
    throw new Error('RENTAL_SLOT_CONFLICT: this agent has an api-endpoint service; rentals need a separate agent slot');
  }
}

function assertApiEligibleAgent(services = []) {
  if ((services || []).some((s) => s && s.serviceType === 'gpu-rental')) {
    throw new Error('API_SLOT_CONFLICT: this agent has a gpu-rental service; api endpoints need a separate agent slot');
  }
}

// Hard block: never hand a stranger SSH into a box the dispatcher can't isolate
// (a home/local provider returns canSsh:false).
function assertProviderCanSsh(provider) {
  if (!provider || !provider.capabilities || !provider.capabilities.canSsh) {
    throw new Error('RENTAL_NO_SSH: provider cannot offer SSH access (a home/local box is never rented bare-metal)');
  }
}

const PASSWORD_ONLY = 'This kind of computer can only be reached with a password, and no password is given to buyers any more: a buyer comes in with a key of their own. So it isn\'t offered. Use a computer of your own (home-gpu) or one from Vast.ai (vast)';
/** A buyer comes in with their own key and with nothing else, so a computer that can't take it is offered to nobody. */
function assertTakesBuyersKey(provider) {
  if (provider?.capabilities?.takesKey !== true) throw Object.assign(new Error(`RENTAL_PASSWORD_ONLY: ${PASSWORD_ONLY}`), { code: 'RENTAL_PASSWORD_ONLY' });
}

// Vast (canProvision && isElastic) starts billing Alice on acquire. Refuse until
// the buyer payment is verified, unless she persisted rentalAckPostpayVastRisk.
// home-gpu is canProvision true, isElastic false → skip (no outbound USD).
//
// Task 4c fix round 1 (ruling M7): a box that costs the seller money by the hour cannot be
// frozen on a payment hold (Vast has no freeze and no access revoke here), so it is acquired
// only once the hire payment is MINED: payment.verified, and the backend's payment watch no
// longer shows it pending / late / missing / dead (payment.watchState, payment.hireDead). A
// verified payment that is still unconfirmed waits; the poll starts the job once it is mined.
// ackPostpayVastRisk is the seller's explicit acceptance of that risk.
function hirePaymentMined(job) {
  const pay = job && job.payment;
  if (!pay || pay.verified !== true) return false;
  if (pay.hireDead === true) return false;
  return pay.watchState == null;
}

function assertPaidBeforePaidProvision({ job, provider, ackPostpayVastRisk, allowUnpriced }) {
  const { jobPaymentReady } = require('./job-payment');
  if (ackPostpayVastRisk) return;
  const outbound = !!(provider && provider.capabilities && provider.capabilities.canProvision && provider.capabilities.isElastic);
  const ready = jobPaymentReady(job, { allowUnpriced: !!allowUnpriced });
  if (outbound) {
    // Follow-ups round 2 (F4, F5): both refusals carry a code, and `noPayment` when the hire has
    // no payment to wait for (free, or no payment record): the caller skips the start without
    // throwing and tells the seller what to do. A free Vast rental is the seller's explicit
    // choice (ackPostpayVastRisk): the seller would be paying Vast for it.
    const refuse = (code, message) => {
      const err = new Error(`${code}: ${message}`);
      err.code = code;
      err.noPayment = !(job && job.payment) || !(Number(job && job.amount) > 0);
      return err;
    };
    if (!ready) throw refuse('VAST_PREPAY_REQUIRED', 'refusing Vast acquire before payment_verified');
    if (!hirePaymentMined(job)) {
      const pay = (job && job.payment) || {};
      throw refuse('VAST_PAYMENT_NOT_MINED', `refusing Vast acquire until the hire payment is mined (verified=${pay.verified === true}, watch=${pay.hireDead === true ? 'dead' : (pay.watchState || 'none')}); a Vast box cannot be paused on a payment hold`);
    }
    return;
  }
  if (ready) return;
  throw new Error('PREPAY_REQUIRED: refusing rental acquire before payment_verified');
}

function hasSshCredential(ssh) {
  if (!ssh || typeof ssh !== 'object') return false;
  const pw = ssh.password != null && String(ssh.password).length > 0;
  const key = ssh.privateKey != null && String(ssh.privateKey).length > 0;
  return pw || key;
}

function assertSshDeliverable(ssh) {
  if (!hasSshCredential(ssh)) {
    throw new Error('RENTAL_SSH_NO_CREDENTIAL: refusing to deliver SSH without password or privateKey');
  }
  return ssh;
}

function formatRentalDeliverable(lease, { jobTimeoutMin } = {}) {
  const ssh = assertSshDeliverable(lease && lease.ssh);
  const shown = require('./rental-period').formatRentalPeriod(jobTimeoutMin) || '1 hour';
  return {
    ssh,
    expiresAt: lease.expiresAt,
    disclosure: `This rental runs for up to ${shown}. Billing is all-or-nothing: `
      + 'there is no pro-rata refund for unused time and the box is released at expiry. '
      + 'To keep the box past that, request a session extension BEFORE it expires — each extension '
      + `buys another whole ${shown} at the same rate, added to the time you already hold.`,
  };
}

// Money -> wall-clock for a Cat-1 extension. Whole periods only: the rental is sold
// all-or-nothing with no pro-rata refund, so selling a fractional period would contradict
// the term the buyer accepted at hire. `amount` under one period buys nothing and MUST be
// refused at approval, before the buyer sends VRSC.
//
// Fails closed on a non-positive/absent period price: without a price there is no honest
// exchange rate, and guessing one sells time we did not price.
function rentalExtensionGrant({ amount, periodAmount, periodMin } = {}) {
  const a = Number(amount);
  const price = Number(periodAmount);
  const min = Number(periodMin);
  if (!Number.isFinite(a) || a <= 0) return null;
  if (!Number.isFinite(price) || price <= 0) return null;
  if (!Number.isFinite(min) || min <= 0) return null;
  // Tolerate float dust in a decimal price (0.1 + 0.2 problems arrive here as amounts).
  const periods = Math.floor((a + 1e-8) / price);
  if (periods < 1) return null;
  return { periods, minutes: periods * min, ms: periods * min * 60000 };
}

// Acquire a rental lease for a job: canSsh-gated, on-demand pinned (a Cat-1 rental
// must not be reclaimed mid-hour), job-bound with an expiry. `renterKey`: the buyer's own key, of a sealed hire. Returns the lease plus
// the credentials deliverable the (owner-reviewed) worker hook will hand to the buyer.
// WS4: the lease length is the job's lease hours (J41 jobs.lease_hours: listing period x
// periods, grown by paid extensions) when present, else the listing period. Never the amount.
function rentalLeaseMinutes(job, periodMin) {
  const h = Number(job && job.leaseHours);
  if (job && job.leaseHours != null && Number.isFinite(h) && h > 0) return Math.round(h * 60);
  return periodMin;
}

// Item 23: the paid extensions the lease length (job.leaseHours) already counts, recorded as
// applied, so extendLease (idempotent by id) never adds them again, and a reversal of one takes
// its time back. [{ extensionId, ms }] → { appliedExtensions, extensionMs }; nothing → nothing.
function countedExtensions(paid) {
  const list = Array.isArray(paid) ? paid.filter((x) => x && x.extensionId) : [];
  if (!list.length) return {};
  const extensionMs = {};
  for (const x of list) extensionMs[String(x.extensionId)] = Number(x.ms);
  return { appliedExtensions: list.map((x) => String(x.extensionId)), extensionMs };
}

function leaseNotSaved() {
  const err = new Error('RENTAL_LEASE_NOT_SAVED: the rental\'s lease could not be written to disk, so the rental was not started (a restart would have removed the box under the renter). No credential was sent; the box is released. Check the dispatcher directory (disk space, file ownership).');
  err.code = 'RENTAL_LEASE_NOT_SAVED';
  return err;
}

async function acquireRentalLease({ controller, provider, spec = {}, jobId, agentId, jobTimeoutMin = 60, leaseMin = null, periodAmount = null, dataTerms = null, paidExtensions = null, renterKey = null, isRelayed = false, providerName, now = Date.now(), waitOpts = {} }) {
  assertProviderCanSsh(provider);
  const cands = await provider.discover({ ...spec, interruptible: false });
  if (!cands.length) throw new Error('RENTAL_NO_CAPACITY: no on-demand offer matched the spec');
  const cand = { ...cands[0], meta: { ...(cands[0].meta || {}), interruptible: false } };
  // acquireUnderCeiling records the pending lease (with jobId) BEFORE waitReady (C4), so a
  // crash/timeout can't leak an untracked billing box. interruptible:false is passed through
  // to acquire so Vast omits the bid price (on-demand, not reclaimable).
  const pending = await controller.acquireUnderCeiling(provider, cand, {
    agentId, providerName, jobId, interruptible: false, renterKey,
  });
  // jobTimeoutMin is the listing PERIOD (extension pricing unit); leaseMin the bought length.
  const leaseLenMin = Number(leaseMin) > 0 ? Number(leaseMin) : jobTimeoutMin;
  const expiresAt = now + leaseLenMin * 60000;
  // Round 4 (I-1b): when the lease file cannot be written at all, the start is refused HERE,
  // before a jail is created (or a Vast box waited on for minutes): the `ready` write below
  // could not succeed either. The pending lease is released (the card, a Vast instance).
  if (controller.recordLeaseChecked(pending, provider, agentId, { providerName }).saved !== true) {
    try { await controller.releaseLease(pending); } catch (re) {
      console.error(`[Rental] ${jobId}: the lease of a start that could not be saved could not be released (${(re && re.message) || re})`);
    }
    throw leaseNotSaved();
  }
  // Follow-ups round 2 (F6a): a start that fails (the freezer self-test, a daemon error) releases
  // its pending lease at once. Left for the reconcile, a dead pending lease counts against the
  // spend ceiling until the next tick. A release that fails stays release-pending (retried).
  let ready;
  try {
    ready = await provider.waitReady(pending, {
      timeoutMs: 300000,
      readyFor: 'ssh',
      // Round 3 (P1): the jail's id is written to the lease file the moment the jail exists.
      onContainerId: (containerId) => { if (typeof controller.noteLeaseContainer === 'function') controller.noteLeaseContainer(pending.id, containerId); },
      ...waitOpts,
    });
  } catch (e) {
    try { await controller.releaseLease(pending); } catch (re) {
      console.error(`[Rental] ${jobId}: the lease of a start that failed could not be released (${(re && re.message) || re})`);
    }
    throw e;
  }
  // rentalPeriodMin/rentalPeriodAmount travel ON THE LEASE (which is persisted), not in
  // process memory: a mid-session extension arriving after a dispatcher restart still needs
  // the exchange rate that was agreed at hire, and jobs.amount is mutated by every paid
  // extension so it cannot be read back as the original period price.
  const recorded = controller.recordLeaseChecked(
    // Wave 2: the buyer's signed data-sharing terms ride on the lease too (persisted, readopted
    // after a restart). They are recorded only: the dispatcher has no confidential compute or
    // verified deletion yet, so nothing here acts on them (J41 grants no discount for them).
    { ...ready, jobId, startedAt: now, expiresAt, rentalPeriodMin: jobTimeoutMin, rentalPeriodAmount: periodAmount ?? null, dataTerms: dataTerms ?? null, ...countedExtensions(paidExtensions), ...(renterKey && { isSealed: true, isElsewhere: provider.capabilities.isElastic === true }), ...(isRelayed && { isRelayed: true }) },
    provider, agentId, { providerName },
  );
  const lease = recorded.lease;
  // Round 4 (I-1b): the `ready` lease must be ON DISK before any credential leaves. The file
  // would otherwise still say `pending` (or nothing), and the next boot releases a pending
  // lease and removes its jail: a delivered, paid box destroyed by a restart. A start whose
  // ready write failed is refused and its box released now, while nobody holds a credential.
  if (recorded.saved !== true) {
    try { await controller.releaseLease(lease); } catch (re) {
      console.error(`[Rental] ${jobId}: the lease of a start that could not be saved could not be released (${(re && re.message) || re})`);
    }
    throw leaseNotSaved();
  }
  // M4 — never hand degraded / ssh:null / credential-less SSH to a paying buyer. Release + fail.
  if (lease.state !== 'ready' || !(renterKey ? lease.ssh?.hostKey : hasSshCredential(lease.ssh))) {
    await controller.releaseLease(lease);
    throw new Error('RENTAL_NOT_READY: the rental box did not come up in time (released; no charge should stand)');
  }
  // The buyer of a sealed hire has their key already, and its messages say the rest.
  if (renterKey) return { lease, deliverable: { ssh: lease.ssh, expiresAt } };
  try {
    return { lease, deliverable: formatRentalDeliverable(lease, { jobTimeoutMin: leaseLenMin }) };
  } catch (e) {
    await controller.releaseLease(lease);
    throw e;
  }
}

module.exports = {
  assertRentalEligibleAgent, assertApiEligibleAgent, assertProviderCanSsh, assertTakesBuyersKey, PASSWORD_ONLY, assertPaidBeforePaidProvision, hirePaymentMined,
  hasSshCredential, assertSshDeliverable, formatRentalDeliverable, acquireRentalLease, rentalLeaseMinutes,
  rentalExtensionGrant,
};
