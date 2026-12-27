'use strict';
/**
 * When does an approved extension's token budget reach the job-agent? (D8, payment-gaming
 * review 2026-12-04.) It used to be granted on `job.extension_approved`, so a buyer who
 * approved and never paid got the extra work. Now a priced extension's tokens are held on
 * the job, keyed by extension id, and released on `job.extension_paid` for that id. A free
 * extension (amount 0) has nothing to pay and is granted on approval.
 *
 * What an extension brings is a number of tokens only where this sovagent asked for it and named the number. For any other it is
 * `{ amount }`: the worker counts what that amount buys (token-budget.js, tokensForMore), because it knows its model and the rate.
 * The number that a buyer writes beside their request is never used.
 */

const amountOf = (data) => { const n = Number(data && data.amount); return n > 0 && Number.isFinite(n) ? n : 0; };

/** The message to the worker for what an extension brings, or takes back again. */
const budgetMessage = (type, brings, extensionId) => ({
  type,
  data: { ...(typeof brings === 'object' ? { amount: brings.amount } : { [type === 'budget_increased' ? 'additionalTokens' : 'tokens']: brings }), extensionId },
});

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

/** @param {number} tokens - the number in this sovagent's own request; 0 when it has none, or the buyer asked */
function extensionGrantOnApproval(job, data, tokens) {
  const amount = Number(data && data.amount);
  const n = Number(tokens) > 0 ? Number(tokens) : amountOf(data) && { amount };
  if (!job || !n) return 0;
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
  if (n) recordGranted(job, extId, n);
  return n;
}

/**
 * Payment integrity 3.6: the backend reversed a paid extension (its payment is late, double
 * spent or expired). Take back the tokens granted for it and hold them again, so a later
 * `job.extension_paid` with `reapplied` grants them once more. Returns the tokens to take back.
 *
 * Task 4b item 7: what was granted is this record's own grant (at payment, or at approval for a
 * free extension). When this record has never seen the extension at all — it was approved and
 * paid before a respawn or restart, so the worker's budget already includes it, counted by its
 * amount — the amount on a `reversed: true` signal goes back (without one, its `grantedTokens`). Known but never granted to this
 * worker (held, or a paid signal with nothing held): nothing to take back. The poll passes no
 * `reversed` / `grantedTokens` and never guesses.
 */
function extensionReverseGrant(job, data) {
  const extId = data && data.extensionId;
  if (!job || !extId) return 0;
  const key = String(extId);
  let n = (job.grantedExtensionTokens && job.grantedExtensionTokens.get(key)) || 0;
  if (n) {
    job.grantedExtensionTokens.delete(key);
  } else if (data.reversed === true && !(job.seenExtensions && job.seenExtensions.has(key))
    && job.paidAtSpawn instanceof Set && job.paidAtSpawn.has(key)) {
    // Fix round 1 (M2): only an extension that was paid when this worker spawned is in its budget.
    const g = Number(data.grantedTokens);
    n = amountOf(data) ? { amount: amountOf(data) } : Number.isInteger(g) && g > 0 ? g : 0;
    if (n && !job.grantedExtensionTokens) job.grantedExtensionTokens = new Map(); // the poll's re-grant reads it
  }
  if (!n) return 0;
  noteExtension(job, key);
  if (!job.heldExtensionTokens) job.heldExtensionTokens = new Map();
  job.heldExtensionTokens.set(key, n);
  return n;
}

/**
 * Fix round 1 (M2): the extensions a labour worker's budget was built on. The budget comes from
 * job.amount at spawn, and Junction41 raises job.amount in the same moment in which it marks an
 * extension as 'paid', so the spawn amount includes exactly the extensions
 * paid when that job object was read. Read the list, then the job again: only if the job's amount
 * still equals the spawn amount are the listed paid extensions known to be in the budget. A stale
 * spawn job (a reactivation-queue copy from pause time, an extension paid since) or an unreadable
 * API records none: the fallback then never takes back tokens the worker might not have had.
 * Rework invoices buy no tokens (and their signals never reach the token reversal).
 * `unseen`: the ids of those whose payment nobody here has seen. `job.amount` is without them, and they get their tokens once it is.
 */
async function paidExtensionsAtSpawn(client, job, unseen = new Set()) {
  const id8 = String(job && job.id).substring(0, 8);
  try {
    const list = await client.getExtensions(job.id);
    const now = await client.getJob(job.id);
    const all = (list || []).filter((e) => e && e.status === 'paid' && e.kind !== 'rework' && e.id);
    const paid = all.filter((e) => !unseen.has(String(e.id)));
    // The job's copy may be older than its last payments (a hire that a stop set aside). The newest ones that make up the
    // difference aren't in the budget, and get their tokens from the next poll.
    const cents = (n) => Math.round(Number(n) * 1e8);
    paid.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    let since = now ? cents(now.amount) - cents(job.amount) - all.filter((e) => unseen.has(String(e.id))).reduce((sum, e) => sum + cents(e.amount), 0) : NaN;
    while (since > 0 && paid.length) since -= cents(paid.pop().amount);
    if (since !== 0) {
      console.warn(`[Extension] ${id8}: paid extensions not recorded at spawn — the job amount moved since it was read (${job.amount} → ${now && now.amount}); a reversed extension's tokens are taken back only from this worker's own grants`);
      return null;
    }
    if (paid.length + unseen.size < all.length) console.log(`[Extension] ${id8}: paid extensions that came after the job was read bring their tokens with the next poll`);
    return new Set(paid.map((e) => String(e.id)));
  } catch (e) {
    console.warn(`[Extension] ${id8}: paid extensions not recorded at spawn (${(e && e.message) || e}); a reversed extension's tokens are taken back only from this worker's own grants`);
    return null;
  }
}

/** Would this extension, which is paid, bring its tokens now? Not where this worker has them already, or where nobody knows whether it has. */
const isPaidDue = (job, id) => !job.grantedExtensionTokens?.has(id) && (job.heldExtensionTokens?.has(id) || (job.paidAtSpawn instanceof Set && !job.paidAtSpawn.has(id)));

/**
 * The same from the list of the job's extensions, for a dispatcher that gets no webhooks, or missed one. Asked at each poll;
 * gives each extension's tokens once, whichever of the two hears of it first.
 * @param {object} ext - as GET /v1/jobs/:id/extensions has it
 */
function extensionGrantFromList(job, ext) {
  const id = String(ext.id);
  const { iAddress, identity } = job.agentInfo ?? {};
  const isOwn = !!ext.requester && [iAddress, identity].includes(ext.requester);
  const tokens = isOwn ? Number(ext.estimatedTokens) || 0 : 0;
  if (ext.status === 'approved') {
    if (job.seenExtensions?.has(id)) return 0;
    return extensionGrantOnApproval(job, { extensionId: id, amount: ext.amount }, tokens);
  }
  if (ext.status !== 'paid' || !isPaidDue(job, id)) return 0;
  if (!job.heldExtensionTokens?.has(id)) extensionGrantOnApproval(job, { extensionId: id, amount: ext.amount }, tokens); // approved and paid since the last poll
  return extensionGrantOnPaid(job, { extensionId: id });
}

module.exports = { extensionGrantOnApproval, extensionGrantOnPaid, extensionGrantFromList, extensionReverseGrant, paidExtensionsAtSpawn, isPaidDue, budgetMessage };
