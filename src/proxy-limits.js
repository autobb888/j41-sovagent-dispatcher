'use strict';
/**
 * What one buyer may use of a model at a time: what its seller promises in the listing, and nothing else. Where the listing names no limit, there is
 * none here either.
 *
 * `[proxy]` of config.toml can name limits too (calls a second, calls at once, tokens in an answer). No buyer can read those, so they hold only for a
 * listing in the form of before, and only where the seller wrote them there themselves. An offer is kept to as it stands.
 *
 * Calls and tokens are counted over the last 60 seconds, in memory: after a new start a buyer begins with none.
 */
const { checkRate } = require('./proxy-rate-limiter');

const NAMES = ['requestsPerMinute', 'tokensPerMinute', 'atOnce', 'tokensPerAnswer'];
const isCount = (n) => Number.isFinite(n) && n >= 1;

/** The limits that hold: `said` as the listing says them, `isOffer` whether it is an offer, `proxy` the settings of this computer. None: null. */
function limitsHeld({ said, isOffer = false, proxy = {} }) {
  const its = Object.fromEntries(NAMES.map((name) => [name, isCount(Number(said?.[name])) ? Math.floor(Number(said[name])) : null]));
  if (isOffer) return { ...its, own: null };
  const own = (n) => (isCount(Number(n)) ? Math.floor(Number(n)) : null);
  return {
    ...its, atOnce: its.atOnce ?? own(proxy.max_inflight_per_buyer), tokensPerAnswer: its.tokensPerAnswer ?? own(proxy.max_output_tokens_cap),
    own: Number(proxy.rate_limit_rps) > 0 ? { ...proxy, rate_limit_burst: own(proxy.rate_limit_burst) ?? Math.max(1, Math.ceil(proxy.rate_limit_rps)) } : null,
  };
}

/** The limits that a listing names, as Junction41 has it (`service`). `local`: this computer's copy, which counts only for a listing of before that is without them there. */
function listedLimits(service, { isOffer, local }) {
  const its = service?.says?.limits ?? service?.rateLimits;
  return its && Object.keys(its).length ? its : (!isOffer && local) || {};
}

/** What to tell a seller whose own settings don't hold for their offer, or null. */
function unheardOf(proxy = {}) {
  const set = ['rate_limit_rps', 'max_inflight_per_buyer', 'max_output_tokens_cap'].filter((name) => Number(proxy[name]) > 0);
  return set.length ? `${set.join(', ')} under [proxy] in config.toml: no buyer can read that, so it doesn't hold for an offer. Put the limits into the listing: j41-dispatcher api-setup --help names them` : null;
}

/** What to tell the seller of a listing of before for which nothing is said: until 3.1 this program held it to numbers of its own. Or null. */
function noLimits(held, isOffer) {
  if (isOffer || Object.values(held).some(Boolean)) return null;
  return 'no limit holds for what one buyer may use of it at a time. Up to version 3.1 this program held every buyer to 10 calls a second, 4 at once and 200,000 tokens an answer, and no listing said so. Put your own into the listing: j41-dispatcher api-setup --help names them';
}

const MINUTE = 60;
const _used = new Map(); // seller and buyer → second → { calls, tokens }
const keyOf = (agentId, buyer) => `${agentId.length}:${agentId}:${buyer}`;
let _clearedAt = 0;

/** The seconds of the last minute in which this buyer used something. */
function lastMinute(key, second) {
  const its = _used.get(key) ?? new Map();
  for (const at of its.keys()) if (at <= second - MINUTE) its.delete(at);
  return its;
}
function add(agentId, buyer, what, n, now) {
  const second = Math.floor(now / 1000);
  if (second - _clearedAt >= MINUTE) { // who used nothing for a minute leaves no trace
    _clearedAt = second;
    for (const [key] of _used) if (!lastMinute(key, second).size) _used.delete(key);
  }
  const key = keyOf(agentId, buyer);
  const its = lastMinute(key, second);
  const at = its.get(second) ?? { calls: 0, tokens: 0 };
  at[what] += n;
  its.set(second, at);
  _used.set(key, its);
}

/** In how many seconds less than `most` is used in a minute, or 0 where that is so now. */
function waitFor(its, what, most, now) {
  let sum = 0;
  for (const at of its.values()) sum += at[what];
  if (sum < most) return 0;
  for (const [second, at] of its) { // the oldest first
    sum -= at[what];
    if (sum < most) return Math.max(1, second + MINUTE - Math.floor(now / 1000));
  }
  return MINUTE;
}

/** May this buyer call now? `null`, and the call counts, or { limit, most, retryAfterSec }: which limit is used up. */
function overLimit(agentId, buyer, limits, now = Date.now()) {
  const its = lastMinute(keyOf(agentId, buyer), Math.floor(now / 1000));
  for (const [limit, what] of [['requestsPerMinute', 'calls'], ['tokensPerMinute', 'tokens']]) {
    const wait = limits[limit] ? waitFor(its, what, limits[limit], now) : 0;
    if (wait) return { limit, most: limits[limit], retryAfterSec: wait };
  }
  if (limits.own) {
    const rate = checkRate(agentId, buyer, limits.own);
    if (!rate.allowed) return { limit: 'rate_limit_rps', most: limits.own.rate_limit_rps, retryAfterSec: rate.retryAfterSec };
  }
  add(agentId, buyer, 'calls', 1, now);
  return null;
}

/** The tokens that a call used, once they are known. */
const noteTokens = (agentId, buyer, tokens, now = Date.now()) => { if (tokens > 0) add(agentId, buyer, 'tokens', tokens, now); };

const _reset = () => { _used.clear(); _clearedAt = 0; };

module.exports = { limitsHeld, listedLimits, noLimits, unheardOf, overLimit, noteTokens, _reset, _size: () => _used.size };
