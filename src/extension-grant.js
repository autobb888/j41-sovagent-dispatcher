'use strict';
/**
 * When does an approved extension's token budget reach the job-agent? (D8, payment-gaming
 * review 2026-12-04.) It used to be granted on `job.extension_approved`, so a buyer who
 * approved and never paid got the extra work. Now a priced extension's tokens are held on
 * the job, keyed by extension id, and released on `job.extension_paid` for that id. A free
 * extension (amount 0) has nothing to pay and is granted on approval.
 */

function extensionGrantOnApproval(job, data, tokens) {
  const n = Number(tokens);
  if (!job || !(n > 0)) return 0;
  const amount = Number(data && data.amount);
  if (Number.isFinite(amount) && amount === 0) return n;
  const extId = data && data.extensionId;
  if (!extId) return 0; // priced and unidentifiable: never grant unpaid work
  if (!job.heldExtensionTokens) job.heldExtensionTokens = new Map();
  job.heldExtensionTokens.set(String(extId), n);
  return 0;
}

function extensionGrantOnPaid(job, data) {
  const extId = data && data.extensionId;
  if (!job || !extId || !job.heldExtensionTokens) return 0;
  const n = job.heldExtensionTokens.get(String(extId)) || 0;
  job.heldExtensionTokens.delete(String(extId)); // once
  if (n > 0) {
    if (!job.grantedExtensionTokens) job.grantedExtensionTokens = new Map();
    job.grantedExtensionTokens.set(String(extId), n);
  }
  return n;
}

/**
 * Payment integrity 3.6: the backend reversed a paid extension (its payment is late, double
 * spent or expired). Take back the tokens granted for it and hold them again, so a later
 * `job.extension_paid` with `reapplied` grants them once more. Returns the tokens to take back.
 */
function extensionReverseGrant(job, data) {
  const extId = data && data.extensionId;
  if (!job || !extId || !job.grantedExtensionTokens) return 0;
  const n = job.grantedExtensionTokens.get(String(extId)) || 0;
  if (!(n > 0)) return 0;
  job.grantedExtensionTokens.delete(String(extId));
  if (!job.heldExtensionTokens) job.heldExtensionTokens = new Map();
  job.heldExtensionTokens.set(String(extId), n);
  return n;
}

module.exports = { extensionGrantOnApproval, extensionGrantOnPaid, extensionReverseGrant };
