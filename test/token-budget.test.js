/**
 * WP-D4 fail-closed discipline: invalid input must produce the most
 * conservative answer (smallest budget, null price) — never unlimited,
 * never free, never a made-up number.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeModelId,
  getModelCost,
  mostExpensiveModelCost,
  getVrscUsdRate,
  vrscToUsd,
  initialTokenBudget,
  wordsForMore,
  reworkBudget,
  tokensForMore,
  priceExtension,
  MIN_TOKEN_BUDGET,
  DEFAULT_FALLBACK_TOKEN_BUDGET,
} = require('../src/token-budget');

// A fresh env per test — the helpers read env explicitly so tests don't
// leak through process.env.
function envWithRate(rate, ageMs = 0, extra = {}) {
  return {
    J41_VRSC_USD_RATE: String(rate),
    J41_VRSC_USD_RATE_AT: String(Date.now() - ageMs),
    ...extra,
  };
}

// ── normalizeModelId ──

test('normalizeModelId strips provider prefixes and maps aliases', () => {
  assert.equal(normalizeModelId('anthropic/claude-sonnet-4-6'), 'claude-sonnet-4.6');
  assert.equal(normalizeModelId('anthropic/claude-opus-4-6'), 'claude-opus-4.6');
  assert.equal(normalizeModelId('moonshotai/kimi-k2.5'), 'kimi-k2');
  assert.equal(normalizeModelId('deepseek-chat'), 'deepseek-v3');
  assert.equal(normalizeModelId('deepseek-ai/deepseek-v4.1-flash'), 'deepseek-v3');
  assert.equal(normalizeModelId('moonshotai/kimi-k3'), 'kimi-k2');
  assert.equal(normalizeModelId('mistral-large-latest'), 'mistral-large-3');
  assert.equal(normalizeModelId('grok-4'), 'grok-4.20');
});

test('normalizeModelId passes through exact table ids', () => {
  assert.equal(normalizeModelId('gpt-4.1'), 'gpt-4.1');
  assert.equal(normalizeModelId('gemini-2.5-flash'), 'gemini-2.5-flash');
});

test('normalizeModelId returns null for unknown or invalid models', () => {
  assert.equal(normalizeModelId('llama-3.3-70b-versatile'), null);
  assert.equal(normalizeModelId('claude-sonnet-4'), null); // the old fake id
  assert.equal(normalizeModelId(''), null);
  assert.equal(normalizeModelId(null), null);
  assert.equal(normalizeModelId(undefined), null);
  assert.equal(normalizeModelId(42), null);
});

// ── getVrscUsdRate / vrscToUsd ──

test('getVrscUsdRate returns the rate when fresh and positive', () => {
  const r = getVrscUsdRate(envWithRate(0.42));
  assert.ok(r);
  assert.equal(r.rate, 0.42);
});

test('getVrscUsdRate fails closed on missing/zero/negative/garbage rates', () => {
  assert.equal(getVrscUsdRate({}), null);
  assert.equal(getVrscUsdRate(envWithRate(0)), null);
  assert.equal(getVrscUsdRate(envWithRate(-1)), null);
  assert.equal(getVrscUsdRate(envWithRate('not-a-number')), null);
  assert.equal(getVrscUsdRate(envWithRate('Infinity')), null);
});

test('getVrscUsdRate fails closed on stale or untimestamped rates', () => {
  const dayAndMore = 25 * 60 * 60 * 1000;
  assert.equal(getVrscUsdRate(envWithRate(0.5, dayAndMore)), null);
  // No timestamp at all — unverifiable, treated as stale
  assert.equal(getVrscUsdRate({ J41_VRSC_USD_RATE: '0.5' }), null);
  // Custom max age is honored
  const e = envWithRate(0.5, 2000, { J41_VRSC_RATE_MAX_AGE_MS: '1000' });
  assert.equal(getVrscUsdRate(e), null);
});

test('vrscToUsd converts with the rate, fails closed without it', () => {
  assert.equal(vrscToUsd(10, envWithRate(0.5)), 5);
  assert.equal(vrscToUsd(10, {}), null);
  assert.equal(vrscToUsd('garbage', envWithRate(0.5)), null);
  assert.equal(vrscToUsd(-1, envWithRate(0.5)), null);
});

// ── initialTokenBudget ──

test('initialTokenBudget prices from job value, rate, and model', () => {
  // 10 VRSC @ $0.50 = $5; spend fraction 0.6 → $3 spendable.
  // gpt-4.1 blended = (0.002+0.008)/2 = $0.005/1k → 600k tokens.
  const { tokens, basis } = initialTokenBudget(
    { model: 'gpt-4.1', amountVrsc: 10 },
    envWithRate(0.5)
  );
  assert.equal(tokens, 600000);
  assert.equal(basis, 'priced:gpt-4.1');
});

test('initialTokenBudget is always finite — no rate means fallback, never unlimited', () => {
  const { tokens, basis } = initialTokenBudget({ model: 'gpt-4.1', amountVrsc: 10 }, {});
  assert.equal(tokens, DEFAULT_FALLBACK_TOKEN_BUDGET);
  assert.match(basis, /fallback/);
  assert.ok(Number.isFinite(tokens));
});

test('deepseek-v4.1-flash is priced as deepseek-v3, not as o3', () => {
  const env = envWithRate(0.5);
  const flash = initialTokenBudget({ model: 'deepseek-ai/deepseek-v4.1-flash', amountVrsc: 0.05 }, env);
  const o3 = initialTokenBudget({ model: 'o3', amountVrsc: 0.05 }, env);
  assert.equal(flash.basis, 'priced:deepseek-v3');
  assert.ok(flash.tokens > o3.tokens);
  assert.ok(flash.tokens > 10000);
});

test('initialTokenBudget: a large payment for an unknown model buys what it would buy of the most expensive one', () => {
  const env = envWithRate(0.5);
  const unknown = initialTokenBudget({ model: 'mystery-model-9000', amountVrsc: 10 }, env);
  const expensive = mostExpensiveModelCost();
  const priced = initialTokenBudget({ model: expensive.model, amountVrsc: 10 }, env);
  assert.equal(unknown.tokens, priced.tokens);
  assert.match(unknown.basis, /conservative/);
});

test('initialTokenBudget never goes below the floor or above on garbage input', () => {
  const tiny = initialTokenBudget({ model: 'o3', amountVrsc: 0.000001 }, envWithRate(0.5));
  assert.ok(tiny.tokens >= MIN_TOKEN_BUDGET);
  const garbage = initialTokenBudget({ model: 'gpt-4.1', amountVrsc: 'NaN-city' }, envWithRate(0.5));
  assert.equal(garbage.tokens, DEFAULT_FALLBACK_TOKEN_BUDGET);
});

test('initialTokenBudget honors explicit spendFraction and rejects invalid env fractions', () => {
  const full = initialTokenBudget(
    { model: 'gpt-4.1', amountVrsc: 10, spendFraction: 1 },
    envWithRate(0.5)
  );
  assert.equal(full.tokens, 1000000); // $5 / $0.005 per 1k
  const bad = initialTokenBudget(
    { model: 'gpt-4.1', amountVrsc: 10 },
    envWithRate(0.5, 0, { J41_BUDGET_SPEND_FRACTION: '7' }) // >1 → default 0.6
  );
  assert.equal(bad.tokens, 600000);
});

test('initialTokenBudget fallback is configurable but floored', () => {
  const { tokens } = initialTokenBudget(
    { model: 'gpt-4.1', amountVrsc: 10 },
    { J41_FALLBACK_TOKEN_BUDGET: '10' } // below floor, no rate
  );
  assert.equal(tokens, MIN_TOKEN_BUDGET);
});

// ── priceExtension ──

test('priceExtension uses the observed input:output ratio, not 50/50', () => {
  const env = envWithRate(0.5);
  // 90% input history → 90/10 split on the extension
  const skewed = priceExtension({
    model: 'gpt-4.1',
    usage: { promptTokens: 9000, completionTokens: 1000 },
    additionalTokens: 10000,
    markupPercent: 15,
  }, env);
  assert.equal(skewed.inputShare, 0.9);
  // gpt-4.1: 9k input × $0.002 + 1k output × $0.008 = $0.026 → ×1.15 = $0.0299
  assert.ok(Math.abs(skewed.amountUsd - 0.0299) < 1e-9);
  assert.ok(Math.abs(skewed.amountVrsc - 0.0598) < 1e-9);

  // No usage yet → even split
  const even = priceExtension({
    model: 'gpt-4.1', usage: {}, additionalTokens: 10000, markupPercent: 15,
  }, env);
  assert.equal(even.inputShare, 0.5);
});

test('priceExtension fails closed: no rate → amountVrsc null (no money ask)', () => {
  const p = priceExtension({
    model: 'gpt-4.1',
    usage: { promptTokens: 100, completionTokens: 100 },
    additionalTokens: 1000,
    markupPercent: 15,
  }, {});
  assert.ok(p);
  assert.equal(p.amountVrsc, null);
  assert.ok(p.amountUsd > 0);
});

test('priceExtension adds what the seller said, and nothing of ours: 0 and nothing said are the model\'s cost', () => {
  const ask = (markupPercent) => priceExtension({ model: 'gpt-4.1', usage: {}, additionalTokens: 10000, markupPercent }, envWithRate(1));
  // 5k input × $0.002 + 5k output × $0.008 = $0.05
  assert.deepEqual([0, undefined, null, 7, 50].map((n) => [ask(n).markupPercent, ask(n).amountUsd]), [[0, 0.05], [0, 0.05], [0, 0.05], [7, 0.0535], [50, 0.075]]);
});

test('priceExtension keeps the percent between 0 and the 50 that a listing can say, and flags assumed models', () => {
  const env = envWithRate(0.5);
  const clampedHigh = priceExtension({
    model: 'gpt-4.1', usage: {}, additionalTokens: 1000, markupPercent: 500,
  }, env);
  assert.equal(clampedHigh.markupPercent, 50);
  const clampedLow = priceExtension({
    model: 'gpt-4.1', usage: {}, additionalTokens: 1000, markupPercent: -3,
  }, env);
  assert.equal(clampedLow.markupPercent, 0);

  const assumed = priceExtension({
    model: 'mystery-model-9000', usage: {}, additionalTokens: 1000, markupPercent: 15,
  }, env);
  assert.equal(assumed.assumedModel, true);
  assert.equal(assumed.model, mostExpensiveModelCost().model);
});

test('priceExtension rejects nonsense token counts', () => {
  const env = envWithRate(0.5);
  assert.equal(priceExtension({ model: 'gpt-4.1', usage: {}, additionalTokens: 0, markupPercent: 15 }, env), null);
  assert.equal(priceExtension({ model: 'gpt-4.1', usage: {}, additionalTokens: -50, markupPercent: 15 }, env), null);
  assert.equal(priceExtension({ model: 'gpt-4.1', usage: {}, additionalTokens: 'lots', markupPercent: 15 }, env), null);
});

// ── getModelCost sanity ──

test('getModelCost returns table entries for known models, null for unknown', () => {
  const c = getModelCost('anthropic/claude-haiku-4-5');
  assert.ok(c);
  assert.equal(c.model, 'claude-haiku-4.5');
  assert.equal(getModelCost('claude-sonnet-4'), null);
});

// ── Pre-live pass, change A: 30-min staleness, fetch-time stamp, testnet parity ──

const { nextPolledRate } = require('../src/vrsc-rate-poll');
const { polledRateRecord, rateContainerEnv, DEFAULT_RATE_MAX_AGE_MS, NEVER_STALE_MAX_AGE_MS } = require('../src/token-budget');

test('the default staleness limit is 30 minutes', () => {
  assert.equal(DEFAULT_RATE_MAX_AGE_MS, 30 * 60 * 1000);
  // No J41_VRSC_RATE_MAX_AGE_MS: 29 min old is a rate, 31 min old is none.
  assert.ok(getVrscUsdRate(envWithRate(0.6, 29 * 60 * 1000)));
  assert.equal(getVrscUsdRate(envWithRate(0.6, 31 * 60 * 1000)), null);
});

test('config default rate_max_age_ms is 30 minutes', () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-rate-cfg-'));
  const origHome = process.env.HOME;
  const origAge = process.env.J41_VRSC_RATE_MAX_AGE_MS;
  process.env.HOME = tmp;
  delete process.env.J41_VRSC_RATE_MAX_AGE_MS;
  try {
    delete require.cache[require.resolve('../src/config-loader')];
    const loader = require('../src/config-loader');
    loader._resetMigrationState();
    loader.invalidateConfigCache();
    assert.equal(loader.loadDispatcherConfig().budget.rate_max_age_ms, 1800000);
  } finally {
    process.env.HOME = origHome;
    if (origAge !== undefined) process.env.J41_VRSC_RATE_MAX_AGE_MS = origAge;
    delete require.cache[require.resolve('../src/config-loader')];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Final review I-3: a live or manual reading ages from its own time (asOf: the basket state's block time, or when the
// operator set it), not from when this host fetched it; a 29-minute-old reading fetched now has 1 minute left.
test('polledRateRecord stamps a reading with its asOf, never later than the fetch', () => {
  const asOf = '2026-12-13T09:00:00.000Z';
  const fetched = Date.parse(asOf) + 29 * 60_000;
  const r = polledRateRecord({ usdPerVrsc: 0.64, asOf, source: 'verus-mainnet:Bridge.vETH', ttlSeconds: 300, maxAgeSeconds: 1800 }, fetched);
  assert.deepEqual(r, { usdPerVrsc: 0.64, at: Date.parse(asOf), source: 'verus-mainnet:Bridge.vETH', neverStale: false });
  // an asOf in the future (clock skew) is clamped to the fetch time
  assert.equal(polledRateRecord({ usdPerVrsc: 0.64, asOf: '2026-12-13T10:00:00.000Z', source: 'manual', maxAgeSeconds: 1800 }, Date.parse(asOf)).at, Date.parse(asOf));
});

test('polledRateRecord refuses a non-parity reading whose asOf is missing or unreadable', () => {
  assert.equal(polledRateRecord({ usdPerVrsc: 0.64, source: 'verus-mainnet:Bridge.vETH', maxAgeSeconds: 1800 }, 1), null);
  assert.equal(polledRateRecord({ usdPerVrsc: 0.64, asOf: 'yesterday-ish', source: 'manual', maxAgeSeconds: 1800 }, 1), null);
});

test('the fixed testnet parity is stamped with the fetch time (it never ages)', () => {
  const r = polledRateRecord({ usdPerVrsc: 1, asOf: '2020-01-01T00:00:00.000Z', source: 'fixed:testnet-parity', maxAgeSeconds: null }, 12345);
  assert.deepEqual(r, { usdPerVrsc: 1, at: 12345, source: 'fixed:testnet-parity', neverStale: true });
});

// Final review M-1: a parity record is never stale, so when the platform switches mode and answers 503
// RATE_UNAVAILABLE, the host must drop it (or it would price on 1 VRSC = 1 USD forever). An unreachable
// platform keeps it: J41 itself said it does not age.
test('the poller drops a parity record on 503 RATE_UNAVAILABLE, and keeps it while J41 is unreachable', () => {
  const parity = { usdPerVrsc: 1, at: 1, source: 'fixed:testnet-parity', neverStale: true };
  const after = (error) => nextPolledRate(parity, { error }, Date.now()).next;
  assert.equal(after(Object.assign(new Error('x'), { code: 'RATE_UNAVAILABLE', statusCode: 503 })), null);
  assert.equal(after(Object.assign(new Error('x'), { statusCode: 503 })), null);
  assert.equal(after(Object.assign(new Error('down'), { code: 'TIMEOUT', statusCode: 408 })), parity);
  assert.equal(after(new Error('ECONNREFUSED')), parity);
});


test('polledRateRecord refuses an empty or non-positive rate', () => {
  assert.equal(polledRateRecord(null), null);
  assert.equal(polledRateRecord({}), null);
  assert.equal(polledRateRecord({ usdPerVrsc: 0 }), null);
  assert.equal(polledRateRecord({ usdPerVrsc: -1 }), null);
  assert.equal(polledRateRecord({ usdPerVrsc: 'x' }), null);
});

test('only the fixed testnet parity with maxAgeSeconds null is never stale', () => {
  assert.equal(polledRateRecord({ usdPerVrsc: 1, source: 'fixed:testnet-parity', maxAgeSeconds: null }).neverStale, true);
  const asOf = new Date().toISOString();
  assert.equal(polledRateRecord({ usdPerVrsc: 1, asOf, source: 'fixed:testnet-parity', maxAgeSeconds: 1800 }).neverStale, false);
  assert.equal(polledRateRecord({ usdPerVrsc: 1, asOf, source: 'manual', maxAgeSeconds: null }).neverStale, false);
  assert.equal(polledRateRecord({ usdPerVrsc: 1, asOf, source: 'fixed:testnet-parity' }).neverStale, false);
});

test('rateContainerEnv: operator rate wins, stamped now, with the configured limit', () => {
  const env = rateContainerEnv({ vrsc_usd_rate: 0.5, rate_max_age_ms: 1800000 }, { usdPerVrsc: 0.64, at: 1, neverStale: true }, 999);
  assert.deepEqual(env, { J41_VRSC_USD_RATE: '0.5', J41_VRSC_USD_RATE_AT: '999', J41_VRSC_RATE_MAX_AGE_MS: '1800000' });
});

test('rateContainerEnv: a polled live rate keeps its fetch time and the configured limit', () => {
  const env = rateContainerEnv({ vrsc_usd_rate: 0, rate_max_age_ms: 1800000 }, { usdPerVrsc: 0.64, at: 777, neverStale: false }, 999);
  assert.deepEqual(env, { J41_VRSC_USD_RATE: '0.64', J41_VRSC_USD_RATE_AT: '777', J41_VRSC_RATE_MAX_AGE_MS: '1800000' });
  // An hour after that fetch, inside the container, the rate is missing.
  assert.equal(getVrscUsdRate({ ...env, J41_VRSC_USD_RATE_AT: String(Date.now() - 3600000) }), null);
});

test('rateContainerEnv: testnet parity stays usable for a long job', () => {
  const env = rateContainerEnv({ vrsc_usd_rate: 0, rate_max_age_ms: 1800000 }, { usdPerVrsc: 1, at: Date.now() - 5 * 3600000, neverStale: true });
  assert.equal(env.J41_VRSC_RATE_MAX_AGE_MS, String(NEVER_STALE_MAX_AGE_MS));
  assert.deepEqual(getVrscUsdRate(env) && getVrscUsdRate(env).rate, 1);
});

test('rateContainerEnv: no rate at all forwards only the limit (container falls back)', () => {
  assert.deepEqual(rateContainerEnv({ vrsc_usd_rate: 0, rate_max_age_ms: 1800000 }, null), { J41_VRSC_RATE_MAX_AGE_MS: '1800000' });
});

test('a rework has the room that the work had; a listing of before that names a share of the price has that', () => {
  const env = { J41_VRSC_USD_RATE: '1', J41_VRSC_USD_RATE_AT: String(Date.now()) };
  const hire = { model: 'claude-sonnet-4.6', amountVrsc: 2 };
  assert.deepEqual(reworkBudget(hire, env), initialTokenBudget(hire, env));
  assert.equal(reworkBudget({ ...hire, percent: 30 }, env).tokens, initialTokenBudget({ ...hire, amountVrsc: 0.6, spendFraction: 1 }, env).tokens);
  assert.ok(reworkBudget({ ...hire, percent: 0 }, env).tokens < 1001, 'a 0 is a word too');
});

test('an offer that names a number: that is the budget, the work again has it too, and more costs what the first tokens cost', () => {
  const env = {}; // no rate of a coin, and no model that has a price: none of it is needed
  const says = { model: 'no-such-model', hireTokens: 20_000 };
  assert.deepEqual(initialTokenBudget({ ...says, amountVrsc: 2 }, env), { tokens: 20_000, basis: 'offer' });
  assert.equal(initialTokenBudget({ ...says, hireTokens: 300, amountVrsc: 2 }, env).tokens, 300, 'also a small one');
  assert.equal(reworkBudget({ ...says, amountVrsc: 2, percent: 50 }, env).tokens, 20_000);
  const more = (additionalTokens, markupPercent) => priceExtension({ ...says, usage: null, additionalTokens, markupPercent, hireVrsc: '2' }, env);
  assert.deepEqual([more(10_000, 0).amountVrsc, more(10_000, 10).amountVrsc, more(1, 0).amountVrsc], [1, 1.1, 0.001]);
  const bought = (amountVrsc, markupPercent) => tokensForMore({ ...says, amountVrsc, hireVrsc: '2', markupPercent }, env);
  assert.deepEqual([bought(1, 0), bought(1.1, 10), bought(0, 0), bought(0.3, 0)], [10_000, 10_000, 0, 3000]);
});

test('a buyer whose offer names a number of tokens reads of a budget, and the number', () => {
  const { reason, chat, end } = wordsForMore({ hireTokens: 50_000, percent: 100, tokens: 25_000, amount: 0.5, coin: 'VRSC', minutes: 10 });
  assert.equal(reason, 'Token budget at 100% — need ~25000 more tokens');
  assert.match(chat, /used up its token budget.*extension of 0\.5 VRSC.*within 10 minutes, I deliver the work so far/);
  assert.match(end('timeout'), /^The token budget for this job ran out/);
});
