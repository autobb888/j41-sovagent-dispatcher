'use strict';
/**
 * Stand-ins for the providers of LLM_PRESETS: each says no to what its own reference says that it refuses, in the form of its own errors.
 * No key, no network. `see`: the page that was read, on 26 December 2026. Where it says nothing about it, the stand-in ignores a parameter that it
 * doesn't know, and the words of a refusal are made up. (Groq's pages could only be read as excerpts in a search.) What a stand-in gets wrong, the call
 * itself learns at the seller: this shows that each form of a refusal is understood.
 */

const inOpenAIsForm = (message, param, code = 'unsupported_parameter') => ({ error: { message, type: 'invalid_request_error', param, code } });
const unsupported = (p) => [400, inOpenAIsForm(`Unsupported parameter: '${p}' is not supported with this model.${p === 'max_tokens' ? " Use 'max_completion_tokens' instead." : ''}`, p)];
const inAList = (p) => [422, { detail: [{ type: 'extra_forbidden', loc: ['body', p], msg: 'Extra inputs are not permitted', input: 1 }] }];
const takes = (...names) => new Set(['model', 'messages', 'stream', 'stream_options', 'tools', ...names]);

const plain = (message, type = 'invalid_request_error') => ({ error: { message, type } });
const BOTH = ['max_tokens', 'max_completion_tokens'];
/** `value` or nothing. */
const onlyTemperature = (value) => (b) => (b.temperature !== undefined && b.temperature !== value ? [400, plain(`invalid temperature: only ${value} is allowed for this model`)] : null);

/** `takes`: what it knows. `unknown(p)`: what it says to anything else; without it, that is ignored. `also(body)`: a refusal of its own. */
const PROVIDERS = {
  openai: {
    see: 'https://platform.openai.com/docs/api-reference/chat/create',
    takes: takes('max_completion_tokens', 'reasoning_effort'), unknown: unsupported,
    also: (b) => (b.tools && b.reasoning_effort !== 'none' ? [400, inOpenAIsForm(`Function tools with reasoning_effort are not supported for ${b.model} in /v1/chat/completions. Please use /v1/responses instead.`, 'reasoning_effort')] : null),
  },
  azure: { // its thinking models
    see: 'https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/reasoning',
    takes: takes('max_completion_tokens', 'reasoning_effort'), unknown: (p) => [400, inOpenAIsForm(`Unrecognized request argument supplied: ${p}`, null, null)],
  },
  gemini: { see: 'https://aistudio.google.com/docs/openai', takes: takes(...BOTH, 'temperature', 'reasoning_effort') },
  grok: {
    see: 'https://docs.grok.com/developers/model-capabilities/text/reasoning', takes: takes(...BOTH, 'temperature', 'reasoning_effort'),
    also: (b) => (b.reasoning_effort === 'none' ? [400, { code: 'Client specified an invalid argument', error: `Argument not supported on this model: reasoning_effort` }] : null),
  },
  mistral: { see: 'https://docs.mistral.ai/resources/error-glossary', takes: takes('max_tokens', 'temperature', 'reasoning_effort'), unknown: inAList },
  deepseek: { see: 'https://api-docs.deepseek.com/guides/thinking_mode', takes: takes('max_tokens', 'temperature', 'reasoning_effort') },
  cohere: { see: 'https://docs.cohere.com/docs/compatibility-api', takes: takes('max_tokens', 'temperature', 'reasoning_effort') },
  perplexity: {
    see: 'https://docs.perplexity.ai/api-reference/gateway-chat-completions-post', takes: takes(...BOTH, 'temperature', 'reasoning_effort'),
    unknown: (p) => [400, { error: { code: 400, message: `invalid request body: json: unknown field "${p}"`, param: p, type: 'invalid_request_error' } }],
  },
  groq: { see: 'https://console.groq.com/docs/openai', takes: takes(...BOTH, 'temperature', 'reasoning_effort'), unknown: (p) => [400, plain(`property '${p}' is unsupported`)] },
  together: { see: 'https://docs.together.ai/reference/chat-completions-1', takes: takes('max_tokens', 'temperature', 'reasoning_effort') },
  fireworks: {
    see: 'https://docs.fireworks.ai/api-reference/post-chatcompletions', takes: takes(...BOTH, 'temperature', 'reasoning_effort'), unknown: (p) => [400, plain(`Extra inputs are not permitted, field: '${p}'`)],
    also: (b) => (BOTH.every((n) => n in b) ? [400, plain('max_completion_tokens cannot be specified together with max_tokens')] : null),
  },
  nvidia: {
    see: 'https://docs.nvidia.com/nim/llama-3-1-nemotron-safety-guard-8b/api-reference/create-chat-completion-v-1-chat-completions-post',
    takes: takes(...BOTH, 'temperature', 'reasoning_effort', 'chat_template_kwargs'), unknown: inAList,
  },
  kimi: { see: 'https://platform.kimi.ai/docs/api/models-overview', takes: takes(...BOTH, 'temperature', 'reasoning_effort'), also: onlyTemperature(1) },
  openrouter: { see: 'https://openrouter.ai/docs/guides/routing/provider-selection', takes: takes(...BOTH, 'temperature', 'reasoning_effort') },
  ollama: { see: 'https://docs.ollama.com/api/openai-compatibility', takes: takes(...BOTH, 'temperature', 'reasoning_effort') },
  lmstudio: { see: 'https://lmstudio.ai/docs/developer/openai-compat/chat-completions', takes: takes('max_tokens', 'temperature') },
  vllm: { see: 'https://raw.githubusercontent.com/vllm-project/vllm/main/vllm/entrypoints/openai/chat_completion/protocol.py', takes: takes(...BOTH, 'temperature', 'reasoning_effort') },
};
for (const [name, as] of Object.entries({ 'openai-mini': 'openai', 'openai-o3': 'openai', 'claude-opus': 'openrouter', 'claude-sonnet': 'openrouter', 'claude-haiku': 'openrouter', 'gemini-flash': 'gemini', 'kimi-nvidia': 'nvidia' })) PROVIDERS[name] = PROVIDERS[as];

