'use strict';
// Cat-1 gpu-rental worker. A sealed hire (`renterKey`) starts the computer with its buyer's own key, and says itself how to reach it
// (accessOf, sealed-hires/computer-way.js). A hire from before all of them were sealed gets its SSH login via
// POST /v1/jobs/:id/rental-secret, and a notice with NO host/password.
// Never calls startJob / startJobContainer / startJobLocal / JOB_IMAGE.
const { acquireRentalLease, assertPaidBeforePaidProvision, rentalExtensionGrant, rentalLeaseMinutes } = require('./rental-job');
const { deliverSealed } = require('./rental-delivery');
const { endDelivered } = require('./rental-end');
const { classifyJobPayment } = require('./payment-signal');

function isGpuRentalJob(job, services = []) {
  if (job && job.serviceType === 'gpu-rental') return true;
  if (!job || !job.serviceId) return false;
  const svc = (services || []).find((s) => s && (s.id === job.serviceId || s.serviceId === job.serviceId));
  return !!(svc && svc.serviceType === 'gpu-rental');
}

function isApiEndpointJob(job, services = []) {
  if (job && (job.serviceType === 'api-endpoint' || job.kind === 'model')) return true;
  if (!job || !job.serviceId) {
    return (services || []).some((s) => s && s.serviceType === 'api-endpoint');
  }
  const svc = (services || []).find((s) => s && (s.id === job.serviceId || s.serviceId === job.serviceId));
  return !!(svc && svc.serviceType === 'api-endpoint');
}

function servicesForAgent(state, agentInfo, loadAgentConfigFn) {
  const id = agentInfo && agentInfo.id;
  const cap = state && state.capabilities && typeof state.capabilities.get === 'function' && id
    ? state.capabilities.get(id)
    : null;
  if (cap && Array.isArray(cap.services) && cap.services.length) return cap.services;
  if (typeof loadAgentConfigFn === 'function' && id) {
    try {
      const { slotServicesFromAgentConfig } = require('./rental-setup');
      return slotServicesFromAgentConfig(loadAgentConfigFn(id)) || [];
    } catch {
      return [];
    }
  }
  return [];
}

function agentIsRentalSlot(services = []) {
  const list = services || [];
  return list.some((s) => s && s.serviceType === 'gpu-rental')
    && !list.some((s) => s && s.serviceType && s.serviceType !== 'gpu-rental');
}

function resolveRentalProvider(cfg, agentId) {
  const { providerCfgForAgent } = require('./rental-setup');
  const { createProvider } = require('./providers');
  const found = providerCfgForAgent(cfg, agentId);
  if (!found) throw new Error('RENTAL_NO_PROVIDER: declare [compute.providers.*] with agent_id=' + agentId);
  const [name, pcfg] = found;
  const provider = createProvider(pcfg.type, { id: name, ...pcfg });
  return { providerName: name, pcfg, provider };
}

async function ensureComputeController(state, cfg) {
  if (state && state.computeSupply) return state.computeSupply;
  if (state && state.proxyContext && state.proxyContext.computeSupply) {
    state.computeSupply = state.proxyContext.computeSupply;
    return state.computeSupply;
  }
  const { getCurrentController, maybeStartComputeSupply } = require('./compute-supply');
  const cur = getCurrentController();
  if (cur) {
    if (state) state.computeSupply = cur;
    return cur;
  }
  const agentConfigs = (state && state.proxyContext && state.proxyContext.agentConfigs) || new Map();
  const ctrl = await maybeStartComputeSupply({ cfg, agentConfigs });
  if (!ctrl) throw new Error('RENTAL_NO_CONTROLLER: [compute] enabled=true is required for gpu-rental');
  if (state) {
    state.computeSupply = ctrl;
    if (state.proxyContext) state.proxyContext.computeSupply = ctrl;
  }
  return ctrl;
}

/**
 * Is this computer reached through Junction41's relay? One elsewhere has an address of its own. One that was given to its buyer through the relay stays there: `isOn` is what
 * Junction41 said at the last start, and that can have been in a moment in which nobody answered.
 */
const isRelayed = (isOn, lease) => Boolean(isOn || lease?.isRelayed) && !(lease?.isSealed && lease.isElsewhere);

/** May its buyer come in now? Not once the time is over or the computer is being taken back, and not while a payment holds it. */
function mayComeIn(ctrl, active, jobId) {
  const lease = findRentalLease(ctrl, active, jobId);
  return !active._stopping && !active.paymentHoldAt && !rentalLeaseGoneOrExpired(lease) && lease.state !== 'release-pending';
}

/**
 * The buyer hears how to reach the computer now: by Junction41, which keeps the login for them, or, in a sealed hire, by the hire itself, which looks at it anew
 * (accessOf) and writes a message where it is another way than it told them.
 */
async function giveAccess({ state, jobId, active, lease, client, deliverable }) {
  if (!lease.isSealed) { await require('./rental-delivery').postRentalSecret(client, jobId, deliverable); return; }
  active.isAccessNew = true;
  state.sealedHires?.of(active.agentInfo)?.seller.heard(jobId);
}

/**
 * What the buyer of a sealed hire has to know of their computer now, or null: it is gone, or held for a payment. The host key is read out of it each time, and
 * where it can't be, this throws: a buyer isn't sent to a computer that they can't tell from another one.
 */
async function accessOf(state, jobId) {
  const active = state.active.get(jobId);
  const ctrl = resolveComputeController(state);
  const lease = findRentalLease(ctrl, active, jobId);
  if (!active?.isSealed || active.paymentHoldAt || rentalLeaseGoneOrExpired(lease)) return null;
  const { host, port, user } = lease.ssh;
  return { at: isRelayed(state.outboundSshV1, lease) ? 'relay' : { host, port: Number(port) }, hostKey: await ctrl.hostKeyOf(lease), user };
}

/** Where it is reached, for a line of the log. A sealed hire says that to its buyer and to nobody else. */
const placeOf = (lease, ssh) => (lease?.isSealed || !ssh ? '' : ` at ${ssh.host}:${ssh.port}`);

async function startRentalJob(opts) {
  const {
    state, job, agentInfo, controller, provider, spec = {}, now = Date.now(), renterKey = null,
    client, signDeliver, signer, providerName, ackPostpayVastRisk, jobTimeoutMin, periodPrice, isSeen,
    startJobContainer: _startJobContainer,
  } = opts || {};
  // Injected in tests only to prove it is not called. Never invoke.
  void _startJobContainer;
  const calledAt = Date.now();
  const sinceCall = () => now + Date.now() - calledAt; // on the clock of `now`

  if (!controller) throw new Error('RENTAL_NO_CONTROLLER');
  if (!provider) throw new Error('RENTAL_NO_PROVIDER');
  if (!client) throw new Error('RENTAL_NO_CLIENT');
  if (!job || !job.id) throw new Error('RENTAL_NO_JOB');
  if (!agentInfo || !agentInfo.id) throw new Error('RENTAL_NO_AGENT');

  assertPaidBeforePaidProvision({ job, provider, ackPostpayVastRisk });

  // The listing period, in minutes, passed by startRentalJobWired. That caller reads the
  // GPU card (turnaround "4 hours") and the saved rentalPeriodMin. It does not read the
  // labour job timeout. A missing value here is only the direct-call default of 60.
  const periodMin = Number(jobTimeoutMin) > 0 ? Number(jobTimeoutMin) : 60;
  // The period price for mid-session extensions: the LISTED period price (D2). It used to be
  // the job amount, so a hire that paid 1 sat made every extension buy price/1sat periods.
  // Wave 2: a hire may now pay the data-sharing discounted floor, so the paid amount is not the
  // period price either. Order: the listing read at start, then the job's agreed list price
  // (job.pricing.servicePrice, where J41 says that it is in the job's currency). There is no fallback to the job amount: with neither known the
  // lease carries no price, and rentalExtensionGrant then sells no extension (it fails closed
  // without one). The lease length never comes from the amount: it is the listed period
  // (periodMin) in full.
  const listedPeriod = Number(periodPrice);
  const periodAmount = Number.isFinite(listedPeriod) && listedPeriod > 0
    ? listedPeriod
    : require('./listing-price').agreedPriceOf(job);
  const dataTerms = job.dataTerms && typeof job.dataTerms === 'object' ? { ...job.dataTerms } : null;
  // Item 23: the paid extensions the lease hours already count start on the lease as applied.
  const counted = await paidExtensionsInLeaseHours({ client, job, periodAmount, periodMin, isSeen });
  let { lease, deliverable } = await acquireRentalLease({
    controller,
    provider,
    spec,
    jobId: job.id,
    agentId: agentInfo.id,
    jobTimeoutMin: periodMin,
    leaseMin: rentalLeaseMinutes({ ...job, leaseHours: counted.leaseHours }, periodMin),
    periodAmount,
    dataTerms,
    paidExtensions: counted.paid,
    renterKey,
    providerName,
    now,
    isRelayed: Boolean(opts.outboundSshV1),
  });
  try {
    require('./config').persistRentalSshSecret(job.id, deliverable && deliverable.ssh); // in a sealed hire there is none
  } catch { /* restart re-seal is best-effort */ }

  try {
    if (typeof client.confirmWorkerAttached === 'function') {
      await client.confirmWorkerAttached(job.id);
    }
  } catch (e) {
    console.warn(`[Rental] confirmWorkerAttached failed for ${job.id}: ${e && e.message}`);
  }

  const rec = {
    kind: 'gpu-rental',
    leaseId: lease.id,
    agentId: agentInfo.id,
    agentInfo,
    agentInfoId: agentInfo.id,
    startedAt: now,
    rentalPeriodMin: periodMin,
    rentalPeriodAmount: periodAmount,
    dataTerms,
    jobAmount: job.amount || null,
    buyerPayAddress: job.buyerPayAddress || (job.buyer && job.buyer.payAddress) || null,
    buyerVerusId: job.buyerVerusId || (job.buyer && job.buyer.verusId) || null,
    currency: job.currency || null,
    edge: null,
    ...(renterKey && { isSealed: true }),
  };
  let edge = null;
  if (isRelayed(opts.outboundSshV1, lease)) {
    try {
      const attached = await attachRentalOutbound({
        client,
        jobId: job.id,
        deliverable,
        lease,
        give: (its) => giveAccess({ state, jobId: job.id, active: rec, lease, client, deliverable: its }),
        isOn: () => mayComeIn(controller, rec, job.id),
        signMessage: opts.signMessage,
        attachEdge: opts.attachEdge,
        connect: opts.connect,
      });
      edge = attached.edge;
      deliverable = attached.deliverable;
    } catch (e) {
      try { await controller.releaseLease(lease); } catch (relErr) {
        console.error(`[Rental] release after edge attach failure: ${relErr && relErr.message}`);
      }
      throw e;
    }
  }

  try {
    if (renterKey) require('./ssh-host').assertPublicSshHost(deliverable.ssh.host); // its hire delivers it, and says when (noteDelivered)
    else {
      deliverable = { ...deliverable, expiresAt: endDelivered(lease, sinceCall()).expiresAt };
      await deliverSealed({ client, signDeliver, signer, job, deliverable });
      controller.noteDelivered?.(lease.id, sinceCall());
    }
  } catch (e) {
    try { await controller.releaseLease(lease); } catch (relErr) {
      console.error(`[Rental] release after deliver failure: ${relErr && relErr.message}`);
    }
    if (edge) {
      try { require('./compute-edge').dropEdgeSockets(edge); } catch { /* ignore */ }
    }
    throw e;
  }

  rec.edge = edge;
  state.active.set(job.id, rec);
  if (Array.isArray(state.available)) {
    state.available = state.available.filter((a) => a.id !== agentInfo.id);
  }
  if (state.seen && typeof state.seen.set === 'function') {
    state.seen.set(job.id, now);
  }
  try { require('./config').persistActiveJobs(state.active); } catch { /* crash-recovery best-effort */ }
  state.emitEvent?.('job.started', { jobId: job.id, agentId: agentInfo.id, kind: 'gpu-rental', leaseId: lease.id, ...(renterKey && { sealed: true }) });
  if (renterKey) await giveAccess({ state, jobId: job.id, active: rec, lease });
  return { lease, deliverable };
}

