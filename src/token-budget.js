/**
 * Token budget math — the single VRSC↔USD↔tokens conversion point (WP-D4).
 *
 * Every conversion the dispatcher makes between job payment (VRSC), LLM cost
 * (USD) and token budgets goes through this module. All paths fail closed:
 * a missing/stale exchange rate, an unknown model, or invalid input produces
 * the most conservative answer (smallest budget, no auto-priced money
 * request) — never an unlimited session and never a made-up price.
 *
 * Rate source: the dispatcher host stamps J41_VRSC_USD_RATE (USD per VRSC)
 * and J41_VRSC_USD_RATE_AT (ms epoch) into the job environment: the operator's
 * config.toml [budget].vrsc_usd_rate (stamped at container start), else the
 * platform's GET /v1/pricing/vrsc-rate (stamped when it was fetched; the
 * platform only serves a rate it holds fresh). A rate older than
 * J41_VRSC_RATE_MAX_AGE_MS (default 30 min) is treated as missing.
 */

'use strict';

// Floor for any computed budget — enough for a greeting + a couple of
// exchanges, so a mispriced tiny job degrades to "asks for an extension
// early" instead of "cannot respond at all".
const MIN_TOKEN_BUDGET = 1000;

// Minimum VRSC amount that earns the full DEFAULT_FALLBACK_TOKEN_BUDGET when
// the exchange rate is unavailable. Jobs paid below this floor receive a
// proportionally smaller fallback budget so that a near-zero payment cannot
// silently claim the same session capacity as a normally-priced job (M3 cap).
// This is purely a safety proportionality floor — it does NOT set a price
// floor for the marketplace; live-rate jobs are priced via vrscToUsd as usual.
const FALLBACK_MIN_VRSC = 0.01;

// Junction41 refuses an extension of less (MIN_EXTENSION_AMOUNT there).
const MIN_EXTENSION_VRSC = 0.001;

// Defaults for the env-tunable knobs (host forwards config.toml [budget]
// values as these env vars; see buildContainerEnv in cli.js).
// 30 min (pre-live pass, change A): the platform's live rate is a mainnet basket
// reading it calls stale after 30 min; a copy older than that here is missing too.
const DEFAULT_RATE_MAX_AGE_MS = 30 * 60 * 1000;

// The platform's fixed testnet parity (1 VRSCTEST = 1 USD) is a definition, not a
// reading: it never goes stale. The platform marks it with this source and
// maxAgeSeconds: null; both must be present.
const TESTNET_PARITY_SOURCE = 'fixed:testnet-parity';
// What a never-stale rate's container env carries as J41_VRSC_RATE_MAX_AGE_MS (10 years).
const NEVER_STALE_MAX_AGE_MS = 10 * 365 * 24 * 60 * 60 * 1000;
const DEFAULT_SPEND_FRACTION = 0.6;   // share of job value spendable on LLM cost
const DEFAULT_FALLBACK_TOKEN_BUDGET = 50000; // used when budget can't be derived

// The most that a listing can say. There is no number of ours: who says nothing gets the model's cost.
const MAX_MARKUP_PERCENT = 50;

// Provider-prefixed or vendor-specific model ids → SDK pricing-table ids.
// Prefixes (anthropic/, moonshotai/, …) are stripped before lookup, so only
// the bare id needs an entry here. An id that isn't in the table gets the
// fallback budget (see initialTokenBudget).
const MODEL_ALIASES = {
  'claude-opus-4-6': 'claude-opus-4.6',
  'claude-sonnet-4-6': 'claude-sonnet-4.6',
  'claude-haiku-4-5': 'claude-haiku-4.5',
  'kimi-k2.5': 'kimi-k2',
  'deepseek-chat': 'deepseek-v3',
  'deepseek-reasoner': 'deepseek-r1',
  // Not in the SDK table. Pricing them as o3 made a 0.05 job a 1000-token
  // budget, so the greeting's completion alone exhausted it.
  'deepseek-v4.1-flash': 'deepseek-v3',
  'deepseek-v4-flash': 'deepseek-v3',
  'deepseek-v4-pro': 'deepseek-v3',
  'kimi-k3': 'kimi-k2',
  'kimi-k2.6': 'kimi-k2',
  'mistral-large-latest': 'mistral-large-3',
  'grok-4': 'grok-4.20',
};

function loadCostTable() {
  // Lazy require — SDK import pattern used across this codebase.
  const { LLM_COSTS } = require('@junction41/sovagent-sdk/dist/pricing/tables.js');
  return LLM_COSTS;
}

