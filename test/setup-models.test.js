'use strict';
/** Which model the setup offers. Its real questions run here, answered by test/fixtures/write-driver.js. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { homeOf, runWrites } = require('./helpers/write-run');
const { LLM_PRESETS } = require('../src/executors/local-llm');
const { modelHint, modelInUse } = require('../src/setup-models');

const dirOf = (home) => path.join(home, '.j41', 'dispatcher');
const screen = (home, name, answers) => runWrites(home, ['screen', name, JSON.stringify({ agentId: ['a'], confirm: [true], ...answers })]);

test('the settings of one sovagent: a name is offered or asked for, and one that is there stays', async (t) => {
  const home = homeOf(t);
  const file = path.join(dirOf(home), 'agents', 'a', 'agent-config.json');
  const set = async (answers) => {
    const { code, said } = await screen(home, 'executorConfigScreen', { executor: ['local-llm'], key: ['key-1'], ...answers });
    assert.equal(code, 0, said);
    const { llmProvider, llmModel } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { said, llm: [llmProvider, llmModel] };
  };
  assert.deepEqual((await set({ provider: ['gemini'] })).llm, ['gemini', 'gemini-3.8-flash']);
  const asked = await set({ provider: ['groq'], model: ['', 'their-model'] });
  assert.deepEqual(asked.llm, ['groq', 'their-model']);
  assert.match(asked.said, /https:\/\/console\.groq\.com\/docs\/models[^]*refused "" for model: Type the name of the model/);
  assert.deepEqual((await set({ provider: ['groq'] })).llm, ['groq', 'their-model'], 'Enter keeps the name that is there');
  for (const provider of ['openai', 'openai-mini']) {
    const offered = await set({ provider: [provider] });
    assert.deepEqual(offered.llm, [provider, 'gpt-6-luna']);
    assert.match(offered.said, /gpt-4\.1 and gpt-4\.1-mini work until 14 January 2027/);
    assert.doesNotMatch(offered.said, /may use up the limit/);
  }
  assert.match((await set({ provider: ['openai'], model: ['gpt-6-terra'] })).said, /may use up the limit[^]*can't use tools here/);
  assert.match((await set({ provider: ['openai-o3'], model: ['', 'gpt-6-luna'] })).said, /switched o3 off[^]*refused "" for model/);
});

test('a model on this computer: the setup says before the question that it can\'t be used yet', () => {
  for (const provider of ['ollama', 'lmstudio', 'vllm']) assert.match(modelHint(provider), /localhost\) isn't possible yet[^]*https address/, provider);
  assert.equal(modelHint('custom'), null);
});

test('the general settings get the model too, and no sovagent gets one that its provider doesn\'t have', async (t) => {
  const home = homeOf(t);
  const toml = path.join(dirOf(home), 'config.toml');
  await screen(home, 'llmScreen', { provider: ['deepseek'], key: ['key-1'] });
  assert.match(fs.readFileSync(toml, 'utf8'), /provider = "deepseek"\nmodel = "deepseek-flash"/);

  const before = fs.readFileSync(toml, 'utf8');
  fs.writeFileSync(path.join(dirOf(home), 'agents', 'a', 'agent-config.json'), JSON.stringify({ llmProvider: 'mistral' }));
  const { said } = await screen(home, 'llmScreen', { provider: ['grok'], key: ['key-2'] });
  assert.match(said, /Nothing was changed\. a: a provider of its own, but no model\./);
  assert.equal(fs.readFileSync(toml, 'utf8'), before);
});

test('the setup and `providers` say of a2a that it isn\'t usable at the moment', async (t) => {
  const home = homeOf(t);
  const { said } = await screen(home, 'executorConfigScreen', { executor: ['a2a'], url: ['https://x.example'] });
  assert.match(said, /a2a +Agent-to-Agent — not usable at the moment/);
  assert.match((await runWrites(home, ['providers'])).said, /a2a +Agent-to-Agent \(not usable at the moment/);
});

test('what a sovagent without a model name of its own calls is what it was', () => {
  const names = { openai: 'gpt-4.1', 'openai-mini': 'gpt-4.1-mini', 'claude-opus': 'anthropic/claude-opus-4-6', 'claude-sonnet': 'anthropic/claude-sonnet-4-6', gemini: 'gemini-2.5-pro', mistral: 'mistral-large-latest', openrouter: 'anthropic/claude-sonnet-4-6', kimi: 'kimi-k2.5' };
  for (const [provider, model] of Object.entries(names)) assert.equal(LLM_PRESETS[provider].model, model);
});

test('each provider has a name to offer, or a place where its names stand', () => {
  for (const provider of Object.keys(LLM_PRESETS).filter((p) => !['azure', 'custom', 'lmstudio', 'vllm'].includes(p))) assert.match(modelHint(provider), /https:\/\//, provider);
  assert.equal(modelInUse({ llm: { provider: 'openai', model: '' } }), 'gpt-4.1', 'a listing names what is called, not what the setup would offer');
  assert.equal(modelInUse({ llm: { provider: 'grok', model: 'mine' } }), 'mine');
  assert.equal(modelInUse({ llm: { provider: '', model: '' } }), '');
});