/**
 * Item 23 (Task 4c review, probe DC): the paid extensions a rental's lease hours already count.
 *
 * The lease length is job.leaseHours (J41 jobs.lease_hours), which the platform grows in the
 * same write that marks an extension paid. A lease (re)created from it already holds that time,
 * but it used to start with no appliedExtensions, so after a restart of a rental whose extension
 * was paid (a payment-queued restart, a re-created lease) the poll fallback and the R3b expiry
 * check each added that extension again: free time for the renter, lost by the seller. Labour
 * jobs solved the same problem with paidAtSpawn.
 *
 * Read the extension list, then the job: if the job's hours are still the hours the list is
 * compared with, the paid extensions in that list are exactly the ones those hours count (an
 * extension paid in between would have moved them). If they moved, read both again against the
 * newer hours, and use those hours and that list together. Three tries.
 *
 * Returns { leaseHours, paid: [{ extensionId, ms }] }. When the list cannot be read, or the hours
 * never settle, the lease starts from job.leaseHours with nothing recorded as applied (as before
 * this fix) and that is said: a paid extension may then be added to it a second time. A job with
 * no lease hours is leased for the listed period, which counts no extension: nothing is read.
 * `isSeen(ext)`: has its payment been seen? Without that its time comes off, and the poll adds it once it has.
 */
async function paidExtensionsInLeaseHours({ client, job, periodAmount, periodMin, isSeen = async () => true }) {
  const asBefore = { leaseHours: job && job.leaseHours, paid: [] };
  const hours = (h) => (h != null && Number.isFinite(Number(h)) && Number(h) > 0 ? Number(h) : null);
  let base = hours(job && job.leaseHours);
  if (base == null) return asBefore;
  const id8 = String(job.id).substring(0, 8);
  const said = (why) => console.warn(`[Rental] ${job.id}: the paid extensions its ${job.leaseHours} lease hours already count ${why}; the lease starts without them recorded, so the poll or the expiry check may add one of them a second time (job ${id8})`);
  if (!client || typeof client.getExtensions !== 'function' || typeof client.getJob !== 'function') {
    said('could not be read (this client has no extension list)');
    return asBefore;
  }
  const { isReworkExtension } = require('./rework-payment');
  for (let i = 0; i < 3; i++) {
    let list;
    let fresh;
    try {
      list = await client.getExtensions(job.id);
      fresh = await client.getJob(job.id);
    } catch (e) {
      said(`could not be read (${(e && e.message) || e})`);
      return asBefore;
    }
    if (!Array.isArray(list)) { said('could not be read (the platform did not answer with a list)'); return asBefore; }
    const now = hours(fresh && fresh.leaseHours);
    if (now == null) { said('could not be read (the job read back has no lease hours)'); return asBefore; }
    if (now === base) {
      const paid = [];
      let unseenMs = 0;
      for (const ext of list) {
        if (!ext || !ext.id || ext.status !== 'paid' || isReworkExtension(ext)) continue;
        // (one that buys no whole period was never lease time: no path adds it, so none is recorded)
        const grant = rentalExtensionGrant({ amount: ext.amount, periodAmount, periodMin });
        if (!grant) continue;
        if (await isSeen(ext)) paid.push({ extensionId: String(ext.id), ms: grant.ms }); else unseenMs += grant.ms;
      }
      return { leaseHours: base - unseenMs / 3_600_000, paid };
    }
    base = now; // an extension was paid (or reversed) meanwhile: read again against the new hours
  }
  said('could not be settled (the job\'s lease hours kept moving while they were read)');
  return asBefore;
}

/**
 * Should this rental extension be approved? Pure — no I/O.
 *
 * A rental extension is NOT a labour extension: CPU load and free RAM say nothing about
 * whether a leased box can be held for another hour, so the capacity gate that guards
 * labour jobs is meaningless here and would reject a perfectly extendable rental on a
 * busy host. What matters is (a) the box is still live and (b) the money buys at least
 * one whole period at the rate agreed at hire.
 *
 * Refusing BEFORE payment is the point: approval is what generates the buyer's invoice, so
 * an amount that buys nothing must be rejected here rather than discovered after the VRSC
 * has moved.
 */
function decideRentalExtension({ lease, amount, now = Date.now() } = {}) {
  if (!lease) return { approve: false, reason: 'no rental lease for this job' };
  if (lease.state === 'released' || lease.state === 'release-pending') {
    return { approve: false, reason: 'the rental box has been released' };
  }
  const expiresAt = Number(lease.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    return { approve: false, reason: 'the rental has already expired' };
  }
  const grant = rentalExtensionGrant({
    amount,
    periodAmount: lease.rentalPeriodAmount,
    periodMin: lease.rentalPeriodMin,
  });
  if (!grant) {
    const price = Number(lease.rentalPeriodAmount);
    return {
      approve: false,
      reason: Number.isFinite(price) && price > 0
        ? `an extension must buy at least one whole period (${price} minimum)`
        : 'this rental has no period price recorded, so extra time cannot be priced',
    };
  }
  return { approve: true, grant };
}

/**
 * Apply a PAID rental extension: push the lease expiry out by the time bought.
 *
 * Idempotent by extensionId (see compute-supply.extendLease) — the webhook and the poll
 * fallback both deliver the same paid extension, deliberately, so that a missed webhook
 * cannot cost the buyer a box they paid to keep.
 * `isPaid`: Junction41 says that this payment came in time, so it counts also once the time is over, as long as the box is here.
 */
function applyRentalExtension({ state, jobId, extensionId, amount, now = Date.now(), isPaid = false } = {}) {
  const ctrl = resolveComputeController(state);
  if (!ctrl || typeof ctrl.extendLease !== 'function') {
    return { extended: false, reason: 'no compute controller' };
  }
  const active = state && state.active && state.active.get(jobId);
  const lease = findRentalLease(ctrl, active, jobId);
  const decision = decideRentalExtension({ lease, amount, now: isPaid ? 0 : now });
  if (!decision.approve) return { extended: false, reason: decision.reason };
  const before = Number(lease.expiresAt);
  const next = ctrl.extendLease(lease.id, decision.grant.ms, extensionId, now, { allowExpired: isPaid });
  if (!next) return { extended: false, reason: 'the lease could not be extended (gone or expired)' };
  // `changed` separates a real grant from the idempotent re-delivery of one already applied,
  // so the poll fallback can re-check every sweep without re-announcing the same hour.
  return {
    extended: true,
    changed: Number(next.expiresAt) !== before,
    leaseId: lease.id,
    minutes: decision.grant.minutes,
    periods: decision.grant.periods,
    expiresAt: next.expiresAt,
  };
}

