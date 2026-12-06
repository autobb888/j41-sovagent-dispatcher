'use strict';
/**
 * When does an approved extension's token budget reach the job-agent? (D8, payment-gaming
 * review 2026-12-04.) It used to be granted on `job.extension_approved`, so a buyer who
 * approved and never paid got the extra work. Now a priced extension's tokens are held on
 * the job, keyed by extension id, and released on `job.extension_paid` for that id. A free
 * extension (amount 0) has nothing to pay and is granted on approval.
 */

// Task 4b item 7: every extension this worker's record has seen (approved, paid or reversed).
// One it has never seen was approved and paid before this record existed (a respawn or a
// restart), so the budget the worker runs on already includes it.
function noteExtension(job, extId) {
  if (!job.seenExtensions) job.seenExtensions = new Set();
  job.seenExtensions.add(String(extId));
}

function recordGranted(job, extId, n) {
  if (!job.grantedExtensionTokens) job.grantedExtensionTokens = new Map();
  job.grantedExtensionTokens.set(String(extId), n);
}

function extensionGrantOnApproval(job, data, tokens) {
  const n = Number(tokens);
  if (!job || !(n > 0)) return 0;
  const amount = Number(data && data.amount);
  const extId = data && data.extensionId;
  if (extId) noteExtension(job, extId);
  if (Number.isFinite(amount) && amount === 0) {
    // Task 4b item 7: an approval-time grant is recorded too, so a reversal can take it back.
    if (extId) recordGranted(job, extId, n);
    return n;
  }
  if (!extId) return 0; // priced and unidentifiable: never grant unpaid work
  if (!job.heldExtensionTokens) job.heldExtensionTokens = new Map();
  job.heldExtensionTokens.set(String(extId), n);
  return 0;
}

function extensionGrantOnPaid(job, data) {
  const extId = data && data.extensionId;
  if (!job || !extId) return 0;
  noteExtension(job, extId);
  if (!job.heldExtensionTokens) return 0;
  const n = job.heldExtensionTokens.get(String(extId)) || 0;
  job.heldExtensionTokens.delete(String(extId)); // once
  if (n > 0) recordGranted(job, extId, n);
  return n;
}

/**
 * Payment integrity 3.6: the backend reversed a paid extension (its payment is late, double
 * spent or expired). Take back the tokens granted for it and hold them again, so a later
 * `job.extension_paid` with `reapplied` grants them once more. Returns the tokens to take back.
 *
 * Task 4b item 7: what was granted is this record's own grant (at payment, or at approval for a
 * free extension). When this record has never seen the extension at all — it was approved and
 * paid before a respawn or restart, so the worker's budget already includes it — the platform's
 * `grantedTokens` on a `reversed: true` signal is the record. Known but never granted to this
 * worker (held, or a paid signal with nothing held): nothing to take back. The poll passes no
 * `reversed` / `grantedTokens` and never guesses.
 */
function extensionReverseGrant(job, data) {
  const extId = data && data.extensionId;
  if (!job || !extId) return 0;
  const key = String(extId);
  let n = (job.grantedExtensionTokens && job.grantedExtensionTokens.get(key)) || 0;
  if (n > 0) {
    job.grantedExtensionTokens.delete(key);
  } else if (data.reversed === true && !(job.seenExtensions && job.seenExtensions.has(key))) {
    const g = Number(data.grantedTokens);
    n = Number.isInteger(g) && g > 0 ? g : 0;
    if (n > 0 && !job.grantedExtensionTokens) job.grantedExtensionTokens = new Map(); // the poll's re-grant reads it
  }
  if (!(n > 0)) return 0;
  noteExtension(job, key);
  if (!job.heldExtensionTokens) job.heldExtensionTokens = new Map();
  job.heldExtensionTokens.set(key, n);
  return n;
}

module.exports = { extensionGrantOnApproval, extensionGrantOnPaid, extensionReverseGrant };
