'use strict';
/** A model's key only goes to the address that it belongs to: what a worker gets, readable or sealed, and whom the dispatcher asks whether the model is there. */
process.env.NODE_ENV = 'test';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'model-settings-'));
for (const name of Object.keys(process.env)) if (name.startsWith('J41_LLM_')) delete process.env[name];
const test = require('node:test');
const assert = require('node:assert/strict');
const TOML = require('@iarna/toml');
const { loadDispatcherConfig, migrateLegacyEnv, CONFIG_FILE } = require('../src/config-loader');
const { resolveAgentLLMConfig } = require('../src/preflight-gate');
const { modelNotSet, modelGoneText, modelOf } = require('../src/model-check');
const { sealedEnv } = require('../src/sealed-hires/worker-env');

const GATEWAY = 'https://my-gateway.example/v1';
const OPENROUTER = 'https://openrouter.ai/api/v1';
const GOOGLE = 'https://generativelanguage.googleapis.com/v1beta/openai';
const at = (doc) => ({ executor: { type: 'local-llm' }, llm: { provider: '', model: '', base_url: '', api_key: '', ...doc.llm }, provider_keys: doc.provider_keys || {} });
const asks = (own, doc) => { const { baseUrl, apiKey } = resolveAgentLLMConfig(own, at(doc)); return [baseUrl, apiKey]; };

/** What a worker is told by the program itself, whose general settings are read when it is loaded. */
function workerOf(own, doc, env = {}) {
  fs.mkdirSync(path.dirname(CONFIG_FILE()), { recursive: true });
  fs.writeFileSync(CONFIG_FILE(), TOML.stringify(doc));
  Object.assign(process.env, env);
  delete require.cache[require.resolve('../src/cli.js')];
  require('../src/config-loader').invalidateConfigCache();
  const { buildContainerEnv } = require('../src/cli.js');
  for (const name of Object.keys(env)) delete process.env[name];
  const all = buildContainerEnv({ id: 'j', lifecycle: {} }, { id: 'a', identity: 'a@' }, own, '', '/w', '/w/keys.json');
  const sealed = sealedEnv(all, { jobId: 'j', agentId: 'a', work: '/w', way: '/s' });
  const llm = (e) => ({ url: e.J41_LLM_BASE_URL || '', key: e.J41_LLM_API_KEY || '', model: e.J41_LLM_MODEL || '' });
  assert.deepEqual(llm(sealed), llm(all), 'a sealed hire\'s worker has the same');
  return { ...llm(all), env: all };
}

const OWN = { executor: 'local-llm', llmProvider: 'claude-sonnet', llmModel: 'anthropic/claude-sonnet-5.6', llmApiKey: 'sk-or-its-own' };

test('a sovagent with a provider and key of its own asks that provider, whatever the general address is', () => {
  const general = { llm: { provider: 'custom', base_url: GATEWAY, model: 'home' }, provider_keys: { custom: 'gateway-key' } };
  const { url, key, env } = workerOf(OWN, general);
  assert.deepEqual([url, key, env.OPENROUTER_API_KEY], [OPENROUTER, 'sk-or-its-own', 'sk-or-its-own']);
  assert.equal(workerOf({ ...OWN, executor: 'mcp' }, general).url, OPENROUTER, 'and with an MCP server');
  assert.deepEqual(asks(OWN, general), [OPENROUTER, 'sk-or-its-own']);
  assert.equal(modelOf({ ...OWN, executor: 'mcp' }, at(general)).baseUrl, OPENROUTER);
  // For one run, by the environment.
  const once = workerOf(OWN, { llm: { provider: 'openai', model: 'm' }, provider_keys: { openai: 'k' } }, { J41_LLM_BASE_URL: GATEWAY, J41_LLM_API_KEY: 'gateway-key' });
  assert.deepEqual([once.url, once.key], [OPENROUTER, 'sk-or-its-own']);
  // An address of its own counts.
  assert.deepEqual(asks({ ...OWN, llmBaseUrl: 'https://own.example/v1' }, general), ['https://own.example/v1', 'sk-or-its-own']);
});

test('who is set up as the general provider sends the same call as before', () => {
  const general = { llm: { provider: 'openai', base_url: GATEWAY, model: 'm' }, provider_keys: { openai: 'the-key' } };
  for (const own of [{}, null, { llmProvider: 'openai' }]) {
    const { url, key, model } = workerOf(own, general);
    assert.deepEqual([url, key, model], [GATEWAY, 'the-key', 'm']);
    assert.deepEqual(asks(own || {}, general), [GATEWAY, 'the-key']);
  }
  assert.deepEqual(asks({}, { llm: { provider: 'groq', api_key: 'k' } }), ['https://api.groq.com/openai/v1', 'k']);
  assert.deepEqual(asks({ llmBaseUrl: GATEWAY }, { llm: { provider: 'groq', api_key: 'k' } }), [GATEWAY, 'k'], 'only another address for it');
  assert.deepEqual(asks({ llmProvider: 'custom' }, { llm: { base_url: GATEWAY, api_key: 'k' } }), [GATEWAY, 'k'], 'an address without a provider is `custom`');
});

