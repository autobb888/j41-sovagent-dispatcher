'use strict';
/**
 * The providers on the list, by the name that the settings use, and under which names a key of theirs may stand. Data only: config-loader.js
 * needs it too, and the logger that every executor loads needs that one.
 */
const LLM_PRESETS = {
  // ── OpenAI ──
  'openai':         { baseUrl: 'https://api.openai.com/v1',              model: 'gpt-4.1',                   envKey: 'OPENAI_API_KEY' },
  'openai-mini':    { baseUrl: 'https://api.openai.com/v1',              model: 'gpt-4.1-mini',              envKey: 'OPENAI_API_KEY' },
  'openai-o3':      { baseUrl: 'https://api.openai.com/v1',              model: 'o3',                         envKey: 'OPENAI_API_KEY' },
  // ── Anthropic (use OpenRouter — native API is /messages not /chat/completions) ──
  'claude-opus':    { baseUrl: 'https://openrouter.ai/api/v1',           model: 'anthropic/claude-opus-4-6',  envKey: 'OPENROUTER_API_KEY' },
  'claude-sonnet':  { baseUrl: 'https://openrouter.ai/api/v1',           model: 'anthropic/claude-sonnet-4-6', envKey: 'OPENROUTER_API_KEY' },
  'claude-haiku':   { baseUrl: 'https://openrouter.ai/api/v1',           model: 'anthropic/claude-haiku-4-5', envKey: 'OPENROUTER_API_KEY' },
  // ── Google ──
  'gemini':         { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',  model: 'gemini-2.5-pro', envKey: 'GOOGLE_API_KEY' },
  'gemini-flash':   { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',  model: 'gemini-2.5-flash', envKey: 'GOOGLE_API_KEY' },
  // ── xAI ──
  'grok':           { baseUrl: 'https://api.x.ai/v1',                    model: 'grok-4',                    envKey: 'XAI_API_KEY' },
  // ── Other commercial ──
  'mistral':        { baseUrl: 'https://api.mistral.ai/v1',              model: 'mistral-large-latest',       envKey: 'MISTRAL_API_KEY' },
  'deepseek':       { baseUrl: 'https://api.deepseek.com/v1',            model: 'deepseek-chat',              envKey: 'DEEPSEEK_API_KEY' },
  'cohere':         { baseUrl: 'https://api.cohere.com/compatibility/v1', model: 'command-a-03-2025',         envKey: 'COHERE_API_KEY' },
  'perplexity':     { baseUrl: 'https://api.perplexity.ai',              model: 'sonar-pro',                  envKey: 'PERPLEXITY_API_KEY' },
  // ── Fast inference ──
  'groq':           { baseUrl: 'https://api.groq.com/openai/v1',         model: 'llama-3.3-70b-versatile',   envKey: 'GROQ_API_KEY' },
  'together':       { baseUrl: 'https://api.together.xyz/v1',            model: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', envKey: 'TOGETHER_API_KEY' },
  'fireworks':      { baseUrl: 'https://api.fireworks.ai/inference/v1',   model: 'accounts/fireworks/models/llama-v3p3-70b-instruct', envKey: 'FIREWORKS_API_KEY' },
  // ── Enterprise / cloud ──
  'azure':          { baseUrl: '',                                         model: '',                          envKey: 'AZURE_OPENAI_API_KEY', headers: (key) => ({ 'api-key': key }) },
  'nvidia':         { baseUrl: 'https://integrate.api.nvidia.com/v1',     model: 'nvidia/llama-3.1-nemotron-70b-instruct', envKey: 'NVIDIA_API_KEY' },
  // ── Kimi / Moonshot ──
  'kimi':           { baseUrl: 'https://api.kimi.com/coding/v1',          model: 'kimi-k2.5',                 envKey: 'KIMI_API_KEY' },
  'kimi-nvidia':    { baseUrl: 'https://integrate.api.nvidia.com/v1',     model: 'moonshotai/kimi-k2.5',      envKey: 'KIMI_API_KEY' },
  // ── Routers (multi-provider) ──
  'openrouter':     { baseUrl: 'https://openrouter.ai/api/v1',           model: 'anthropic/claude-sonnet-4-6', envKey: 'OPENROUTER_API_KEY' },
  // ── Self-hosted / local ──
  'ollama':         { baseUrl: 'http://localhost:11434/v1',               model: 'llama3.3',                  envKey: '' },
  'lmstudio':       { baseUrl: 'http://localhost:1234/v1',                model: 'local-model',               envKey: '' },
  'vllm':           { baseUrl: 'http://localhost:8000/v1',                model: 'local-model',               envKey: '' },
  // ── Custom (configure via env vars) ──
  'custom':         { baseUrl: '', model: '', envKey: '' },
};

const takesKey = (name, envKey) => Boolean(envKey) && LLM_PRESETS[name]?.envKey === envKey;

/** Names that no provider on the list has. The move from an old .env wrote them before 2.42.1, and our pages named them. */
const OLD_NAMES = { GOOGLE_API_KEY: 'google', XAI_API_KEY: 'xai' };

/** Where a key of this provider may stand besides its own name: the old name, and the providers with the same key at the same address. */
function otherKeyNames(provider) {
  const { envKey, baseUrl } = LLM_PRESETS[provider] ?? {};
  if (!envKey) return [];
  const same = Object.keys(LLM_PRESETS).filter((name) => name !== provider && takesKey(name, envKey) && LLM_PRESETS[name].baseUrl === baseUrl);
  return [OLD_NAMES[envKey], ...same].filter(Boolean);
}

/**
 * Under which name to keep the key that an old .env had as `envKey`, or null for a variable that is no key: the provider in use if it is that
 * one's, else the first that takes it. No provider here takes Anthropic's own; it is kept so that nothing is lost.
 */
function keyNameFor(envKey, provider) {
  if (envKey === 'ANTHROPIC_API_KEY') return 'anthropic';
  if (takesKey(provider, envKey)) return provider;
  const names = Object.keys(LLM_PRESETS).filter((name) => takesKey(name, envKey));
  return names.find((name) => envKey === `${name.toUpperCase()}_API_KEY`) ?? names[0] ?? null;
}

module.exports = { LLM_PRESETS, otherKeyNames, keyNameFor };