/** Has this extension moved the end of the lease already? */
function isRentalExtensionApplied({ state, jobId, extensionId }) {
  const lease = findRentalLease(resolveComputeController(state), state.active?.get(jobId), jobId);
  return Boolean(lease?.appliedExtensions?.includes(String(extensionId)));
}

/**
 * Payment integrity 3.6: take back a rental extension the backend reversed. Returns
 * { reverted, expiresAt } or { reverted: false, reason }.
 */
function revertRentalExtension({ state, jobId, extensionId } = {}) {
  const ctrl = resolveComputeController(state);
  if (!ctrl || typeof ctrl.revertLeaseExtension !== 'function') return { reverted: false, reason: 'no compute controller' };
  const active = state && state.active && state.active.get(jobId);
  const lease = findRentalLease(ctrl, active, jobId);
  if (!lease) return { reverted: false, reason: 'no rental lease for this job' };
  const next = ctrl.revertLeaseExtension(lease.id, extensionId);
  if (!next) return { reverted: false, reason: 'extension not applied' };
  if (active?.isSealed) state.sealedHires?.of(active.agentInfo)?.seller.heard(jobId); // it writes down the end that is true now
  return { reverted: true, leaseId: lease.id, expiresAt: next.expiresAt };
}

/**
 * Payment integrity 3.6: a payment hold on a rental. Revoke the buyer's reachability and
 * freeze the lease clock; the box, its work and the stored secret are kept so a lift can
 * re-post the same credentials. Edge rentals lose their edge sockets (which also stops the
 * auto-reattach). A rental reached directly (no edge) has access revoked on the box by its
 * provider; a provider that cannot do that is logged loudly. The hold time is persisted on
 * the lease so it survives a restart.
 */
async function holdRentalForPayment(state, jobId, now = Date.now(), why = {}) {
  const active = state && state.active && state.active.get(jobId);
  if (!active || active.kind !== 'gpu-rental') return false;
  if (active.paymentHoldAt) {
    // Task 4c: already held. A hold signal that lands while a lift is unpausing the box tells
    // that lift to stop (it re-freezes and stays held).
    if (active._lifting) active._holdAgain = { kind: why && why.kind === 'rework' ? 'rework' : 'hire', ext: (why && why.ext) || null };
    return false;
  }
  active.paymentHoldAt = now;
  // WS5 fix round 4 (#1b): why it is held ('hire' unless told 'rework'), and for a rework hold
  // the invoice it is for. Persisted on the lease with the hold.
  active.paymentHoldKind = why && why.kind === 'rework' ? 'rework' : 'hire';
  active.paymentHoldExt = active.paymentHoldKind === 'rework' && why.ext ? String(why.ext) : null;
  // Task 4b item 5: a hold records only what THIS hold does. A flag left from an earlier hold
  // (a lift whose edge re-attach failed keeps paymentHoldEdge true) must not carry into it.
  active.paymentHoldEdge = false;
  active.paymentHoldAccessRevoked = false;
  const ctrl = resolveComputeController(state);
  const lease = findRentalLease(ctrl, active, jobId);
  // Task 4b item 6: what the hold is ABOUT to revoke is persisted before it is revoked, so a
  // crash between the revoke and a later persist cannot leave a lease that says "nothing was
  // revoked" over a box whose access is gone (its lift would never restore it). Claiming a
  // revoke that did not happen is safe: the lift's restore is idempotent, and a restart
  // re-suspends a held lease (adoptLiveRentals).
  const persistHold = () => {
    if (lease && ctrl && typeof ctrl.setLeasePaymentHold === 'function') {
      ctrl.setLeasePaymentHold(lease.id, now, {
        paymentHoldEdge: !!active.paymentHoldEdge,
        paymentHoldAccessRevoked: !!active.paymentHoldAccessRevoked,
        paymentHoldKind: active.paymentHoldKind,
        paymentHoldExt: active.paymentHoldExt,
      });
    }
  };
  if (active.edge) {
    active.paymentHoldEdge = true;
    persistHold();
    try { require('./compute-edge').dropEdgeSockets(active.edge); } catch { /* ignore */ }
    active.edge = null;
  } else {
    active.paymentHoldAccessRevoked = true;
    persistHold();
    let r = { ok: false, reason: 'no lease' };
    try {
      if (lease && ctrl && typeof ctrl.suspendLeaseAccess === 'function') r = await ctrl.suspendLeaseAccess(lease);
      else r = { ok: false, reason: 'no compute controller' };
    } catch (e) { r = { ok: false, reason: (e && e.message) || String(e) }; }
    // Fix round 1 (I1): the hold was lifted while its revoke was in flight. The lift's restore
    // ran first and this revoke's key-empty write landed after it: a PAID renter with an empty
    // authorized_keys and nothing owed. Owe the restore again (on the lease, so it survives a
    // restart) and let the poll give the keys back. Never re-persist the finished hold.
    if (!active.paymentHoldAt) {
      if (state.active.get(jobId) === active) oweRestoreAfterLiftedRevoke(ctrl, lease, active, r, now, jobId);
      return true;
    }
    if (!r.ok && r.attempted) {
      // Task 4c item 8: the key write failed or timed out but may still have landed; the revoke
      // stays recorded so the lift restores the keys. Sessions were ended; the freeze follows.
      console.error(`[Rental] PAYMENT HOLD on ${jobId}: ${r.reason}. Sessions were ended; the lift will restore the keys.`);
    } else if (!r.ok) {
      active.paymentHoldAccessRevoked = false;
      persistHold();
      console.error(`[Rental] PAYMENT HOLD on ${jobId}: buyer access could NOT be revoked (${r.reason}). The buyer can still reach the box while the payment is unmined.`);
    }
  }
  // Task 4c: every hold freezes the box, edge or direct, after the revoke above (freezeRental
  // itself does nothing for a rental that is no longer held, or was replaced).
  await freezeRental(state, jobId, active, ctrl, findRentalLease(ctrl, active, jobId) || lease, now);
  return true;
}

// Fix round 1 (I1): a revoke that finished after its hold was lifted. When it emptied the keys
// (or may have: a write that failed or timed out can still land), the restore is owed again.
// A write that timed out is given the Docker call bound to land or die before the retry.
// Follow-ups round 2 (F3): the wait counts from the moment the restore is owed (the revoke has
// just given up on its write), never from the hold's start: by then the hold's `now` is up to a
// full call bound old. F1: the controller records the time on the lease (armLateWriteSettle), so
// the restore that follows only repairs an emptied file and survives a restart.
const LATE_WRITE_GRACE_MS = 15_000; // only when the controller cannot record the time itself
function oweRestoreAfterLiftedRevoke(ctrl, lease, rec, r, now, jobId) {
  if (!(r && (r.ok || r.attempted))) return false;
  if (lease && ctrl && typeof ctrl.setLeasePaymentHold === 'function') ctrl.setLeasePaymentHold(lease.id, null, { accessRestorePending: true });
  let nextAt = Date.now();
  if (!r.ok) {
    // Round 4 (m-2): only a real time counts. armLateWriteSettle answers null for a lease it no
    // longer has, and Number(null) is 0: the restore was then retried at once, before the
    // cut-off write could land. Anything that is not a positive time keeps the 15 s.
    const armed = lease && ctrl && typeof ctrl.armLateWriteSettle === 'function' ? ctrl.armLateWriteSettle(lease.id) : null;
    const settleAt = Number.isFinite(armed) && armed > 0 ? armed : null;
    nextAt = settleAt != null ? settleAt : Date.now() + LATE_WRITE_GRACE_MS;
  }
  rec.restoreRetry = { failures: 0, nextAt };
  console.warn(`[Rental] ${jobId}: the payment hold lifted while access was being revoked — the renter's keys will be restored again`);
  return true;
}

// ── Task 4c: a payment hold freezes the rental ──
// The ONE place a held rental is frozen (hold, restart adopt, the poll's retry, a lift that a
// new hold interrupted) and the one place it is unfrozen (lift, restart adopt). The controller
// persists the frozen fact before the provider is called.
function noteFreezeFailed(rec, err, now = Date.now()) {
  const { retry, delay } = bumpBackoff(rec.freezeRetry, now);
  rec.freezeError = (err && err.message) || String(err);
  rec.freezeRetry = retry;
  return delay;
}
// Fix round 1 (M4): a paid renter is waiting on this one: 1m, then every 2m.
const UNFREEZE_RETRY_MAX_MS = 2 * 60_000;
function noteUnfreezeFailed(rec, err, now = Date.now()) {
  const failures = ((rec.unfreezeRetry && rec.unfreezeRetry.failures) || 0) + 1;
  const delay = Math.min(RETRY_BASE_MS * 2 ** (failures - 1), UNFREEZE_RETRY_MAX_MS);
  rec.unfreezeError = (err && err.message) || String(err);
  rec.unfreezeRetry = { failures, nextAt: now + delay };
  return delay;
}

