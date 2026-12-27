'use strict';
/**
 * The model that the setup offers for a provider. A name is only offered if it stands on the provider's own public list; each was
 * looked up on 24 December 2026 at the address beside it. For any other provider the setup offers none and asks, and `see` is where
 * the seller finds the names.
 *
 * This is for the questions of the setup only. A sovagent whose settings name a provider and no model calls the one of LLM_PRESETS
 * (executors/local-llm.js), as before: a new version must not put another model behind a sovagent that runs.
 */
const { isOpenAI } = require('./executors/model-call.js');

const OPENROUTER = 'https://openrouter.ai/api/v1/models';
const NVIDIA = 'https://integrate.api.nvidia.com/v1/models';
const GOOGLE = 'https://aistudio.google.com/docs/models';
const OPENAI = 'https://developers.openai.com/api/docs/models';

const OPENAI_NOTE = 'gpt-4.1 and gpt-4.1-mini work until 14 January 2027, says OpenAI';
/** For any other of OpenAI's current models. Its larger ones take tools only in another form of call than ours. */
const OPENAI_THINKS = 'It thinks before it answers: it may use up the limit of an answer doing so, and it can\'t use tools here.';

const LOCAL_NOTE = 'A model on this computer itself (localhost) isn\'t possible yet: a job container can\'t reach it. It needs an https address, as LLM Base URL';

const MODELS = {
  'claude-opus': { model: 'anthropic/claude-opus-5.6', see: OPENROUTER },
  'claude-sonnet': { model: 'anthropic/claude-sonnet-5.6', see: OPENROUTER },
  'claude-haiku': { model: 'anthropic/claude-haiku-5.5', see: OPENROUTER },
  openrouter: { model: 'anthropic/claude-sonnet-5.6', see: OPENROUTER },
  gemini: { model: 'gemini-3.8-flash', see: GOOGLE }, // gemini-2.5-pro is sent there by Google now
  'gemini-flash': { model: 'gemini-3.5-flash-lite', see: GOOGLE }, // and gemini-2.5-flash there
  grok: { model: 'grok-4.7', see: 'https://docs.x.ai/docs/models' },
  deepseek: { model: 'deepseek-flash', see: 'https://api-docs.deepseek.com/quick_start/pricing' },
  nvidia: { model: 'nvidia/nemotron-3-ultra-550b-a55b', see: NVIDIA },
  'kimi-nvidia': { model: 'moonshotai/kimi-k3.1-pro', see: NVIDIA },
  ollama: { model: 'llama3.3', see: 'https://ollama.com/library', note: LOCAL_NOTE },
  lmstudio: { note: LOCAL_NOTE },
  vllm: { note: LOCAL_NOTE },

  openai: { model: 'gpt-6-luna', see: OPENAI, note: OPENAI_NOTE },
  'openai-mini': { model: 'gpt-6-luna', see: OPENAI, note: OPENAI_NOTE },
  'openai-o3': { see: OPENAI, note: 'OpenAI switched o3 off on 11 December 2026' },
  kimi: { see: 'https://www.kimi.com/code/docs/en/', note: 'which models you can use depends on your membership' },
  // These lists couldn't be read on that day, or name no model for the API.
  mistral: { see: 'https://docs.mistral.ai/getting-started/models/models_overview/' },
  cohere: { see: 'https://docs.cohere.com/docs/models' },
  perplexity: { see: 'https://docs.perplexity.ai/getting-started/models' },
  groq: { see: 'https://console.groq.com/docs/models' },
  together: { see: 'https://docs.together.ai/docs/serverless-models' },
  fireworks: { see: 'https://fireworks.ai/models' },
};

/** The model to offer for this provider, or '' where the seller has to name one. */
const setupModel = (provider) => MODELS[provider]?.model ?? '';

/** What to read before the question for a model, or null. */
function modelHint(provider) {
  const { model, see, note } = MODELS[provider] ?? {};
  return [note && `${note}.`, see && `${model ? 'Other names' : 'The names of the models'}: ${see}`].filter(Boolean).join(' ') || null;
}

/** The model that a new sovagent will call with the general settings, also where they name none: what the setup writes into a listing, unless told otherwise. */
const modelInUse = (cfg) => cfg.llm.model || require('./executors/local-llm.js').LLM_PRESETS[cfg.llm.provider]?.model || '';

/**
 * The sovagents that a general model would hit by mistake: their settings name another provider and no model, so they would ask theirs for
 * this one. `configs`: [id, settings] of each.
 */
const hitByGeneralModel = (provider, configs) => configs.filter(([, c]) => c?.llmProvider && c.llmProvider !== provider && !c.llmModel).map(([id]) => id);

/** What to know of a model that somebody typed, or null. */
const modelNote = (baseUrl, model) => (isOpenAI(baseUrl) && !/^gpt-(6-luna|4)/.test(model) ? OPENAI_THINKS : null);

const isNamed = (name) => (String(name ?? '').trim() ? true : 'Type the name of the model, as your provider\'s list has it. Without one no hire can be answered.');

/**
 * `--model name:in:out`, what a buyer pays for a million tokens in and out: { model, inputTokenRate, outputTokenRate } per token, or null.
 * The last two parts are the prices, so a name may have colons of its own (`mistral:7b`).
 */
function pricedModel(spec) {
  const [, name, ...prices] = /^(.+):(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(String(spec)) ?? [];
  if (!name?.trim()) return null;
  const [inputTokenRate, outputTokenRate] = prices.map((p) => Number(p) / 1e6);
  return { model: name.trim(), inputTokenRate, outputTokenRate };
}

module.exports = { setupModel, modelHint, modelNote, modelInUse, hitByGeneralModel, isNamed, pricedModel };