/**
 * Map a configured model id (possibly provider-prefixed, e.g.
 * "anthropic/claude-sonnet-4-6") to an SDK pricing-table id.
 * Returns null when the model is not in the table.
 */
function normalizeModelId(model) {
  if (!model || typeof model !== 'string') return null;
  const bare = model.trim().toLowerCase().split('/').pop();
  if (!bare) return null;
  const candidate = MODEL_ALIASES[bare] || bare;
  const table = loadCostTable();
  return table.some(m => m.model === candidate) ? candidate : null;
}

/** Cost-table entry for a model, or null when unknown. */
function getModelCost(model) {
  const id = normalizeModelId(model);
  if (!id) return null;
  return loadCostTable().find(m => m.model === id) || null;
}

/**
 * The most expensive model in the table by blended per-token rate. For a model
 * that isn't in the table: a payment that buys more of this one than the
 * fallback budget holds gets that much (initialTokenBudget).
 */
function mostExpensiveModelCost() {
  const table = loadCostTable();
  return table.reduce((max, m) =>
    (m.inputPer1k + m.outputPer1k) > (max.inputPer1k + max.outputPer1k) ? m : max
  );
}

/**
 * Set of provider names that are self-hosted class (not metered/SaaS).
 * These providers get a generous fallback budget (self-hosted-70b) for
 * unknown models instead of the conservative most-expensive fallback.
 */
const SELF_HOSTED_CLASS_PROVIDERS = new Set([
  'kimi-nvidia', 'ollama', 'vllm', 'localai', 'lmstudio', 'text-generation-webui', 'self-hosted',
]);

/**
 * Check if a provider is in the self-hosted class.
 * Reads J41_SELF_HOSTED_PROVIDERS env for comma-separated additions.
 */