test('the general key goes to no other provider\'s address, and counts for those that it is meant for', () => {
  const groq = 'https://api.groq.com/openai/v1';
  const own = { llmProvider: 'groq', llmModel: 'm' };
  assert.deepEqual(asks(own, { llm: { provider: 'custom', base_url: GATEWAY, api_key: 'gateway-key' } }), [groq, '']);
  assert.deepEqual(asks(own, { llm: { base_url: GATEWAY, api_key: 'gateway-key' } }), [groq, '']);
  assert.deepEqual(asks(own, { llm: { provider: 'openai', api_key: 'openai-key' } }), [groq, '']);
  assert.deepEqual(asks({ llmProvider: 'custom', llmBaseUrl: 'https://own.example/v1', llmModel: 'm' }, { llm: { provider: 'openai', api_key: 'openai-key' } }), ['https://own.example/v1', '']);
  assert.match(modelNotSet(own, at({ llm: { provider: 'openai', api_key: 'openai-key' } })).why, /^no API key for groq$/);
  // The same provider under another name; one key and no provider; a general provider that has its own line, or needs no key.
  assert.deepEqual(asks({ llmProvider: 'openai-mini' }, { llm: { provider: 'openai', api_key: 'k' } }), ['https://api.openai.com/v1', 'k']);
  assert.deepEqual(asks(own, { llm: { api_key: 'k' } }), [groq, 'k']);
  assert.deepEqual(asks(own, { llm: { provider: 'openai', api_key: 'k' }, provider_keys: { openai: 'openai-key' } }), [groq, 'k']);
  assert.deepEqual(asks(own, { llm: { provider: 'ollama', api_key: 'k' } }), [groq, 'k']);
});

test('another general provider for one run: the address and the key that the file has for its own don\'t go there', () => {
  const file = (more) => ({ llm: { provider: 'custom', base_url: GATEWAY, api_key: 'gateway-key', model: 'm' }, ...more });
  const run = (own, doc, env) => { const { url, key } = workerOf(own, doc, env); return [url, key]; };
  const groq = 'https://api.groq.com/openai/v1';
  assert.deepEqual(run({}, file({ provider_keys: { groq: 'groq-key' } }), { J41_LLM_PROVIDER: 'groq' }), [groq, 'groq-key']);
  assert.deepEqual(run({}, file(), { J41_LLM_PROVIDER: 'groq' }), [groq, '']);
  assert.deepEqual(run({}, file(), { J41_LLM_PROVIDER: 'groq', J41_LLM_API_KEY: 'k', J41_LLM_BASE_URL: 'https://other.example/v1' }), ['https://other.example/v1', 'k']);
  assert.deepEqual(run({}, file(), { J41_LLM_PROVIDER: 'custom' }), [GATEWAY, 'gateway-key']);
  assert.deepEqual(run({ llmProvider: 'custom', llmBaseUrl: GATEWAY }, file(), { J41_LLM_PROVIDER: 'groq' }), [GATEWAY, 'gateway-key'], 'its own provider keeps it');
});

