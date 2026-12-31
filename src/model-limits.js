'use strict';
/**
 * How much of a model one buyer may use at a time, as its seller says it in the listing. What the seller doesn't say isn't promised, and no limit of ours
 * takes its place.
 */
const { limitsLine } = require('@junction41/sovagent-sdk/dist/offers/index.js');

/** Each limit: its name in a listing, the option that sets it, and the question for it. */
const LIMITS = [
  { field: 'requestsPerMinute', option: 'rpm', flag: '--rpm', asks: 'Calls a minute for each buyer' },
  { field: 'tokensPerMinute', option: 'tpm', flag: '--tpm', asks: 'Tokens a minute for each buyer' },
  { field: 'atOnce', option: 'atOnce', flag: '--at-once', asks: 'Calls at the same time for each buyer' },
  { field: 'tokensPerAnswer', option: 'tokensPerAnswer', flag: '--tokens-per-answer', asks: 'Tokens in one answer' },
];

/** One limit as it was typed: a whole number, or undefined where nothing was. Throws a sentence for anything else. */
function limitIn(typed, what) {
  const text = String(typed ?? '').trim();
  if (!text) return undefined;
  if (!/^[1-9]\d{0,8}$/.test(text)) throw Object.assign(new Error(`${what} is a whole number of 1 or more, or nothing where you promise none.`), { code: 'LIMIT_INVALID' });
  return Number(text);
}

/** The limits out of what was typed for each `option`: only those that the seller says. Undefined: none. */
function limitsIn(typed) {
  const said = LIMITS.map(({ field, option, flag }) => [field, limitIn(typed[option], flag)]).filter(([, value]) => value !== undefined);
  return said.length ? Object.fromEntries(said) : undefined;
}

/** Asks for each limit. Nothing typed is no limit, and `now` stands there as what holds. `ask(question)` gives the text. */
async function askLimits(ask, now = {}) {
  const typed = {};
  for (const { field, option, asks } of LIMITS) {
    typed[option] = await ask({ message: `${asks} (empty: you promise no limit):`, default: now?.[field] === undefined ? undefined : String(now[field]), validate: (v) => { try { limitIn(v, asks); return true; } catch (e) { return e.message; } } });
  }
  return limitsIn(typed);
}

module.exports = { LIMITS, askLimits, limitIn, limitsIn, limitsLine };