/** The hard ones. */
const HARD = {
  'refuses everything it doesn\'t know': { takes: takes(), unknown: (p) => [400, { error: `unknown field "${p}"` }] },
  'answers 422 with a list': { takes: takes('max_completion_tokens'), unknown: inAList },
  'names nothing': { takes: takes('max_completion_tokens'), unknown: () => [400, { error: { message: 'Bad request', type: 'invalid_request_error', param: null, code: null } }] },
  'answers a refusal with a page of HTML': { takes: takes('max_tokens'), unknown: () => [400, '<html><head><title>400</title></head><body><h1>Bad Request</h1></body></html>'] },
};

/** What `rules` answers to this body: [status, body]. */
function answerOf(rules, body, { text = 'An answer.', finish = 'stop' } = {}) {
  const refusal = rules.also?.(body) ?? (rules.unknown && Object.keys(body).filter((p) => !rules.takes.has(p)).map(rules.unknown)[0]);
  return refusal ?? [200, { choices: [{ message: { role: 'assistant', content: text }, finish_reason: finish }], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } }];
}

/**
 * Every call of this process to a model, answered by `rules`: over fetch and over undici, as our callers use them. `calls`: { url, headers, text, body }.
 * `answer(body, call)`, if given, is asked first: [status, body], or an Error to throw.
 */
function standIn(t, rules, answer) {
  const undici = require('undici');
  const s = { calls: [], rules, answer };
  const before = [globalThis.fetch, undici.fetch];
  globalThis.fetch = undici.fetch = async (url, o = {}) => {
    const call = { url: String(url), headers: o.headers, text: String(o.body ?? ''), body: o.body ? JSON.parse(o.body) : null };
    s.calls.push(call);
    const own = s.answer?.(call.body, call, o);
    const said = (own instanceof Promise ? await own : own) ?? answerOf(s.rules, call.body);
    if (said instanceof Error) throw said;
    const [status, body] = said;
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': typeof body === 'string' ? 'text/html' : 'application/json' } });
  };
  t.after(() => { [globalThis.fetch, undici.fetch] = before; });
  return s;
}

module.exports = { PROVIDERS, HARD, answerOf, standIn, unsupported, inAList, inOpenAIsForm };
