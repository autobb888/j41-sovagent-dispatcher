'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { nextPolledRate } = require('../src/vrsc-rate-poll');
const { getVrscUsdRate } = require('../src/token-budget');

// J41 backend Task 3 (12-04 leftovers, P13): GET /v1/pricing/vrsc-rate now reports `asOf` as the
// real time the rate was set, and answers 503 RATE_UNAVAILABLE when that time is unknown. The
// poller stamped every rate with its own poll time, so a rate set weeks ago looked fresh, and it
// kept the last rate after the platform said it had none. The cache now carries the platform's
// asOf (its age is what the container's 24h staleness check measures), and a 503 clears it.

const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const SET_AT = '2026-12-06T08:00:00.000Z';
const ok = (over = {}) => ({ rate: { usdPerVrsc: 0.47, asOf: SET_AT, source: 'manual', ttlSeconds: 300, ...over } });
const http = (statusCode, code) => ({ error: Object.assign(new Error(`HTTP ${statusCode}`), { statusCode, code }) });

test('a good rate is cached with the platform asOf, not the poll time', () => {
  const r = nextPolledRate(null, ok(), NOW);
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.next, { usdPerVrsc: 0.47, at: Date.parse(SET_AT) });
});

test('a 503 RATE_UNAVAILABLE clears the cached rate (the platform has no rate)', () => {
  const prev = { usdPerVrsc: 0.47, at: Date.parse(SET_AT) };
  const r = nextPolledRate(prev, http(503, 'RATE_UNAVAILABLE'), NOW);
  assert.equal(r.status, 'unavailable');
  assert.equal(r.next, null);
});

test('an unreachable platform keeps the last rate; its own asOf still ages it out', () => {
  const prev = { usdPerVrsc: 0.47, at: Date.parse(SET_AT) };
  for (const outcome of [{ error: new Error('fetch failed') }, http(502, 'HTTP_ERROR'), http(404, 'NOT_FOUND')]) {
    const r = nextPolledRate(prev, outcome, NOW);
    assert.equal(r.status, 'unreachable');
    assert.equal(r.next, prev);
  }
});

test('a rate with no usable asOf is not cached (unknown age fails closed)', () => {
  for (const asOf of [undefined, null, '', 'yesterday', 12345]) {
    const r = nextPolledRate({ usdPerVrsc: 0.5, at: NOW - 1000 }, ok({ asOf }), NOW);
    assert.equal(r.status, 'malformed', String(asOf));
    assert.equal(r.next, null);
  }
});

test('an asOf in the future is refused; clock skew within a minute is clamped to now', () => {
  assert.equal(nextPolledRate(null, ok({ asOf: new Date(NOW + 10 * 60_000).toISOString() }), NOW).next, null);
  assert.deepEqual(nextPolledRate(null, ok({ asOf: new Date(NOW + 30_000).toISOString() }), NOW).next, { usdPerVrsc: 0.47, at: NOW });
});

test('an empty or non-positive rate is not cached', () => {
  for (const rate of [null, undefined, {}, { usdPerVrsc: 0, asOf: SET_AT }, { usdPerVrsc: -1, asOf: SET_AT }, { usdPerVrsc: 'x', asOf: SET_AT }]) {
    const r = nextPolledRate({ usdPerVrsc: 0.5, at: NOW - 1000 }, { rate }, NOW);
    assert.equal(r.status, 'malformed');
    assert.equal(r.next, null);
  }
});

test('wired to the container check: a rate set more than 24h ago prices nothing', () => {
  const old = nextPolledRate(null, ok({ asOf: new Date(Date.now() - 25 * 3600_000).toISOString() }), Date.now()).next;
  const env = { J41_VRSC_USD_RATE: String(old.usdPerVrsc), J41_VRSC_USD_RATE_AT: String(old.at), J41_VRSC_RATE_MAX_AGE_MS: String(24 * 3600_000) };
  assert.equal(getVrscUsdRate(env), null);
  const fresh = nextPolledRate(null, ok({ asOf: new Date(Date.now() - 3600_000).toISOString() }), Date.now()).next;
  assert.equal(getVrscUsdRate({ ...env, J41_VRSC_USD_RATE_AT: String(fresh.at) }).rate, 0.47);
});

test('cli.js polls through nextPolledRate and stamps the container from its result', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/cli.js'), 'utf8');
  // Task 4b item 9: one poll lives in pollVrscRateOnce (nowMs = Date.now() unless a test passes one).
  const poller = src.slice(src.indexOf('async function pollVrscRateOnce'), src.indexOf('function stopVrscRatePoller'));
  assert.match(poller, /async function pollVrscRateOnce\(client, nowMs = Date\.now\(\)\)/);
  assert.match(poller, /nextPolledRate\(_polledVrscRate, \{ rate \}, nowMs, maxAge\)/);
  assert.match(poller, /nextPolledRate\(_polledVrscRate, \{ error: e \}, nowMs\)/);
  assert.doesNotMatch(poller, /at: Date\.now\(\)/);
});
