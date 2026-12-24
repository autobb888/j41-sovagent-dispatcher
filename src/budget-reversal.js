'use strict';
/**
 * Task 4b item 7: the worker's side of a reversed extension payment.
 *
 * `budget_decreased { tokens, extensionId }` — the extension's payment was reversed (late,
 * double spent or expired): take its tokens back from the live budget, never below what has
 * already been spent (Executor.decreaseBudget). Tokens already used cannot come back; that
 * shortfall is remembered per extension and reported. At the floor the budget equals usage:
 * the job is at its limit and delivers the work done so far, as on any exhausted budget.
 *
 * `budget_increased { additionalTokens, extensionId }` — a grant. When it re-grants a reversed
 * extension (job.extension_paid reapplied), only what was taken back is given again: the buyer
 * paid for the extension once, and the shortfall was already used inside it.
 *
 * Either comes with an `amount` in place of the number where the buyer asked: `count(amount)` says how many tokens that is.
 * `counted` keeps it for each extension, so that what goes back is what was given, also when the rate has moved since.
 */
function tokensIn(data, name, { count, counted } = {}) {
  const named = Number(data && data[name]) || 0;
  if (named > 0 || !count || !(Number(data && data.amount) > 0)) return named;
  const key = String(data.extensionId);
  if (!counted.has(key)) counted.set(key, count(Number(data.amount)));
  return counted.get(key);
}

function applyBudgetDecrease(executor, shortfalls, data, more) {
  const tokens = tokensIn(data, 'tokens', more);
  const extId = data && data.extensionId != null ? String(data.extensionId) : null;
  if (!executor || typeof executor.decreaseBudget !== 'function' || !(tokens > 0)) return { removed: 0, shortfall: 0, line: null };
  const r = executor.decreaseBudget(tokens) || {};
  const removed = Number(r.removed) || 0;
  const shortfall = Number(r.shortfall) || 0;
  const label = extId ? `Extension ${extId.substring(0, 8)}` : 'An extension';
  let line = `💸 [IPC] ${label} payment reversed: took back ${removed} of ${tokens} tokens`;
  if (shortfall > 0) {
    if (extId && shortfalls) shortfalls.set(extId, (shortfalls.get(extId) || 0) + shortfall);
    const spent = executor.getTokenUsage ? executor.getTokenUsage().totalTokens : '?';
    line += `; ${shortfall} were already used, so the budget now equals the ${spent} tokens spent. `
      + 'The job is at its limit and delivers the work done so far.';
  }
  return { removed, shortfall, line };
}

function applyBudgetIncrease(executor, shortfalls, data, more) {
  let add = tokensIn(data, 'additionalTokens', more);
  const extId = data && data.extensionId != null ? String(data.extensionId) : null;
  let line = null;
  if (extId && shortfalls && shortfalls.has(extId)) {
    const owed = shortfalls.get(extId);
    shortfalls.delete(extId);
    const give = Math.max(0, add - owed);
    line = `💰 [IPC] Extension ${extId.substring(0, 8)} re-paid: ${give} of ${add} tokens back (${Math.min(owed, add)} were used before its payment was reversed)`;
    add = give;
  }
  if (executor && typeof executor.increaseBudget === 'function' && add > 0) executor.increaseBudget(add);
  return { added: add, line };
}

module.exports = { applyBudgetDecrease, applyBudgetIncrease };
