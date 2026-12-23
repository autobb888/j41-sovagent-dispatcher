'use strict';
/**
 * 2.40.1, finding 2 of the owner's live test: a model that isn't in the price table was priced as the most expensive one
 * (o3), so a hire of 0.05 got 1200 tokens and ended after one answer. The README always said what this file checks.
 */
process.env.NODE_ENV = 'test';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { initialTokenBudget, priceExtension, mostExpensiveModelCost } = require('../src/token-budget.js');

const NEMOTRON = 'nvidia/nemotron-3-ultra-550b-a55b';
const env = (rate = 1, extra = {}) => ({ J41_VRSC_USD_RATE: String(rate), J41_VRSC_USD_RATE_AT: String(Date.now()), J41_LLM_PROVIDER: 'nvidia', ...extra });

test('the hire of the live test: 0.05 with a model outside the table gets the fallback budget, not 1200 tokens', () => {
  const got = initialTokenBudget({ model: NEMOTRON, amountVrsc: 0.05 }, env());
  assert.equal(got.tokens, 50000);
  assert.equal(got.basis, 'fallback:unknown-model');
});

test('the fallback is the one that is set, and a very small payment gets its part of it', () => {
  assert.equal(initialTokenBudget({ model: NEMOTRON, amountVrsc: 0.05 }, env(1, { J41_FALLBACK_TOKEN_BUDGET: '20000' })).tokens, 20000);
  assert.equal(initialTokenBudget({ model: NEMOTRON, amountVrsc: 0.005 }, env()).tokens, 25000);
  assert.equal(initialTokenBudget({ model: NEMOTRON, amountVrsc: 0 }, env()).tokens, 1000);
});

test('a large payment never gets less than it would buy of the dearest model', () => {
  const dearest = initialTokenBudget({ model: mostExpensiveModelCost().model, amountVrsc: 100 }, env());
  const got = initialTokenBudget({ model: NEMOTRON, amountVrsc: 100 }, env());
  assert.ok(dearest.tokens > 50000);
  assert.equal(got.tokens, dearest.tokens);
});

test('more tokens for such a model cost what the hire itself paid for each token', () => {
  const ask = (hireVrsc, additionalTokens, e = env()) => priceExtension({ model: NEMOTRON, usage: { promptTokens: 9, completionTokens: 1 }, additionalTokens, markupPercent: 15, hireVrsc }, e);
  const got = ask(0.05, 25000);
  assert.equal(got.amountVrsc, 0.025, 'half the budget again, half the price again');
  assert.equal(got.assumedModel, true);
  assert.equal(got.basis, 'hire-rate');
  assert.equal(got.model, NEMOTRON);
  assert.equal(ask(0.01, 5000).amountVrsc, 0.001);
  assert.equal(ask(0.001, 1000).amountVrsc, 0.001, 'Junction41 takes no extension below 0.001');
  assert.equal(ask(0.05, 25000, { J41_LLM_PROVIDER: 'nvidia' }).amountVrsc, null, 'no rate: no money is asked for, as before');
});

test('a model in the table and a self-hosted one are priced as before', () => {
  assert.equal(priceExtension({ model: 'gpt-4.1', additionalTokens: 1000, markupPercent: 15, hireVrsc: 0.05 }, env()).basis, 'priced:gpt-4.1');
  assert.equal(initialTokenBudget({ model: NEMOTRON, amountVrsc: 1 }, env(1, { J41_LLM_PROVIDER: 'kimi-nvidia' })).basis, 'priced-selfhosted:self-hosted-70b');
});

test('start names the sovagents whose model has no price, and what that means', () => {
  const { modelsWithoutPriceLines, modelOf, answersWithModel } = require('../src/model-check.js');
  const dispatcherCfg = { executor: { type: 'local-llm' }, llm: {}, provider_keys: {} };
  const own = (llmModel, llmProvider = 'nvidia') => modelOf({ llmModel, llmProvider, llmBaseUrl: 'https://model.example/v1' }, dispatcherCfg);
  const lines = modelsWithoutPriceLines([
    { id: 'labour-1', model: own(NEMOTRON) }, { id: 'labour-2', model: own('gpt-4.1') },
    { id: 'labour-3', model: own('home-model', 'ollama') }, { id: 'hook-1', model: modelOf({ executor: 'webhook' }, dispatcherCfg) },
  ], 50000);
  const text = lines.join('\n');
  assert.match(text, /labour-1: nvidia\/nemotron-3-ultra/);
  assert.doesNotMatch(text, /labour-2|labour-3|hook-1/);
  assert.match(text, /50000 tokens .*fallback_token_budget/);
  assert.deepEqual(modelsWithoutPriceLines([{ id: 'labour-2', model: own('gpt-4.1') }], 50000), []);
  assert.equal(answersWithModel({ id: 'd', kind: 'data' }, []), false);
  assert.equal(answersWithModel({ id: 'g' }, [{ serviceType: 'gpu-rental' }]), false);
  assert.equal(answersWithModel({ id: 'm' }, [{ serviceType: 'api-endpoint' }, { serviceType: 'agent' }]), true);
});