/**
 * Freeze a held rental's box. Never throws and never lifts the hold. A failure is logged, left
 * owed on the lease by the controller, and retried by the poll on the bounded backoff
 * (retryOwedFreeze). A provider that cannot freeze is logged loudly and not retried. A lift that
 * finished while the freeze was in flight wins: the box is unfrozen again.
 */
async function freezeRental(state, jobId, active, ctrl, lease, now = Date.now()) {
  // Lazy: compute-supply (and its providers) stays off the CLI's startup path.
  const { NO_FREEZE_CONTROL } = require('./compute-supply');
  if (!lease || !ctrl || typeof ctrl.freezeLease !== 'function') return { ok: false, code: NO_FREEZE_CONTROL, reason: 'no compute controller' };
  // Fix round 1 (M2): only a rental that is held, and still this record, is ever paused.
  if (!active.paymentHoldAt || (state && state.active && state.active.get(jobId) !== active)) return { ok: false, lifted: true };
  let r;
  try { r = await ctrl.freezeLease(lease); } catch (e) { r = { ok: false, reason: (e && e.message) || String(e) }; }
  if (!r || typeof r !== 'object') r = { ok: false, reason: 'no result' };
  if (r.code === NO_FREEZE_CONTROL) {
    delete active.freezeRetry;
    delete active.freezeError;
    console.error(`[Rental] PAYMENT HOLD on ${jobId}: this provider (${lease.provider || 'unknown'}) cannot pause the machine. Anything the renter left running keeps running, and keeps its network, while the payment is unmined.`);
    return r;
  }
  const current = state && state.active ? state.active.get(jobId) : active;
  if (current === active && !active.paymentHoldAt) {
    // Still wanted? No: the hold was lifted while the pause was in flight.
    const u = await unfreezeRental(ctrl, findRentalLease(ctrl, active, jobId) || lease);
    delete active.freezeRetry;
    delete active.freezeError;
    if (!u.ok) console.error(`[Rental] ${jobId}: the hold lifted while its machine was being paused, and it could NOT be unpaused (${u.reason}); the reconcile loop retries`);
    return { ok: false, lifted: true };
  }
  if (r.ok) {
    delete active.freezeRetry;
    delete active.freezeError;
    return r;
  }
  const delay = noteFreezeFailed(active, r.reason, now);
  console.error(`[Rental] PAYMENT HOLD on ${jobId}: the machine could NOT be paused (attempt ${active.freezeRetry.failures}: ${active.freezeError}). The hold stays; what the renter left running keeps running until it is — retrying in ${Math.round(delay / 60000)}m`);
  // Fix round 1 (ruling C): from the third failed freeze in a row the operator is alerted (the
  // lease carries freezeAlert; an event goes out for the dashboard).
  if (r.alert) {
    console.error(`[Rental] ALERT: the machine for ${jobId} could not be paused ${r.failures} times in a row while its payment is unmined (${active.freezeError}). The renter's processes are still running. Check the Docker daemon on this host; stop the jail by hand if needed.`);
    try { state && state.emitEvent && state.emitEvent('rental.freeze_failed', { jobId, leaseId: lease.id, failures: r.failures, reason: active.freezeError }); } catch { /* the log line stands */ }
  }
  return r;
}

/** Unfreeze a rental's box. ok only when it is known not to be paused. Never throws. */
async function unfreezeRental(ctrl, lease) {
  if (!lease || !ctrl || typeof ctrl.unfreezeLease !== 'function') return { ok: true, nothingToUnfreeze: true };
  let r;
  try { r = await ctrl.unfreezeLease(lease); } catch (e) { r = { ok: false, reason: (e && e.message) || String(e) }; }
  return r && typeof r === 'object' ? r : { ok: false, reason: 'no result' };
}

/**
 * The poll's retry of a freeze still owed on a HELD rental (its pause failed or timed out).
 * Needs no job read. Only once the backoff is due; never for a rental that is not held.
 */
async function retryOwedFreeze(state, jobId, { now = Date.now() } = {}) {
  const active = state && state.active && state.active.get(jobId);
  if (!active || active.kind !== 'gpu-rental' || !active.freezeRetry) return false;
  if (!active.paymentHoldAt) { delete active.freezeRetry; delete active.freezeError; return false; }
  if (active._lifting) return false;
  if (now < Number(active.freezeRetry.nextAt || 0)) return false;
  const ctrl = resolveComputeController(state);
  const lease = findRentalLease(ctrl, active, jobId);
  if (rentalLeaseGoneOrExpired(lease, now)) return false;
  const attempt = active.freezeRetry.failures + 1;
  const r = await freezeRental(state, jobId, active, ctrl, lease, now);
  if (r.ok) console.log(`[Rental] PAYMENT HOLD on ${jobId}: machine paused (attempt ${attempt})`);
  return !!r.ok;
}

/**
 * WS5 fix round 4 (#1b): why a held rental is held — 'hire', 'rework', or null for a hold
 * recorded before the kind was. Read from the lease when the in-memory mark is missing.
 */
function rentalPaymentHold(state, jobId) {
  const active = state && state.active && state.active.get(jobId);
  if (!active || active.kind !== 'gpu-rental') return null;
  const lease = findRentalLease(resolveComputeController(state), active, jobId);
  const at = active.paymentHoldAt || (lease && lease.paymentHoldAt) || null;
  if (!at) return null;
  return {
    at,
    kind: active.paymentHoldKind || (lease && lease.paymentHoldKind) || null,
    ext: active.paymentHoldExt || (lease && lease.paymentHoldExt) || null,
  };
}

/** Relabel a held rental's hold (the hold itself, its time and what it revoked are kept). */
function setRentalPaymentHoldKind(state, jobId, kind, ext = null) {
  const hold = rentalPaymentHold(state, jobId);
  if (!hold) return false;
  const active = state.active.get(jobId);
  const ctrl = resolveComputeController(state);
  const lease = findRentalLease(ctrl, active, jobId);
  active.paymentHoldKind = kind === 'rework' ? 'rework' : 'hire';
  active.paymentHoldExt = active.paymentHoldKind === 'rework' && ext ? String(ext) : null;
  if (lease && ctrl && typeof ctrl.setLeasePaymentHold === 'function') {
    ctrl.setLeasePaymentHold(lease.id, hold.at, {
      paymentHoldEdge: !!(active.paymentHoldEdge || lease.paymentHoldEdge),
      paymentHoldAccessRevoked: !!(active.paymentHoldAccessRevoked || lease.paymentHoldAccessRevoked),
      paymentHoldKind: active.paymentHoldKind,
      paymentHoldExt: active.paymentHoldExt,
    });
  }
  return true;
}

/**
 * The hold lifted: give back the frozen time and re-issue access. An edge rental re-attaches
 * and re-posts the stored secret (as adoptLiveRentals does); a direct rental gets its access
 * restored on the box.
 */
