'use strict';

const { polledRateRecord } = require('./token-budget.js');

/**
 * One poll of the platform's GET /v1/pricing/vrsc-rate, folded into the cached rate: the only
 * place that decides what the cache becomes.
 *
 * The cache is a token-budget.polledRateRecord: { usdPerVrsc, at, source, neverStale }, where `at`
 * is when the platform says the rate was set (its `asOf`), never when we polled. buildContainerEnv
 * stamps `at` into J41_VRSC_USD_RATE_AT and token-budget.js refuses a rate older than
 * rate_max_age_ms (default 30 min), so the age the container sees is the rate's real age. (J41
 * backend Task 3, P13: the platform used to send asOf = now and we used to stamp the poll time, so
 * a rate set weeks ago looked fresh.) Only the platform's fixed testnet parity never ages.
 *
 * - A good rate with a usable asOf is cached. Clock skew up to a minute is clamped to now; an
 *   asOf further ahead, or none at all, is an unknown age and caches nothing (fail closed).
 * - 503 means the platform has no rate (none set, no known set time, or parity mode ended): the
 *   cache is cleared, whatever was in it. A parity record never ages, so keeping it would price on
 *   1 VRSC = 1 USD forever.
 * - Any other failure (unreachable, other HTTP error) keeps the last rate. Its own asOf still
 *   ages it out of use; we never extend its life.
 * - Task 4b item 9: a good rate older than `maxAgeMs` (the [budget].rate_max_age_ms the
 *   container enforces) is 'stale'. It is still cached with its real asOf (the container
 *   refuses it by that age), but it is not reported as a healthy rate.
 *
 * Returns { next, status } with status 'ok' | 'stale' | 'malformed' | 'unavailable' | 'unreachable'.
 */
const ASOF_MAX_SKEW_MS = 60_000;

function nextPolledRate(prev, outcome, nowMs, maxAgeMs = 0) {
  if (outcome && outcome.error) {
    if (outcome.error.statusCode === 503 || outcome.error.code === 'RATE_UNAVAILABLE') return { next: null, status: 'unavailable' };
    return { next: prev, status: 'unreachable' };
  }
  const rate = outcome && outcome.rate;
  const next = polledRateRecord(rate, nowMs);
  if (!next) return { next: null, status: 'malformed' };
  if (next.neverStale) return { next, status: 'ok' };
  if (Date.parse(rate.asOf) > nowMs + ASOF_MAX_SKEW_MS) return { next: null, status: 'malformed' };
  if (maxAgeMs > 0 && nowMs - next.at > maxAgeMs) return { next, status: 'stale' };
  return { next, status: 'ok' };
}

module.exports = { nextPolledRate, ASOF_MAX_SKEW_MS };
