'use strict';
/**
 * What `start` checks about the model of each sovagent that answers hires with one.
 */
const { resolveAgentLLMConfig } = require('./preflight-gate.js');
const { getModelCost, isSelfHostedProvider, FALLBACK_MIN_VRSC } = require('./token-budget.js');

const isLabour = (s) => !!s && !['api-endpoint', 'gpu-rental', 'dataset'].includes(s.serviceType) && !s.endpointUrl && !s._isApiEndpoint;

/**
 * Does this sovagent answer its hires with its own model? A data, GPU or model API sovagent doesn't, whatever model the
 * general settings name. One whose listings aren't known here counts as one that does.
 */
function answersWithModel(agentInfo, services) {
  if (!agentInfo || agentInfo.kind === 'data') return false;
  return !(services || []).length || services.some(isLabour);
}

/** The model a sovagent's workers call, or null when they call none that is known here. */
function modelOf(agentCfg, dispatcherCfg) {
  const llm = resolveAgentLLMConfig(agentCfg || {}, dispatcherCfg);
  return llm && llm.baseUrl && llm.model ? { ...llm, provider: (agentCfg && agentCfg.llmProvider) || dispatcherCfg.llm.provider || '' } : null;
}

/**
 * The lines of `start` about models that aren't in the price table.
 * @param {Array<{id: string, model: {model: string, provider: string}|null}>} agents
 * @param {number} fallbackTokens   [budget] fallback_token_budget
 */
function modelsWithoutPriceLines(agents, fallbackTokens) {
  const without = agents.filter((a) => a.model && !getModelCost(a.model.model) && !isSelfHostedProvider(a.model.provider));
  if (without.length === 0) return [];
  return [
    '  ⚠️  Not in the price table:',
    ...without.map((a) => `       ${a.id}: ${a.model.model}`),
    `     Such a hire gets ${fallbackTokens} tokens ([budget] fallback_token_budget in config.toml), less for a payment under ${FALLBACK_MIN_VRSC}. When they are used up,`,
    '     more cost the buyer what the hire paid for each. An expensive model can cost you more than a small hire brings: set the budget to fit yours.',
  ];
}

module.exports = { answersWithModel, modelOf, modelsWithoutPriceLines };