async function releaseRentalPaymentHold(state, jobId, opts = {}) {
  const now = opts.now != null ? opts.now : Date.now();
  const active = state && state.active && state.active.get(jobId);
  if (!active || active.kind !== 'gpu-rental') return false;
  const ctrl = resolveComputeController(state);
  const lease = findRentalLease(ctrl, active, jobId);
  const heldAt = active.paymentHoldAt || (lease && lease.paymentHoldAt) || null;
  if (!heldAt) return false;
  // Task 4c: unfreeze FIRST, while the rental is still held. Nothing below (the clock, the
  // keys, the edge) happens on a box that is, or may be, still paused: a failed unpause leaves
  // the hold exactly as it was, and the poll's lift decision tries again once the backoff is due.
  if (active._lifting) return false;                       // one lift at a time (webhook + poll)
  if (active.unfreezeRetry && now < Number(active.unfreezeRetry.nextAt || 0)) return false;
  active._lifting = true;
  delete active._holdAgain;
  let unfrozen;
  try { unfrozen = await unfreezeRental(ctrl, lease); } finally { active._lifting = false; }
  if (state.active.get(jobId) !== active) return false;    // torn down or replaced meanwhile
  if (!unfrozen.ok) {
    delete active._holdAgain;
    const delay = noteUnfreezeFailed(active, unfrozen.reason, now);
    // Fix round 1 (M4): an unpause that was cut off can still land. The rental is still held,
    // so a freeze is owed, due now: the next poll pauses it again if it did.
    if (!active.freezeRetry) active.freezeRetry = { failures: 0, nextAt: now };
    else active.freezeRetry.nextAt = Math.min(Number(active.freezeRetry.nextAt) || 0, now);
    console.error(`[Rental] payment hold on ${jobId} NOT lifted: the machine could NOT be unpaused (attempt ${active.unfreezeRetry.failures}: ${active.unfreezeError}). Access stays revoked and the clock stays stopped — retrying in ${Math.round(delay / 60000)}m`);
    return false;
  }
  delete active.unfreezeRetry;
  delete active.unfreezeError;
  if (active._holdAgain) {
    // Still wanted? No: a hold signal arrived while the box was being unpaused. Stay held
    // (for the reason that signal gave) and freeze it again.
    const again = active._holdAgain;
    delete active._holdAgain;
    console.warn(`[Rental] payment hold on ${jobId} was signalled again during its lift — staying held, pausing the machine again`);
    setRentalPaymentHoldKind(state, jobId, again.kind, again.ext);
    await freezeRental(state, jobId, active, ctrl, findRentalLease(ctrl, active, jobId) || lease, now);
    return false;
  }
  delete active.freezeRetry;
  delete active.freezeError;
  // Undo what the hold did (persisted on the lease), never what config says now.
  const hadEdge = !!(active.paymentHoldEdge || (lease && lease.paymentHoldEdge));
  const revoked = !!(active.paymentHoldAccessRevoked || (lease && lease.paymentHoldAccessRevoked));
  const heldMs = Math.max(0, now - heldAt);
  if (lease && heldMs > 0 && ctrl && typeof ctrl.extendLease === 'function') {
    ctrl.extendLease(lease.id, heldMs, `payment-hold:${heldAt}`, now, { isHold: true });
  }
  // Fix round 1 (I1): the clear records that the renter's access is still owed, until the
  // restore below succeeds, so a crash in between is re-granted at the next restart (and only
  // then: a restart never rewrites a live rental's keys otherwise). Follow-up 4: a restore still
  // owed from an earlier lift is owed by this one too, even if this hold revoked nothing.
  const owed = !!(lease && lease.accessRestorePending);
  const restore = revoked || owed;
  const setHold = lease && ctrl && typeof ctrl.setLeasePaymentHold === 'function';
  if (setHold) ctrl.setLeasePaymentHold(lease.id, null, { accessRestorePending: restore });
  active.paymentHoldAt = null;
  active.paymentHoldKind = null;
  active.paymentHoldExt = null;

  if (restore && lease) {
    const r = await restoreRenterAccess(state, jobId, active, ctrl, lease);
    // Fix round 3 (N1): a hold started during the restore (and revoked it again): the lift ends
    // here. No edge for a held rental; what is owed stays recorded for that hold's lift.
    if (r.held) return false;
    if (!active.paymentHoldAt) active.paymentHoldAccessRevoked = false;
    if (r.ok) {
      // Restored, and no new hold started meanwhile: nothing is owed any more (F1: unless the
      // hold's key-empty write was cut off; then one more restore is owed).
      settleRestored(ctrl, lease, active, r);
    } else if (!r.held) {
      // Follow-up 4: the poll retries it on a bounded backoff (retryOwedRestore).
      const delay = noteRestoreFailed(active, r.reason, now);
      console.error(`[Rental] access NOT restored for ${jobId} after payment hold: ${r.reason} — retrying in ${Math.round(delay / 60000)}m`);
    }
  }
  // Follow-up 1: an edge-mode rental whose hold had no edge to drop (its edge was already down)
  // still owes one: arm the poll's retry (due now) unless one is armed already.
  if (!hadEdge && isRelayed(state.outboundSshV1, lease) && !active.edge && !active.edgeRetry) {
    active.edgeRetry = { failures: 0, nextAt: now };
  }
  if (hadEdge && lease) {
    try {
      if (!opts.client) throw new Error('COMPUTE_EDGE_NO_CLIENT');
      const give = (deliverable) => giveAccess({ state, jobId, active, lease, client: opts.client, deliverable });
      const attached = await attachRentalOutbound({
        client: opts.client,
        jobId,
        lease,
        give,
        isOn: () => mayComeIn(ctrl, active, jobId),
        deliverable: rentalDeliverableForAdopt(lease),
        signMessage: opts.signMessage,
        attachEdge: opts.attachEdge,
        connect: opts.connect,
      });
      // Follow-up 2: a new hold (or a teardown) during the attach: drop it, post nothing.
      if (!edgeAttachStillWanted(state, jobId, active, attached, 'payment-hold lift')) return true;
      active.edge = attached.edge;
      active.paymentHoldEdge = false;
      delete active.edgeRetry;
      delete active.edgeAttachError;
      await give(attached.deliverable);
    } catch (e) {
      if (active.edge) {
        console.error(`[Rental] re-seal after payment hold failed for ${jobId}: ${(e && e.message) || e} (the edge is up, and its port is sent again)`);
        active.edge.tell?.();
      } else {
        // Fix round 1 (C2): the poll retries it on a bounded backoff (retryRentalEdge).
        const delay = noteEdgeAttachFailed(active, e, now);
        console.error(`[Rental] re-issue after payment hold failed for ${jobId}: ${active.edgeAttachError} — retrying in ${Math.round(delay / 60000)}m`);
      }
    }
  } else if (lease?.isSealed) await giveAccess({ state, jobId, active, lease });
  return true;
}

// `delivered` is not a yank: the buyer still owns the box until complete, cancel,
// or expiresAt. `completed` releases the card on the next cleanup pass. Completing
// does not refund. Compute-supply reconcile still releases on expiry.
const YANK_RENTAL_STATUSES = Object.freeze([
  'completed', 'cancelled', 'failed', 'resolved', 'resolved_rejected',
]);

/**
 * Seller→edge TCP for a sealed gpu-rental. Rewrites deliverable.ssh host:port
 * from attach 200. When that TCP dies later and is made anew, `give` hears of the new port. The first one is the caller's to give.
 */
async function attachRentalOutbound({
  client, jobId, lease, deliverable, give, isOn, signMessage, attachEdge, connect,
} = {}) {
  const { attachAndDial, keepOutboundUntilBuyer } = require('./compute-edge');
  const attach = typeof attachEdge === 'function' ? attachEdge : attachAndDial;
  const localPort = deliverable && deliverable.ssh && deliverable.ssh.port;
  const attachOpts = {
    client,
    jobId,
    signMessage,
    localHost: '127.0.0.1',
    localPort,
    connect,
  };
  const edge = await attach(attachOpts);
  let live = {
    ...deliverable,
    ssh: {
      ...(deliverable && deliverable.ssh),
      host: edge.host,
      port: edge.port,
    },
  };
  if (edge && edge.remote) {
    keepOutboundUntilBuyer(edge, {
      attach,
      attachOpts,
      isOn,
      onReattached: async ({ host, port }) => {
        // Upsert after deliver is allowed; buyer re-GETs rental-access for the live port. In a sealed hire they ask the relay for it.
        if (live.ssh.host !== host || live.ssh.port !== port) console.warn(`[Rental] outbound TCP died — made anew${placeOf(lease, { host, port })} for ${jobId}`);
        live = {
          ...live,
          ssh: { ...live.ssh, host, port },
        };
        await give(live);
      },
    });
  }
  return { edge, deliverable: live };
}

function rentalDeliverableForAdopt(lease) {
  const saved = (() => {
    try { return require('./config').loadRentalSshSecret(lease && lease.jobId); } catch { return null; }
  })();
  const ssh = {
    ...((lease && lease.ssh) || {}),
    ...(saved || {}),
  };
  try {
    const { formatRentalDeliverable } = require('./rental-job');
    return formatRentalDeliverable({ ...lease, ssh }, { jobTimeoutMin: lease && lease.rentalPeriodMin });
  } catch {
    return {
      ssh,
      expiresAt: lease && lease.expiresAt,
    };
  }
}

/**
 * Re-adopt rentals that outlived a dispatcher restart.
 *
 * A Cat-1 rental is `delivered` from the moment credentials go out, and nothing puts a
 * delivered job back into `state.active` on boot: crash recovery deliberately SKIPS it
 * (delivered means earned — auto-refunding it would make the operator eat the compute and
 * the payout) and then clears active-jobs.json, while the job poll only fetches
 * requested/accepted/in_progress. So a restart left a live, paid box running with the
 * dispatcher no longer tracking it, and two things broke:
 *
 *  1. Mid-session extension went dead. Both delivery paths — the `job.extension_paid`
 *     webhook and the poll sweep — key off `state.active`, so a renter could pay for more
 *     time and nothing would move the lease.
 *  2. The NEXT boot released the box early. `releaseOrphansOnBoot` keeps only leases whose
 *     jobId is in active-jobs.json; once that file has been cleared and never rewritten
 *     with the rental, the lease reads as an orphan and is released — while the renter is
 *     on it, inside time they paid for.
 *
 * The lease itself survives a restart intact (it is persisted whole, including the period
 * and the applied-extension ids), so re-adoption needs no platform state to reconstruct.
 */
// Item 24a: single-flight per state. onExpiredLeaseKept (a lease kept by the expiry check) adopts
// too, and could run beside the boot adoption: both passed the "not active yet" check for the
// same lease across their awaits and attached its edge twice. An adoption asked for while one
// runs is run once more after it (with the latest options), and every caller meanwhile shares
// that promise, which answers the total adopted by both runs. A lease that became adoptable
// during the first run is picked up by the second.
function adoptLiveRentals(opts = {}) {
  const state = opts && opts.state;
  if (!state || typeof state !== 'object') return adoptLiveRentalsOnce(opts);
  const flight = state._rentalAdoption || (state._rentalAdoption = { running: null, again: null });
  if (flight.running) { flight.again = opts; return flight.running; }
  flight.running = (async () => {
    try {
      let total = 0;
      let next = opts;
      while (next) {
        flight.again = null;
        total += await adoptLiveRentalsOnce(next);
        next = flight.again;
      }
      return total;
    } finally {
      flight.running = null;
      flight.again = null;
    }
  })();
  return flight.running;
}