function isSelfHostedProvider(providerRaw, env = process.env) {
  const p = String(providerRaw || '').trim().toLowerCase();
  if (!p) return false;
  if (SELF_HOSTED_CLASS_PROVIDERS.has(p)) return true;
  const extra = String(env.J41_SELF_HOSTED_PROVIDERS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
  return extra.includes(p);
}

/**
 * Cost entry for unknown models, chosen by provider class.
 * Self-hosted providers get self-hosted-70b (generous); metered providers
 * get the most expensive model (fail-closed, conservative).
 */
function unknownModelCost(env = process.env) {
  if (isSelfHostedProvider(env.J41_LLM_PROVIDER, env)) {
    const table = loadCostTable();
    const sh = table.find(m => m.model === 'self-hosted-70b');
    if (sh) return sh;
  }
  return mostExpensiveModelCost();
}

/**
 * Current VRSC→USD rate from the environment, or null when missing,
 * non-positive, non-finite, or stale. Null means "cannot price" — callers
 * must fail closed, never substitute a constant.
 */
function getVrscUsdRate(env = process.env) {
  const rate = parseFloat(env.J41_VRSC_USD_RATE);
  if (!Number.isFinite(rate) || rate <= 0) return null;

  const maxAgeMs = parseInt(env.J41_VRSC_RATE_MAX_AGE_MS) || DEFAULT_RATE_MAX_AGE_MS;
  const stampedAt = parseInt(env.J41_VRSC_USD_RATE_AT);
  // A rate without a timestamp is unverifiable — treat as stale.
  if (!Number.isFinite(stampedAt) || stampedAt <= 0) return null;
  const ageMs = Date.now() - stampedAt;
  if (ageMs > maxAgeMs) return null;

  return { rate, ageMs };
}

/**
 * What the host's rate poller (vrsc-rate-poll.js) keeps from one GET /v1/pricing/vrsc-rate answer,
 * or null when the answer is not a usable rate. `neverStale` only for the
 * platform's fixed testnet parity (its source AND maxAgeSeconds: null); its `at`
 * is the fetch time. Any other reading ages from its own time (final review I-3):
 * `at` = its `asOf` (the basket state's block time, or when the operator set a
 * manual rate), never later than the fetch; a reading whose `asOf` does not
 * parse is not usable (null). The platform serves a reading up to its maximum
 * age, so stamping the fetch time would let a nearly stale reading live twice as long.
 */
function polledRateRecord(rate, nowMs = Date.now()) {
  if (!rate || typeof rate !== 'object') return null;
  if (!Number.isFinite(rate.usdPerVrsc) || rate.usdPerVrsc <= 0) return null;
  const neverStale = rate.source === TESTNET_PARITY_SOURCE && rate.maxAgeSeconds === null;
  let at = nowMs;
  if (!neverStale) {
    const asOf = typeof rate.asOf === 'string' ? Date.parse(rate.asOf) : NaN;
    if (!Number.isFinite(asOf)) return null;
    at = Math.min(nowMs, asOf);
  }
  return { usdPerVrsc: rate.usdPerVrsc, at, source: String(rate.source || 'platform'), neverStale };
}

/**
 * The rate part of a job container's env. The operator's config rate wins; then
 * the polled platform rate; with neither, nothing (the container runs on its
 * fallback budget). A never-stale parity rate carries NEVER_STALE_MAX_AGE_MS so a
 * long testnet job keeps it; any other rate carries the operator's
 * rate_max_age_ms.
 */
function rateContainerEnv(budgetCfg, polled, nowMs = Date.now()) {
  const env = {};
  if (budgetCfg.vrsc_usd_rate > 0) {
    env.J41_VRSC_USD_RATE = String(budgetCfg.vrsc_usd_rate);
    env.J41_VRSC_USD_RATE_AT = String(nowMs);
    env.J41_VRSC_RATE_MAX_AGE_MS = String(budgetCfg.rate_max_age_ms);
    return env;
  }
  if (polled && polled.usdPerVrsc > 0) {
    env.J41_VRSC_USD_RATE = String(polled.usdPerVrsc);
    env.J41_VRSC_USD_RATE_AT = String(polled.at);
    env.J41_VRSC_RATE_MAX_AGE_MS = String(polled.neverStale ? NEVER_STALE_MAX_AGE_MS : budgetCfg.rate_max_age_ms);
    return env;
  }
  env.J41_VRSC_RATE_MAX_AGE_MS = String(budgetCfg.rate_max_age_ms);
  return env;
}

/** Convert a VRSC amount to USD, or null when the rate is unavailable. */
function vrscToUsd(amountVrsc, env = process.env) {
  const vrsc = parseFloat(amountVrsc);
  if (!Number.isFinite(vrsc) || vrsc < 0) return null;
  const r = getVrscUsdRate(env);
  if (!r) return null;
  return vrsc * r.rate;
}

/**
 * Derive the initial token budget for a job from its payment.
 *
 * Always returns a finite integer ≥ MIN_TOKEN_BUDGET — when the rate is
 * unavailable, or the model isn't in the price table, the configurable fallback
 * budget applies, so a job can never run unmetered (audit fix #2). An unknown
 * model isn't priced as the most expensive one: that made a hire of 0.05 a
 * 1200-token budget (2.40.0). It is only the floor for a large payment.
 * `hireTokens`: the number that the hire's offer promises for its price. Then that is it, and nothing here is reckoned.
 */
function initialTokenBudget({ model, amountVrsc, spendFraction, hireTokens = null }, env = process.env) {
  if (hireTokens > 0) return { tokens: hireTokens, basis: 'offer' };
  const fullFallback = Math.max(
    parseInt(env.J41_FALLBACK_TOKEN_BUDGET) || DEFAULT_FALLBACK_TOKEN_BUDGET,
    MIN_TOKEN_BUDGET
  );

  // Cap the fallback proportionally to the job's payment amount so a
  // near-zero payment cannot claim the same session capacity as a
  // normally-priced job when it can't be priced (M3 cap).
  // At or above FALLBACK_MIN_VRSC → full budget; below → scaled down,
  // never below MIN_TOKEN_BUDGET and never unlimited.
  const vrsc = parseFloat(amountVrsc);
  let fallback = fullFallback;
  if (Number.isFinite(vrsc) && vrsc >= 0 && vrsc < FALLBACK_MIN_VRSC) {
    fallback = Math.max(Math.floor(fullFallback * vrsc / FALLBACK_MIN_VRSC), MIN_TOKEN_BUDGET);
  }

  const usd = vrscToUsd(amountVrsc, env);
  if (usd == null) return { tokens: fallback, basis: 'fallback:no-rate' };

  // Explicit caller fraction (e.g. rework budgets pass 1.0 — the dispute
  // policy already sized the share) wins over the env knob.
  let fraction = spendFraction != null ? parseFloat(spendFraction) : parseFloat(env.J41_BUDGET_SPEND_FRACTION);
  if (!Number.isFinite(fraction) || fraction <= 0 || fraction > 1) {
    fraction = DEFAULT_SPEND_FRACTION;
  }
  const spendUsd = usd * fraction;

  const entry = getModelCost(model) || unknownModelCost(env);
  const knownModel = !!getModelCost(model);
  const selfHosted = !knownModel && isSelfHostedProvider(env.J41_LLM_PROVIDER, env);
  const blendedPer1k = (entry.inputPer1k + entry.outputPer1k) / 2;
  if (!(blendedPer1k > 0)) return { tokens: fullFallback, basis: 'fallback:zero-cost-model' };

  const tokens = Math.max(Math.floor((spendUsd / blendedPer1k) * 1000), MIN_TOKEN_BUDGET);
  if (!knownModel && !selfHosted && tokens <= fallback) return { tokens: fallback, basis: 'fallback:unknown-model', spendUsd };
  return {
    tokens,
    basis: knownModel ? `priced:${entry.model}` : (selfHosted ? `priced-selfhosted:${entry.model}` : `priced-conservative:${entry.model}`),
    spendUsd,
  };
}

const percentIn = (percent) => Math.min(Math.max(parseFloat(percent) || 0, 0), MAX_MARKUP_PERCENT);
/** The hire's price once more, with the seller's percent for more time on top: as the website reckons it. */
const priceWithMore = (hireVrsc, percent) => parseFloat(hireVrsc) * (1 + percentIn(percent) / 100);

/**
 * What a rework may use: as much as the hire had for its price, for it is the same work again. `percent`: the share of the price that a
 * listing of before names for it. There is no share of ours.
 */
function reworkBudget({ model, amountVrsc, percent = null, hireTokens = null }, env = process.env) {
  if (percent == null || hireTokens > 0) return initialTokenBudget({ model, amountVrsc, hireTokens }, env);
  return initialTokenBudget({ model, amountVrsc: (percent / 100) * amountVrsc, spendFraction: 1 }, env); // the share is the seller's own, so nothing is taken off it
}

/**
 * How many tokens a payment for more work buys, where no request of this sovagent's own says a number. Who pays may write any
 * number beside it, so the amount decides: what a hire of that amount gets, and never more for each coin than this hire got. Without
 * the second, a small payment would buy the whole fallback budget once more wherever nothing can be priced.
 * Where the offer names a number for the price, each new token costs what the first ones did, and the seller's percent on top.
 */
function tokensForMore({ model, amountVrsc, hireVrsc, hireTokens = null, markupPercent = 0 }, env = process.env) {
  const vrsc = parseFloat(amountVrsc);
  if (!Number.isFinite(vrsc) || vrsc <= 0) return 0;
  if (hireTokens > 0 && parseFloat(hireVrsc) > 0) return Math.floor(round6(hireTokens * vrsc / priceWithMore(hireVrsc, markupPercent)));
  const alone = initialTokenBudget({ model, amountVrsc: vrsc }, env).tokens;
  const paid = parseFloat(hireVrsc);
  if (!Number.isFinite(paid) || paid <= 0) return alone;
  return Math.min(alone, Math.floor(initialTokenBudget({ model, amountVrsc: paid }, env).tokens * vrsc / paid));
}

/**
 * Price a budget extension from the job's ACTUAL model and the session's
 * OBSERVED input:output token ratio (audit fix #4 — no assumed 50/50 split,
 * no fake model ids, no hardcoded exchange rate).
 *
 * Returns { amountUsd, amountVrsc, model, assumedModel, inputShare } —
 * amountVrsc is null when no exchange rate is available, in which case the
 * caller must NOT auto-request money (fail closed).
 *
 * A model that isn't in the table has no price of its own: with `hireVrsc` (what
 * the hire paid) the buyer pays for each new token what the hire paid for each of
 * its first ones.
 */
function priceExtension({ model, usage, additionalTokens, markupPercent, hireVrsc, hireTokens = null }, env = process.env) {
  const tokens = parseInt(additionalTokens);
  if (!Number.isFinite(tokens) || tokens <= 0) return null;
  if (hireTokens > 0 && parseFloat(hireVrsc) > 0) { // the offer's own price for each token: no rate of a coin is needed
    const vrsc = Math.max(round6(priceWithMore(hireVrsc, markupPercent) * tokens / hireTokens), MIN_EXTENSION_VRSC);
    const rate = getVrscUsdRate(env);
    return { amountUsd: rate ? vrsc * rate.rate : null, amountVrsc: vrsc, model: String(model), assumedModel: false, basis: 'offer', inputShare: null, markupPercent: percentIn(markupPercent) };
  }

  const markup = percentIn(markupPercent);

  // Observed ratio; before any usage exists, assume an even split.
  const pt = usage?.promptTokens || 0;
  const ct = usage?.completionTokens || 0;
  const inputShare = (pt + ct) > 0 ? pt / (pt + ct) : 0.5;
  const inputTokens = Math.round(tokens * inputShare);
  const outputTokens = tokens - inputTokens;

  const entry = getModelCost(model) || unknownModelCost(env);
  const assumedModel = !getModelCost(model);
  const selfHosted = assumedModel && isSelfHostedProvider(env.J41_LLM_PROVIDER, env);

  const paid = parseFloat(hireVrsc);
  if (assumedModel && !selfHosted && Number.isFinite(paid) && paid > 0) {
    const rate = getVrscUsdRate(env);
    const vrsc = Math.max(round6(paid * tokens / initialTokenBudget({ model, amountVrsc: paid }, env).tokens), MIN_EXTENSION_VRSC);
    return {
      amountUsd: rate ? vrsc * rate.rate : null,
      amountVrsc: rate ? vrsc : null,
      model: String(model),
      assumedModel,
      basis: 'hire-rate',
      inputShare: round6(inputShare),
      markupPercent: 0, // the seller's margin is in the hire's own price
    };
  }

  // Not the SDK's calculateListedPrice: that refuses 0 %.
  const { estimateJobCost } = require('@junction41/sovagent-sdk/dist/pricing/calculator.js');
  const amountUsd = round6(estimateJobCost(entry.model, inputTokens, outputTokens) * (1 + markup / 100));

  const r = getVrscUsdRate(env);
  return {
    amountUsd,
    amountVrsc: r ? round6(amountUsd / r.rate) : null,
    model: entry.model,
    assumedModel,
    // Diagnostic parity with initialTokenBudget so ops can see which basis priced the extension.
    basis: assumedModel
      ? (selfHosted ? `priced-selfhosted:${entry.model}` : `priced-conservative:${entry.model}`)
      : `priced:${entry.model}`,
    inputShare: round6(inputShare),
    markupPercent: markup,
  };
}

function round6(n) {
  return Math.round(n * 1e6) / 1e6;
}

/**
 * What the buyer reads when a hire asks for more: { reason, chat, end(why) }. A number of tokens stands in it only where the listing names one.
 * Otherwise nothing told the buyer of a budget, and it is a sum that the seller's program asks for.
 */
function wordsForMore({ hireTokens, percent, tokens, amount, coin, minutes }) {
  if (hireTokens) {
    const ends = { timeout: 'ran out and no extension was approved and paid in time', refused: 'is used up and the extension was not approved', 'nobody-to-ask': 'is used up' };
    return {
      reason: `Token budget at ${percent}% — need ~${tokens} more tokens`,
      chat: `This hire has used up its token budget, so I pause here. I asked you for an extension of ${amount} ${coin}. Once it is approved and paid, I go on where we are. If you refuse it, or if `
        + `nobody answers within ${minutes} minutes, I deliver the work so far. The pause costs nothing.`,
      end: (why) => `The token budget for this job ${ends[why]}. Delivering the work completed so far.`,
    };
  }
  const asIs = `Nothing in the listing promises a number of tokens. If you say no, or nothing within ${minutes} minutes, you get the work as it is now.`;
  const ends = { timeout: 'Nobody approved and paid more in time.', refused: 'You said no to paying more.', 'nobody-to-ask': 'My program can\'t do more for this price.' };
  return {
    reason: `The seller's program asks for ${amount} ${coin} more to go on. ${asIs}`,
    chat: `I ask you for ${amount} ${coin} more to go on, and I pause here. Once it is approved and paid, I go on where we are. ${asIs} The pause costs nothing.`,
    end: (why) => `${ends[why]} You get the work as it is now.`,
  };
}

module.exports = {
  wordsForMore, normalizeModelId,
  getModelCost,
  mostExpensiveModelCost,
  isSelfHostedProvider,
  unknownModelCost,
  SELF_HOSTED_CLASS_PROVIDERS,
  getVrscUsdRate,
  polledRateRecord,
  rateContainerEnv,
  DEFAULT_RATE_MAX_AGE_MS,
  NEVER_STALE_MAX_AGE_MS,
  vrscToUsd,
  initialTokenBudget,
  reworkBudget,
  tokensForMore,
  priceExtension,
  MIN_TOKEN_BUDGET,
  DEFAULT_FALLBACK_TOKEN_BUDGET,
  DEFAULT_SPEND_FRACTION,
  FALLBACK_MIN_VRSC,
};
