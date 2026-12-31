'use strict';
/** What one buyer may use of a model at a time: what the listing says, and no limit of ours. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { limitsHeld, listedLimits, noLimits, overLimit, unheardOf, noteTokens, _reset, _size } = require('../src/proxy-limits');

const SEC = 1000;
const T0 = 1_800_000_000_000;

test('a listing that names no limit has none here; the settings of this computer hold only for a listing of before', () => {
  const none = { requestsPerMinute: null, tokensPerMinute: null, atOnce: null, tokensPerAnswer: null, own: null };
  assert.deepEqual(limitsHeld({ said: undefined }), none);
  assert.deepEqual(limitsHeld({ said: { requestsPerMinute: 0, atOnce: 'many' } }), none);
  const proxy = { rate_limit_rps: 2, max_inflight_per_buyer: 3, max_output_tokens_cap: 100 };
  assert.deepEqual(limitsHeld({ said: { atOnce: 9 }, isOffer: true, proxy }), { ...none, atOnce: 9 });
  assert.deepEqual(limitsHeld({ said: { atOnce: 9 }, proxy }), { ...none, atOnce: 9, tokensPerAnswer: 100, own: { ...proxy, rate_limit_burst: 2 } }, 'what the listing says goes first');
  for (let i = 0; i < 1000; i += 1) assert.equal(overLimit('a', 'b', none, T0), null);
  _reset();
});

test('calls a minute: as many as it says in any 60 seconds, then the buyer hears in how many seconds the next one goes', () => {
  _reset();
  const limits = limitsHeld({ said: { requestsPerMinute: 3 }, isOffer: true });
  const at = (s) => overLimit('a', 'b', limits, T0 + s * SEC);
  assert.deepEqual([at(0), at(10), at(20)], [null, null, null]);
  assert.deepEqual(at(30), { limit: 'requestsPerMinute', most: 3, retryAfterSec: 30 });
  assert.equal(overLimit('a', 'other', limits, T0 + 30 * SEC), null, 'each buyer for themselves');
  assert.equal(overLimit('other', 'b', limits, T0 + 30 * SEC), null, 'and with each seller');
  assert.equal(at(60), null, 'a call that was refused didn\'t count');
  assert.equal(at(61).retryAfterSec, 9);
});

test('tokens a minute: counted once an answer is there', () => {
  _reset();
  const limits = limitsHeld({ said: { tokensPerMinute: 1000 }, isOffer: true });
  const at = (s) => overLimit('a', 'b', limits, T0 + s * SEC);
  assert.equal(at(0), null);
  noteTokens('a', 'b', 999, T0 + SEC);
  assert.equal(at(2), null);
  noteTokens('a', 'b', 500, T0 + 5 * SEC);
  assert.deepEqual(at(6), { limit: 'tokensPerMinute', most: 1000, retryAfterSec: 55 });
  assert.equal(at(61), null);
});

test('who used nothing for a minute leaves no trace', () => {
  _reset();
  const limits = limitsHeld({ said: { requestsPerMinute: 3 }, isOffer: true });
  for (let i = 0; i < 500; i += 1) overLimit('a', `b${i}`, limits, T0);
  assert.equal(_size(), 500);
  overLimit('a', 'last', limits, T0 + 120 * SEC);
  assert.equal(_size(), 1);
});

test('which limits a listing names: an offer its own and nothing from this computer, a listing of before also what stands here', () => {
  const local = { requestsPerMinute: 60 };
  assert.deepEqual(listedLimits({ says: { limits: { atOnce: 2 } }, rateLimits: { atOnce: 9 } }, { isOffer: true, local }), { atOnce: 2 });
  assert.deepEqual(listedLimits({ says: { limits: null }, rateLimits: null }, { isOffer: true, local }), {});
  assert.deepEqual([listedLimits({ rateLimits: { atOnce: 9 } }, { local }), listedLimits({}, { local }), listedLimits({}, {})], [{ atOnce: 9 }, local, {}]);
  assert.equal(unheardOf({ rate_limit_rps: 0, upstream_timeout_ms: 5 }), null);
  assert.match(unheardOf({ rate_limit_rps: 5, max_inflight_per_buyer: 2 }), /^rate_limit_rps, max_inflight_per_buyer under \[proxy\]/);
  assert.match(noLimits(limitsHeld({ said: {} }), false), /no limit holds.*10 calls a second, 4 at once and 200,000 tokens an answer.*api-setup --help/);
  assert.deepEqual([noLimits(limitsHeld({ said: {} }), true), noLimits(limitsHeld({ said: { atOnce: 2 } }), false), noLimits(limitsHeld({ said: {}, proxy: { rate_limit_rps: 5 } }), false)], [null, null, null]);
  const cli = require('./helpers/cli-source').cliSource();
  assert.match(cli, /const aboutLimits = isOffer \? unheardOf\(cfg\.proxy\) : noLimits\(limitsHeld\(\{ said: rateLimits, isOffer, proxy: cfg\.proxy \}\), isOffer\);\n\s+if \(aboutLimits\) console\.log/);
  assert.match(cli, /listedLimits\(apiSvc, \{ isOffer, local: localCfg\.rateLimits \}\)[\s\S]{0,6000}isOffer,\n\s+limitsOf: \(jobId\) => \{ const its = limitsOfHire\(DISPATCHER_DIR, jobId\)/, 'the program hands both to the proxy');
});