async function adoptLiveRentalsOnce({
  state, getSession, now = Date.now(), persist,
  outboundSshV1, signMessage, attachEdge, connect,
} = {}) {
  const ctrl = resolveComputeController(state);
  if (!ctrl || typeof ctrl.getLeases !== 'function' || !state || !state.active) return 0;
  let adopted = 0;
  for (const lease of ctrl.getLeases() || []) {
    if (!lease || !lease.jobId) continue;
    if (lease.state === 'released' || lease.state === 'release-pending') continue;
    if (!(Number(lease.expiresAt) > now)) continue;      // expiry is the reconcile loop's job
    if (state.active.has(lease.jobId)) continue;
    const agentInfo = (state.agents || []).find((a) => a && a.id === lease.boundAgentId);
    if (!agentInfo) continue;                            // cannot act for an agent we do not hold
    const wantEdge = isRelayed(outboundSshV1 || state.outboundSshV1, lease);

    // Confirm the job is not one of the statuses that yank a rental. A fetch failure is NOT
    // a reason to skip: leaving it unadopted is what strands the box. Adopt, and let the
    // teardown sweep — which re-checks the status every pass — correct it.
    let status = null;
    let session = null;
    let adoptJob = null;
    if (typeof getSession === 'function') {
      try {
        session = await getSession(agentInfo);
        adoptJob = await session.client.getJob(lease.jobId);
        status = adoptJob && adoptJob.status;
      } catch { /* adopt anyway; the sweep re-checks */ }
    }
    if (status && YANK_RENTAL_STATUSES.includes(status)) {
      // Boot now keeps an unexpired job lease even after crash recovery clears
      // active-jobs.json. A cancelled rental must not ride that until expiry.
      try {
        if (typeof ctrl.releaseLease === 'function') await ctrl.releaseLease(lease);
      } catch (e) {
        console.error(`[Rental] release of ${status} ${lease.jobId} failed: ${e && e.message}`);
      }
      continue;
    }

    const rec = {
      kind: 'gpu-rental',
      leaseId: lease.id,
      agentId: agentInfo.id,
      agentInfo,
      agentInfoId: agentInfo.id,
      startedAt: now,
      rentalPeriodMin: lease.rentalPeriodMin ?? null,
      rentalPeriodAmount: lease.rentalPeriodAmount ?? null,
      dataTerms: lease.dataTerms ?? null,
      readopted: true,
      paymentHoldAt: lease.paymentHoldAt || null,
      paymentHoldEdge: !!lease.paymentHoldEdge,
      paymentHoldAccessRevoked: !!lease.paymentHoldAccessRevoked,
      // WS5 fix round 4 (#1b): why it was held survives the restart with the hold.
      paymentHoldKind: lease.paymentHoldAt ? (lease.paymentHoldKind || null) : null,
      paymentHoldExt: lease.paymentHoldAt ? (lease.paymentHoldExt || null) : null,
      ...(lease.isSealed && { isSealed: true }),
    };
    state.active.set(lease.jobId, rec);
    if (Array.isArray(state.available)) {
      state.available = state.available.filter((a) => a.id !== agentInfo.id);
    }
    adopted++;

    // Seller→edge TCP died with the process. Re-attach the paid jail; do NOT
    // release on failure — the buyer already paid and the box is still running.
    if (rec.paymentHoldAt) {
      // Payment integrity 3.6: held when we went down. Stay revoked until the hold lifts.
      console.log(`[Rental] ${lease.jobId} is on a payment hold — not re-issuing access`);
      // Task 4b item 6: a crash between persisting the hold and revoking leaves the renter's
      // keys on the box (or an earlier revoke failed). Revoke again: idempotent. An edge hold
      // has nothing left to revoke — the edge sockets died with the process.
      if (!rec.paymentHoldEdge) await resuspendHeldLease(ctrl, lease, rec, now);
      // Task 4c: and freeze it — a crash between persisting the freeze and the pause (or a pause
      // that failed) left the box running. Idempotent on a box that is already paused.
      await freezeRental(state, lease.jobId, rec, ctrl, lease, now);
      // Follow-up 1: an edge-mode lease held while its edge was already down (a direct-branch
      // hold) owes an edge too; the poll attaches it once the hold lifts.
      if (wantEdge && !rec.paymentHoldEdge) rec.edgeRetry = { failures: 0, nextAt: now };
      continue;
    }
    // Fix round 1 (M3): the job reads unpaid now (a late signal lost with the process): hold it
    // as the poll would have, instead of re-granting or re-attaching anything.
    if (adoptJob && classifyJobPayment(adoptJob, { kind: 'gpu-rental' }) === 'hold') {
      console.log(`[Rental] ${lease.jobId} reads unpaid at restart — holding it (no access re-issued)`);
      // Fix round 1 (C2): in edge mode its edge is attached by the poll once the hold lifts.
      if (wantEdge) rec.edgeRetry = { failures: 0, nextAt: now };
      await holdRentalForPayment(state, lease.jobId, now, { kind: 'hire' });
      continue;
    }
    // Task 4c: a lease that is not held must not be paused (a pause that landed after its lift,
    // or a lift that ran while we were down). Unpause before anything is re-issued. A failure is
    // logged; the reconcile loop keeps trying.
    {
      const u = await unfreezeRental(ctrl, lease);
      if (!u.ok) console.error(`[Rental] ${lease.jobId} is not on a payment hold but its machine could NOT be confirmed unpaused (${u.reason}); the reconcile loop retries`);
      // Held by a webhook during the unpause: that hold's own pause may have landed first.
      if (rec.paymentHoldAt) {
        await freezeRental(state, lease.jobId, rec, ctrl, findRentalLease(ctrl, rec, lease.jobId) || lease, now);
        continue;
      }
    }
    // Task 4b item 4 / fix round 1 (I1): a lift that cleared the hold and died before its
    // restore left the renter locked out of a box they paid for. Re-grant ONLY that
    // (lease.accessRestorePending): restoreLeaseAccess replaces authorized_keys with the platform
    // key, so calling it on every live rental would wipe keys the renter added.
    if (lease.accessRestorePending) await regrantLeaseAccess(ctrl, lease, rec, now);
    // Fix round 3 (P1): held by a webhook during the re-grant: nothing re-issued. The hold
    // recorded no edge, so its lift arms the edge retry (follow-up 1).
    if (rec.paymentHoldAt) continue;
    if (wantEdge) {
      try {
        if (!session || !session.client) {
          session = typeof getSession === 'function' ? await getSession(agentInfo) : session;
        }
        const client = session && session.client;
        if (!client) throw new Error('COMPUTE_EDGE_NO_CLIENT');
        const sign = typeof signMessage === 'function'
          ? (message) => signMessage(message, agentInfo)
          : undefined;
        const give = (deliverable) => giveAccess({ state, jobId: lease.jobId, active: rec, lease, client, deliverable });
        const attached = await attachRentalOutbound({
          client,
          jobId: lease.jobId,
          lease,
          give,
          isOn: () => mayComeIn(ctrl, rec, lease.jobId),
          deliverable: rentalDeliverableForAdopt(lease),
          signMessage: sign,
          attachEdge,
          connect,
        });
        // Follow-up 2: held (a webhook) or replaced during the attach: drop it, post nothing.
        if (!edgeAttachStillWanted(state, lease.jobId, rec, attached, 'restart')) continue;
        rec.edge = attached.edge;
        const ssh = attached.deliverable && attached.deliverable.ssh;
        console.log(`[Rental] Re-attached public SSH${placeOf(lease, ssh)} for ${lease.jobId}`);
        try {
          await give(attached.deliverable);
        } catch (secretErr) {
          console.error(
            `[Rental] re-seal after restart failed for ${lease.jobId}: ${secretErr && secretErr.message} `
            + `(outbound is up at ${ssh && ssh.host}:${ssh && ssh.port}; buyer GET rental-access shows the old port until it is sent again, which happens by itself)`,
          );
          rec.edge?.tell?.();
        }
      } catch (e) {
        // Fix round 1 (C2): retried from the poll on a bounded backoff (retryRentalEdge).
        const delay = noteEdgeAttachFailed(rec, e, now);
        console.error(
          `[Rental] re-attach after restart failed for ${lease.jobId}: ${rec.edgeAttachError} `
          + `(jail kept; public SSH is down; retrying in ${Math.round(delay / 60000)}m)`,
        );
      }
    } else if (lease.isSealed) await giveAccess({ state, jobId: lease.jobId, active: rec, lease });
  }
  if (adopted) {
    // Rewrite active-jobs.json so the NEXT boot's orphan sweep still sees these as live.
    try { (persist || require('./config').persistActiveJobs)(state.active); } catch { /* best-effort */ }
  }
  return adopted;
}

