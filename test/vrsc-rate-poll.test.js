'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-rate-poll-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';
const { nextPolledRate } = require('../src/vrsc-rate-poll');
const { getVrscUsdRate } = require('../src/token-budget');

// J41 backend Task 3 (12-04 leftovers, P13): GET /v1/pricing/vrsc-rate now reports `asOf` as the
// real time the rate was set, and answers 503 RATE_UNAVAILABLE when that time is unknown. The
// poller stamped every rate with its own poll time, so a rate set weeks ago looked fresh, and it
// kept the last rate after the platform said it had none. The cache now carries the platform's
// asOf (its age is what the container's staleness check measures), and a 503 clears it.

const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const SET_AT = '2026-12-06T08:00:00.000Z';
const ok = (over = {}) => ({ rate: { usdPerVrsc: 0.47, asOf: SET_AT, source: 'manual', ttlSeconds: 300, ...over } });
const http = (statusCode, code) => ({ error: Object.assign(new Error(`HTTP ${statusCode}`), { statusCode, code }) });

test('a good rate is cached with the platform asOf, not the poll time', () => {
  const r = nextPolledRate(null, ok(), NOW);
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.next, { usdPerVrsc: 0.47, at: Date.parse(SET_AT), source: 'manual', neverStale: false });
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
  assert.deepEqual(nextPolledRate(null, ok({ asOf: new Date(NOW + 30_000).toISOString() }), NOW).next, { usdPerVrsc: 0.47, at: NOW, source: 'manual', neverStale: false });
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

// Through cli.pollVrscRateOnce and buildContainerEnv (this was a scan of the poller's source).
test('cli: a poll caches the platform asOf, judged at the poll\'s own clock, and the container is stamped from it', async () => {
  const cli = require('../src/cli.js');
  cli._resetVrscRatePoll();
  const pollAt = Date.parse('2020-01-01T12:00:00.000Z'); // far from the wall clock on purpose
  const asOf = '2020-01-01T11:45:00.000Z'; // inside the 30 min a live rate lasts
  let body = { usdPerVrsc: 0.42, asOf, source: 'manual', ttlSeconds: 120 };
  const fake = { async getVrscUsdRate() { if (body instanceof Error) throw body; return body; } };
  const lines = [];
  const orig = { log: console.log, warn: console.warn };
  console.log = console.warn = (...a) => lines.push(a.join(' '));
  let nextMs;
  try { nextMs = await cli.pollVrscRateOnce(fake, pollAt); } finally { Object.assign(console, orig); }
  assert.equal(nextMs, 120_000, 'polls again after the platform ttl');
  assert.ok(lines.some((l) => /VRSC\/USD = 0\.42/.test(l)), lines.join('\n'));
  assert.ok(!lines.some((l) => /stale/i.test(l)), '15 minutes old at the poll\'s clock is current');
  const env = cli.buildContainerEnv({ id: 'job-rate' }, { id: 'agent-rate', identity: 'rate@' }, {}, 'canary', path.join(TEST_HOME, 'job'), path.join(TEST_HOME, 'keys.json'));
  assert.equal(env.J41_VRSC_USD_RATE, '0.42');
  assert.equal(env.J41_VRSC_USD_RATE_AT, String(Date.parse(asOf)), 'stamped with the platform asOf, not the poll time');
  // 503 RATE_UNAVAILABLE clears it: the container gets no rate.
  body = Object.assign(new Error('HTTP 503'), { statusCode: 503, code: 'RATE_UNAVAILABLE' });
  console.log = console.warn = () => {};
  try { await cli.pollVrscRateOnce(fake, pollAt); } finally { Object.assign(console, orig); }
  const cleared = cli.buildContainerEnv({ id: 'job-rate' }, { id: 'agent-rate', identity: 'rate@' }, {}, 'canary', path.join(TEST_HOME, 'job'), path.join(TEST_HOME, 'keys.json'));
  assert.equal(cleared.J41_VRSC_USD_RATE, undefined);
  cli._resetVrscRatePoll();
});
