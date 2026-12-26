'use strict';
/**
 * Which model a sovagent calls, where, and with which key: the one place that puts an address and a key together, for the worker of a hire,
 * for the question whether the model is there, and for the setup. A sovagent with a provider of its own is asked for at that provider's address;
 * the general one is for those that have the general provider. And no key goes to an address that it doesn't belong to.
 */
const { LLM_PRESETS, otherKeyNames } = require('./executors/llm-presets.js');

/**
 * @param {object|null} agentCfg   the sovagent's agent-config.json
 * @param {object} cfg             config.toml with the environment over it
 * @returns {{provider: string, preset: object|undefined, baseUrl: string, model: string, apiKey: string}} '' where there is none
 */
function modelSettings(agentCfg, cfg) {
  const own = agentCfg || {};
  const { llm: general, provider_keys: keys } = cfg;
  const provider = own.llmProvider || general.provider || '';
  const preset = LLM_PRESETS[provider];
  const isGeneral = !own.llmProvider || provider === (general.provider || 'custom'); // an address without a provider is `custom`
  const baseUrl = own.llmBaseUrl || (isGeneral && general.base_url) || preset?.baseUrl || '';
  const model = own.llmModel || general.model || preset?.model || '';

  // [llm] api_key is the general provider's. Where that one has a line of its own, needs no key or isn't set, it is for all that have none.
  const generalPreset = LLM_PRESETS[general.provider];
  const isForAll = !general.base_url && (!generalPreset?.envKey || Boolean(keys[general.provider]));
  const isForThis = isGeneral || isForAll || baseUrl === (general.base_url || generalPreset?.baseUrl);
  // Under another name only for the provider's own address, and not what goes to a general address that somebody typed.
  const other = baseUrl === preset?.baseUrl && otherKeyNames(provider).find((name) => keys[name] && !(general.base_url && name === general.provider));
  const apiKey = own.llmApiKey || keys[provider] || (isForThis && general.api_key) || keys[other] || '';
  return { provider, preset, baseUrl, model, apiKey };
}

module.exports = { modelSettings };