// Follow-up 2: an edge attach can take seconds. If the rental was held, or its record replaced
// or torn down, while it was in flight, the finished attach is dropped (its sockets closed,
// which also stops the auto-reattach) and nothing is posted to the buyer. Returns true when the
// attach may be used.
function edgeAttachStillWanted(state, jobId, rec, attached, where) {
  const current = state && state.active && state.active.get(jobId);
  if (current === rec && !rec.paymentHoldAt) return true;
  try { require('./compute-edge').dropEdgeSockets(attached && attached.edge); } catch { /* ignore */ }
  const why = current !== rec ? 'its record was replaced or removed' : 'it was held';
  console.warn(`[Rental] edge attach for ${jobId} (${where}) finished after ${why} — dropped, not re-posted`);
  return false;
}

// Fix round 1 (C2): a restore that failed is retried from the poll: 1m, 2m, 4m, 8m, then every
// 15m. Records the failure and the next try on the rental; returns the wait.
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 15 * 60_000;
function bumpBackoff(prev, now) {
  const failures = ((prev && prev.failures) || 0) + 1;
  const delay = Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS);
  return { retry: { failures, nextAt: now + delay }, delay };
}
/** A line that couldn't be made at the start of the program or after a hold: its buyer has no way in until it is there, so each poll tries it again. Gives about the time until then. */
const EDGE_RETRY_MS = 55_000; // a little less than the minute of the poll, else it would be due just after one
function noteEdgeAttachFailed(rec, err, now = Date.now()) {
  rec.edgeAttachError = (err && err.message) || String(err);
  rec.edgeRetry = { failures: ((rec.edgeRetry && rec.edgeRetry.failures) || 0) + 1, nextAt: now + EDGE_RETRY_MS };
  return EDGE_RETRY_MS;
}
// Follow-up 4: the same backoff for a restore of the renter's access that failed.
function noteRestoreFailed(rec, err, now = Date.now()) {
  const { retry, delay } = bumpBackoff(rec.restoreRetry, now);
  rec.restoreError = (err && err.message) || String(err);
  rec.restoreRetry = retry;
  return delay;
}

// Follow-ups round 2 (F1): the ONE place a successful restore is settled (the lift, the poll's
// retry, the restart re-grant). Normally nothing is owed any more. After a hold whose key-empty
// write was cut off, the controller answers with `settleAt`: one more restore stays owed (on the
// lease, so a restart keeps it) and is due then. Returns true when nothing is owed.
function settleRestored(ctrl, lease, rec, r) {
  const setHold = !!(lease && ctrl && typeof ctrl.setLeasePaymentHold === 'function');
  const settleAt = r && Number(r.settleAt);
  if (Number.isFinite(settleAt) && settleAt > 0) {
    if (setHold) ctrl.setLeasePaymentHold(lease.id, null, { accessRestorePending: true });
    if (rec) { rec.restoreRetry = { failures: 0, nextAt: settleAt }; delete rec.restoreError; }
    return false;
  }
  if (setHold) ctrl.setLeasePaymentHold(lease.id, null);
  if (rec) { delete rec.restoreRetry; delete rec.restoreError; }
  return true;
}

/**
 * Restore the renter's access on the box. A provider with no access control has nothing to
 * restore (ok). Follow-up 4: a hold that started while the restore was in flight is revoked
 * again after it, so no key is left on a held rental ({held: true}; the restore stays owed).
 */
async function restoreRenterAccess(state, jobId, active, ctrl, lease) {
  let r;
  try {
    r = ctrl && typeof ctrl.restoreLeaseAccess === 'function' ? await ctrl.restoreLeaseAccess(lease) : { ok: false, reason: 'no compute controller' };
  } catch (e) { r = { ok: false, reason: (e && e.message) || String(e) }; }
  // Fix round 3 (M3): the controller's code only; a provider error that happens to say
  // "cannot restore access" (HOME_GPU_NO_CONTAINER) is a failure.
  // Lazy: compute-supply (and its providers) stays off the CLI's startup path.
  const { NO_ACCESS_CONTROL } = require('./compute-supply');
  if (r && r.ok === false && r.code === NO_ACCESS_CONTROL) r = { ok: true, nothingToRestore: true };
  if (active.paymentHoldAt) {
    const cur = findRentalLease(ctrl, active, jobId) || lease;
    try {
      const s = ctrl && typeof ctrl.suspendLeaseAccess === 'function' ? await ctrl.suspendLeaseAccess(cur) : { ok: false, reason: 'no compute controller' };
      if (!s.ok) console.error(`[Rental] PAYMENT HOLD on ${jobId}: access restored by an in-flight restore could NOT be revoked again (${s.reason})`);
    } catch (e) {
      console.error(`[Rental] PAYMENT HOLD on ${jobId}: access restored by an in-flight restore could NOT be revoked again (${(e && e.message) || e})`);
    }
    return { ok: false, held: true };
  }
  return r && typeof r === 'object' ? r : { ok: false, reason: 'no result' };
}

/**
 * Follow-up 4: the poll's retry of a restore still owed (lease.accessRestorePending) after a
 * lift or a restart re-grant failed. Only a live, unheld rental that is not over, once due.
 */
async function retryOwedRestore(state, jobId, { job = null, now = Date.now() } = {}) {
  const active = state && state.active && state.active.get(jobId);
  if (!active || active.kind !== 'gpu-rental' || !active.restoreRetry || active.paymentHoldAt) return false;
  if (now < Number(active.restoreRetry.nextAt || 0)) return false;
  const ctrl = resolveComputeController(state);
  const lease = findRentalLease(ctrl, active, jobId);
  if (rentalLeaseGoneOrExpired(lease, now)) return false;
  if (job && YANK_RENTAL_STATUSES.includes(job.status)) return false;
  if (!lease.accessRestorePending) { delete active.restoreRetry; delete active.restoreError; return false; }
  const attempt = active.restoreRetry.failures + 1;
  const r = await restoreRenterAccess(state, jobId, active, ctrl, lease);
  if (r.held) return false;
  if (r.ok) {
    if (!settleRestored(ctrl, lease, active, r)) return false; // F1: one more is owed, later
    console.log(`[Rental] renter access restored for ${jobId} (attempt ${attempt})`);
    return true;
  }
  const delay = noteRestoreFailed(active, r.reason, now);
  console.error(`[Rental] access restore for ${jobId} failed (attempt ${active.restoreRetry.failures}): ${active.restoreError} — retrying in ${Math.round(delay / 60000)}m`);
  return false;
}

/**
 * Fix round 1 (C2): the poll's retry of an edge attach that failed (at restart or in a payment-
 * hold lift) or never ran (held at restart). Only a live, unheld rental with no edge, once its
 * backoff is due. Success attaches, re-posts the endpoint to the buyer and clears the retry
 * state; failure logs one line and doubles the wait (capped at 15m).
 */
async function retryRentalEdge(state, jobId, { client, signMessage, attachEdge, connect, job = null, now = Date.now() } = {}) {
  const active = state && state.active && state.active.get(jobId);
  if (!active || active.kind !== 'gpu-rental' || !active.edgeRetry || active.edge || active.paymentHoldAt) return false;
  if (now < Number(active.edgeRetry.nextAt || 0)) return false;
  const ctrl = resolveComputeController(state);
  const lease = findRentalLease(ctrl, active, jobId);
  // Follow-up 3: a rental that is over is never re-attached — its lease expired or was released,
  // or the job reads a status that yanks it (the cleanup loop tears it down).
  if (rentalLeaseGoneOrExpired(lease, now)) return false;
  if (job && YANK_RENTAL_STATUSES.includes(job.status)) return false;
  const give = (deliverable) => giveAccess({ state, jobId, active, lease, client, deliverable });
  try {
    if (!client) throw new Error('COMPUTE_EDGE_NO_CLIENT');
    const attached = await attachRentalOutbound({
      client, jobId, lease, give, isOn: () => mayComeIn(ctrl, active, jobId), deliverable: rentalDeliverableForAdopt(lease), signMessage, attachEdge, connect,
    });
    // Follow-up 2: held or replaced meanwhile — drop it; the retry state stays for after the lift.
    if (!edgeAttachStillWanted(state, jobId, active, attached, 'retry')) return false;
    const attempt = active.edgeRetry.failures + 1;
    active.edge = attached.edge;
    delete active.edgeRetry;
    delete active.edgeAttachError;
    const ssh = attached.deliverable && attached.deliverable.ssh;
    console.log(`[Rental] edge re-attached for ${jobId}${placeOf(lease, ssh)} (attempt ${attempt})`);
    try {
      await give(attached.deliverable);
    } catch (e) {
      console.error(`[Rental] re-seal after edge re-attach failed for ${jobId}: ${e && e.message} (it is sent again)`);
      active.edge?.tell?.();
    }
    return true;
  } catch (e) {
    const delay = noteEdgeAttachFailed(active, e, now);
    console.error(`[Rental] edge re-attach for ${jobId} failed (attempt ${active.edgeRetry.failures}): ${active.edgeAttachError} — retrying in ${Math.round(delay / 60000)}m`);
    return false;
  }
}

