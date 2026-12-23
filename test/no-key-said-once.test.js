'use strict';
// "No API key configured" stood in the log of every dispatcher, also where each sovagent has its own key: it was said on loading, before anybody's settings were read.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { createStandin, until } = require('./helpers/standin-j41');
const { lacksModel } = require('../src/model-check');

const ROOT = path.join(__dirname, '..');
const cfg = (more = {}) => ({ executor: { type: 'local-llm' }, llm: {}, provider_keys: {}, ...more });
const node = (code, env) => execFileSync(process.execPath, ['-e', code], { cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test', ...env } });

test('loading an executor says nothing: nobody\'s settings are known then', () => {
  assert.equal(node("require('./src/executors/local-llm.js'); require('./src/executors/mcp.js');"), '');
});

test('a worker says which model it has, or that it has none', () => {
  const start = "const { LocalLLMExecutor: E } = require('./src/executors/local-llm.js'); new E().init({ id: 'j', description: 'x', amount: 1 }, { iAddress: 'i', sendChatMessage: async () => {} }, 'soul', { isReconnect: true, greetingOnly: true }).catch((e) => console.log(e.message));";
  assert.match(node(start), /\[LLM\] No API key .*can't answer.*\n.*no model to ask/);
  const own = node(start, { J41_LLM_PROVIDER: 'openai', J41_LLM_API_KEY: 'key-of-its-own' });
  assert.match(own, /\[LLM\] Provider: openai/);
  assert.doesNotMatch(own, /No API key|key-of-its-own/);
});

test('who lacks what', () => {
  assert.equal(lacksModel({ llmProvider: 'openai', llmApiKey: 'k' }, cfg()), '');
  assert.equal(lacksModel({ llmProvider: 'openai' }, cfg({ provider_keys: { openai: 'k' } })), '');
  assert.equal(lacksModel({}, cfg({ llm: { provider: 'groq', api_key: 'k' } })), '');
  assert.equal(lacksModel({ llmProvider: 'ollama' }, cfg()), '', 'needs no key');
  assert.equal(lacksModel({ executor: 'webhook' }, cfg()), '', 'has no model here');
  assert.equal(lacksModel({ llmProvider: 'openai' }, cfg({ provider_keys: { groq: 'k' } })), 'no API key for openai');
  assert.equal(lacksModel({ executor: 'mcp', llmProvider: 'openai' }, cfg()), 'no API key for openai', 'its model picks the tools');
  assert.equal(lacksModel({ executor: 'mcp', llmProvider: 'ollama' }, cfg()), '', 'needs no key there either');
  assert.equal(lacksModel({ llmProvider: 'custom', llmBaseUrl: 'http://m/v1', llmModel: 'home' }, cfg()), '');
  assert.equal(lacksModel({ llmBaseUrl: 'http://m/v1', llmModel: 'home' }, cfg()), 'no API key for home');
  assert.equal(lacksModel({}, cfg()), 'no model');
});

test('start says it for the sovagent that has none, and not for the one with a key of its own', async (t) => {
  const s = await createStandin({ agents: [{ id: 'agent-1' }, { id: 'agent-2', config: { llmApiKey: '' } }] });
  t.after(() => s.close());
  const d = await s.start();
  await until('the line', () => /agent-2: no API key/.test(d.out), 15000);
  assert.doesNotMatch(d.out, /agent-1: no API key|No API key configured/);
});