test('no address of its own, and the general one is another provider\'s: one sentence says what is missing', () => {
  const general = at({ llm: { provider: 'custom', base_url: GATEWAY, model: 'home', api_key: 'k' } });
  for (const llmApiKey of ['its-own', undefined]) {
    const gone = modelNotSet({ llmProvider: 'azure', llmModel: 'gpt', llmApiKey }, general);
    assert.equal(gone.code, 'MODEL_NOT_SET');
    assert.match(modelGoneText(gone), /^no address for azure, so it can't answer a hire \(MODEL_NOT_SET\)\. To do: .*llmBaseUrl in its agent-config\.json/);
  }
  assert.match(modelNotSet({ llmProvider: 'custom', llmModel: 'm' }, at({ llm: { provider: 'openai', api_key: 'k' } })).why, /^no address for custom$/);
  assert.match(modelNotSet({ llmProvider: 'claude', llmApiKey: 'k' }, general).why, /^"claude" is no provider on the list/);
  assert.equal(modelNotSet({ llmProvider: 'azure', llmBaseUrl: 'https://x.example/v1', llmModel: 'gpt', llmApiKey: 'k' }, general), null);
  assert.equal(modelNotSet({}, general), null);
});

test('a key under an old name, or that of the same provider\'s other name, is read by the provider that it belongs to and by no other', () => {
  const keys = { google: 'google-key', xai: 'xai-key', anthropic: 'anthropic-key', kimi: 'kimi-key', openai: 'openai-key', openrouter: 'openrouter-key' };
  const keyFor = (llmProvider, provider_keys = keys, llm = {}) => asks({ llmProvider }, { llm, provider_keys })[1];
  assert.deepEqual(['gemini', 'gemini-flash', 'grok', 'openai-mini', 'claude-sonnet', 'openrouter'].map((p) => keyFor(p)), ['google-key', 'google-key', 'xai-key', 'openai-key', 'openrouter-key', 'openrouter-key']);
  for (const provider of ['kimi-nvidia', 'nvidia', 'groq', 'azure', 'custom', 'deepseek']) assert.equal(keyFor(provider), '', provider);
  assert.equal(keyFor('claude-opus', { anthropic: 'anthropic-key' }), '', 'OpenRouter never gets a key of Anthropic');
  assert.match(modelNotSet({ llmProvider: 'claude-opus' }, at({ provider_keys: { anthropic: 'anthropic-key' } })).why, /^no API key for claude-opus .*OpenRouter/);
  assert.equal(keyFor('gemini', { gemini: 'right', google: 'old' }), 'right', 'the right name counts first');
  assert.equal(keyFor('gemini', { google: 'old' }, { provider: 'gemini', api_key: 'general' }), 'general', 'who runs with the general key keeps it');
  // At an address that somebody typed it isn't known whose key that is.
  assert.deepEqual(asks({ llmProvider: 'gemini', llmBaseUrl: GATEWAY }, { provider_keys: { google: 'google-key' } }), [GATEWAY, '']);
  assert.deepEqual(asks({ llmProvider: 'openai-mini' }, { llm: { provider: 'openai', base_url: GATEWAY }, provider_keys: { openai: 'gateway-key' } }), ['https://api.openai.com/v1', '']);
});

test('the move from an old .env writes each key under a name that is read', (t) => {
  const moved = (lines, before = '') => {
    const env = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'old-env-')), '.env');
    t.after(() => fs.rmSync(path.dirname(env), { recursive: true, force: true }));
    fs.writeFileSync(env, `${lines.join('\n')}\n`);
    fs.mkdirSync(path.dirname(CONFIG_FILE()), { recursive: true });
    fs.writeFileSync(CONFIG_FILE(), before);
    assert.equal(migrateLegacyEnv({ envFile: env }).migrated, true);
    return TOML.parse(fs.readFileSync(CONFIG_FILE(), 'utf8'));
  };
  const all = moved(['J41_LLM_PROVIDER=gemini', 'GOOGLE_API_KEY=g', 'XAI_API_KEY=x', 'OPENAI_API_KEY=o', 'OPENROUTER_API_KEY=r', 'KIMI_API_KEY=k', 'AZURE_OPENAI_API_KEY=z', 'ANTHROPIC_API_KEY=a']);
  assert.deepEqual(all.provider_keys, { gemini: 'g', grok: 'x', openai: 'o', openrouter: 'r', kimi: 'k', azure: 'z', anthropic: 'a' });
  const cfg = loadDispatcherConfig({ skipMigration: true });
  assert.deepEqual([resolveAgentLLMConfig({}, cfg).baseUrl, resolveAgentLLMConfig({}, cfg).apiKey], [GOOGLE, 'g']);
  // Under the name of the provider that is set: two of them can share a variable and have different addresses.
  assert.deepEqual(moved(['KIMI_API_KEY=k', 'J41_LLM_PROVIDER=kimi-nvidia']).provider_keys, { 'kimi-nvidia': 'k' });
  assert.deepEqual(moved(['GOOGLE_API_KEY=g'], '[llm]\nprovider = "gemini-flash"\n').provider_keys, { 'gemini-flash': 'g' });
  assert.deepEqual(moved(['GOOGLE_API_KEY=old'], '[provider_keys]\ngemini = "newer"\n').provider_keys, { gemini: 'newer' });
});

test('a worker started by hand: what KIMI_… sets is for Kimi alone', () => {
  const { resolveLLMConfig } = require('../src/executors/local-llm');
  const of = (env) => { Object.assign(process.env, env); const { baseUrl, apiKey } = resolveLLMConfig(); for (const k of Object.keys(env)) delete process.env[k]; return [baseUrl, apiKey]; };
  assert.deepEqual(of({ J41_LLM_PROVIDER: 'groq', KIMI_API_KEY: 'k', KIMI_BASE_URL: GATEWAY }), ['https://api.groq.com/openai/v1', '']);
  assert.deepEqual(of({ KIMI_API_KEY: 'k', KIMI_BASE_URL: GATEWAY }), [GATEWAY, 'k']);
  assert.deepEqual(of({ J41_LLM_PROVIDER: 'kimi', KIMI_API_KEY: 'k' }), ['https://api.kimi.com/coding/v1', 'k']);
});