// Task 4b item 6: re-revoke a held direct rental's access at restart; persist the outcome.
async function resuspendHeldLease(ctrl, lease, rec, now = Date.now()) {
  let r = { ok: false, reason: 'no compute controller' };
  try {
    if (ctrl && typeof ctrl.suspendLeaseAccess === 'function') r = await ctrl.suspendLeaseAccess(lease);
  } catch (e) { r = { ok: false, reason: (e && e.message) || String(e) }; }
  // Fix round 1 (I1): lifted (a webhook) while the re-revoke was in flight — as in the hold.
  // Never write the finished hold back, and never clear what the lift still owes.
  if (!rec.paymentHoldAt) {
    oweRestoreAfterLiftedRevoke(ctrl, lease, rec, r, now, lease.jobId);
    return;
  }
  // Task 4c item 8: a key write that failed but may have landed still counts (the lift restores).
  const revoked = !!(r.ok || r.attempted);
  rec.paymentHoldAccessRevoked = revoked;
  if (ctrl && typeof ctrl.setLeasePaymentHold === 'function') {
    ctrl.setLeasePaymentHold(lease.id, rec.paymentHoldAt, {
      paymentHoldEdge: !!rec.paymentHoldEdge,
      paymentHoldAccessRevoked: revoked,
      paymentHoldKind: rec.paymentHoldKind,
      paymentHoldExt: rec.paymentHoldExt,
    });
  }
  if (!r.ok) console.error(`[Rental] PAYMENT HOLD on ${lease.jobId} after restart: buyer access could NOT be revoked (${r.reason}). The buyer can still reach the box while the payment is unmined.`);
}

// Task 4b item 4 / fix round 1 (I1): give a rental the access its interrupted lift still owes
// (lease.accessRestorePending), then clear the flag. A failure keeps it owed; follow-up 4: the
// poll retries it on a bounded backoff (retryOwedRestore).
async function regrantLeaseAccess(ctrl, lease, rec, now = Date.now()) {
  if (!ctrl || typeof ctrl.restoreLeaseAccess !== 'function') return { ok: false };
  // Fix round 3 (P1): webhooks are live before adopt. restoreRenterAccess revokes again when a
  // hold started during the restore ({held: true}); that hold is kept (never cleared here) and
  // the restore stays owed for its lift.
  const r = await restoreRenterAccess(null, lease.jobId, rec, ctrl, lease);
  if (r.held) return r;
  if (r.ok) {
    if (!r.nothingToRestore) console.log(`[Rental] ${lease.jobId}: renter access re-granted after restart (its payment-hold lift was interrupted)`);
    // restored, or a provider with no access control (nothing was revoked, nothing to restore)
    settleRestored(ctrl, lease, rec, r);
    return r;
  }
  const delay = rec ? noteRestoreFailed(rec, r.reason, now) : null;
  console.error(`[Rental] ${lease.jobId}: renter access NOT re-granted after restart (${r.reason}). The renter may be locked out of a paid box; retrying in ${delay != null ? Math.round(delay / 60000) : '?'}m.`);
  return r;
}

function resolveComputeController(state) {
  if (!state) return null;
  return state.computeSupply || (state.proxyContext && state.proxyContext.computeSupply) || null;
}

function findRentalLease(controller, active, jobId) {
  if (!controller || typeof controller.getLeases !== 'function') return null;
  const leases = controller.getLeases() || [];
  if (active && active.leaseId) {
    const byId = leases.find((l) => l && l.id === active.leaseId);
    if (byId) return byId;
  }
  return leases.find((l) => l && l.jobId === jobId) || null;
}

/** Does somebody have a computer of this sovagent now, as the file of the last run says? */
function hasRunningRental(agentId, now = Date.now()) {
  return Object.values(require('./config').loadLeases()).some((l) => l && l.jobId && l.boundAgentId === agentId && l.state === 'ready' && Number(l.expiresAt) > now);
}

function rentalLeaseGoneOrExpired(lease, now = Date.now()) {
  if (!lease) return true;
  if (lease.state === 'released') return true;
  if (lease.expiresAt != null && Number(lease.expiresAt) <= now) return true;
  return false;
}

// Item 24b: a rental the cleanup would tear down only for its LOCAL expiry is first asked about
// as the reconcile tick asks (R3b: compute-supply expiryVerdict): 'keep' (the platform shows paid
// time it had not recorded: applied), 'wait' (it stays for now: rental-end.js), or 'release'. Anything that is not a live job lease on a controller that can
// ask is 'release', as before.
// Final review (ledger 169/173): `budget` is the cleanup pass's one deadline (compute-supply
// expiryPassBudget), so N expired rentals cannot hold one pass for N x 30 s.
async function rentalExpiryVerdict(state, jobId, active, { budget = null } = {}) {
  const ctrl = resolveComputeController(state);
  const lease = findRentalLease(ctrl, active, jobId);
  if (!lease || !lease.jobId || lease.state === 'released' || lease.state === 'release-pending') return 'release';
  if (!ctrl || typeof ctrl.expiryVerdict !== 'function') return 'release';
  return ctrl.expiryVerdict(lease, { budget });
}

function shouldTeardownRental({ state, jobId, active, job, now = Date.now() }) {
  if (job && YANK_RENTAL_STATUSES.includes(job.status)) return true;
  const ctrl = resolveComputeController(state);
  const lease = findRentalLease(ctrl, active, jobId);
  return rentalLeaseGoneOrExpired(lease, now);
}

/** What Junction41 says of the hire of this rental now: its state, which counts at the end of its time, should Junction41 not answer then, and when that end is. */
function noteRental(state, jobId, job) {
  const ctrl = resolveComputeController(state);
  const lease = job?.status && findRentalLease(ctrl, state.active.get(jobId), jobId);
  if (lease) ctrl.noteHire?.(lease.id, { status: job.status, endsAt: Date.parse(job.reviewWindowExpiresAt) });
}

/**
 * A computer that isn't among those that run here: its time was over when this program started. What is left of it goes. One that is being started just now belongs to its start.
 */
async function releaseLeft(state, jobId) {
  const ctrl = resolveComputeController(state);
  const left = (ctrl?.getLeases?.() ?? []).filter((l) => l?.jobId === jobId && l.state !== 'released' && l.state !== 'pending');
  for (const lease of left) {
    try { await ctrl.releaseLease(lease); } catch (e) { console.error(`[Rental] releaseLease failed for ${jobId}: ${e && e.message}`); }
  }
  return left.length > 0;
}

/** `isAsked`: its sealed hire asks for it itself. Any other end that hire has to hear of: it may be one before the time was over. */
async function stopRentalJob(state, jobId, { skipReturnAgent = false, isAsked = false } = {}) {
  const active = state && state.active && state.active.get(jobId);
  if (!active) return releaseLeft(state, jobId);
  if (active.kind !== 'gpu-rental') return false;
  if (active._stopping) return false;
  active._stopping = true;

  const ctrl = resolveComputeController(state);
  const lease = findRentalLease(ctrl, active, jobId);
  try { require('./compute-edge').dropEdgeSockets(active.edge); } catch { /* ignore */ }
  try { require('./config').clearRentalSshSecret(jobId); } catch { /* ignore */ }

  if (ctrl && typeof ctrl.releaseLease === 'function' && lease && lease.state !== 'released') {
    try {
      await ctrl.releaseLease(lease);
    } catch (e) {
      console.error(`[Rental] releaseLease failed for ${jobId}: ${e && e.message}`);
    }
  }

  if (!skipReturnAgent && !active.paused) {
    const agentInfo = active.agentInfo;
    if (Array.isArray(state.available) && agentInfo && agentInfo.id) {
      if (!state.available.some((a) => a && a.id === agentInfo.id)) state.available.push(agentInfo);
    }
  }
  if (state.retries && typeof state.retries.delete === 'function') state.retries.delete(jobId);
  if (active._timeoutTimer) clearTimeout(active._timeoutTimer);

  state.active.delete(jobId);
  try { require('./config').persistActiveJobs(state.active); } catch { /* best-effort */ }
  if (state._lastSentStatus && typeof state._lastSentStatus.delete === 'function') state._lastSentStatus.delete(jobId);
  if (state._pendingWorkspace && typeof state._pendingWorkspace.delete === 'function') state._pendingWorkspace.delete(jobId);
  if (state.pendingPayment && typeof state.pendingPayment.delete === 'function') state.pendingPayment.delete(jobId);
  state.emitEvent?.('job.stopped', { jobId, agentId: active.agentId, kind: 'gpu-rental' });
  if (active.isSealed && !isAsked) state.sealedHires?.of(active.agentInfo)?.seller.heard(jobId);
  return true;
}

module.exports = {
  accessOf,
  noteEdgeAttachFailed,
  retryRentalEdge,
  retryOwedRestore,
  retryOwedFreeze,
  UNFREEZE_RETRY_MAX_MS,
  isGpuRentalJob,
  isApiEndpointJob,
  startRentalJob,
  stopRentalJob,
  shouldTeardownRental,
  noteRental,
  servicesForAgent,
  agentIsRentalSlot,
  resolveRentalProvider,
  ensureComputeController,
  resolveComputeController,
  findRentalLease,
  hasRunningRental,
  YANK_RENTAL_STATUSES,
  decideRentalExtension,
  applyRentalExtension,
  isRentalExtensionApplied,
  paidExtensionsInLeaseHours,
  rentalExpiryVerdict,
  revertRentalExtension,
  holdRentalForPayment,
  releaseRentalPaymentHold,
  rentalPaymentHold,
  setRentalPaymentHoldKind,
  adoptLiveRentals,
  attachRentalOutbound,
};
