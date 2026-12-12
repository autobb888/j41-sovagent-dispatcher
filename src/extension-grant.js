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
  return n;
}

module.exports = { extensionGrantOnApproval, extensionGrantOnPaid };
