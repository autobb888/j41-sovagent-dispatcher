'use strict';
/** The setup tries the model that was typed, in quickstart and on both screens of the dashboard, against a provider that is made up. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { homeOf, runWrites } = require('./helpers/write-run');
const { addressOf, looksLikeAddress } = require('../src/model-try');

const AT = 'https://llm.example.com/v1';
const PROVIDER = { at: AT, key: 'the-right-key', models: ['their-model'] };
const PRELOAD = `--require ${JSON.stringify(path.join(__dirname, 'helpers', 'typed-model.js'))}`;
const dirOf = (home) => path.join(home, '.j41', 'dispatcher');
const tomlOf = (home) => require('@iarna/toml').parse(fs.readFileSync(path.join(dirOf(home), 'config.toml'), 'utf8'));
const settingsOf = (home) => JSON.parse(fs.readFileSync(path.join(dirOf(home), 'agents', 'a', 'agent-config.json'), 'utf8'));

/** A home with that provider. `asked()`: what it was asked since the last look. */
function withProvider(t, provider = PROVIDER) {
  const home = homeOf(t);
  const file = path.join(home, 'asked');
  const env = { MODEL_AT: JSON.stringify(provider), MODEL_ASKED: file, NODE_OPTIONS: PRELOAD };
  const asked = () => { const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''; fs.rmSync(file, { force: true }); return text.split('\n').filter(Boolean).map((l) => JSON.parse(l)); };
  const showsNoKey = (said) => { for (const key of ['the-right-key', 'a-wrong-key']) assert.equal(said.includes(key), false, `shows ${key}: ${said}`); };
  const screen = async (name, answers) => {
    const { code, said } = await runWrites(home, ['screen', name, JSON.stringify({ agentId: ['a'], confirm: [true], executor: ['local-llm'], ...answers })], { env });
    assert.equal(code, 0, said);
    showsNoKey(said);
    return said;
  };
  /** quickstart with these lines typed, from the question for the provider on. */
  const quickstart = (typed) => new Promise((resolve, reject) => {
    const { NODE_ENV: _, ...parent } = process.env;
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'quickstart'], { env: { ...parent, HOME: home, J41_API_URL: 'http://127.0.0.1:9', J41_SIGNING_MODE: 'light', ...env } });
    const limit = setTimeout(() => child.kill('SIGKILL'), 60_000);
    const lines = ['agent', 'box', 'general-assistant', ...typed, 'local'];
    let said = '';
    child.stdout.on('data', (c) => { said += c; if (/: $/.test(c) && lines.length) child.stdin.write(`${lines.shift()}\n`); });
    child.stderr.on('data', (c) => { said += c; });
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(limit);
      try { assert.deepEqual([code, lines], [0, []], said); showsNoKey(said); resolve(said); } catch (e) { reject(e); }
    });
  });
  return { home, asked, screen, quickstart };
}

test('an address is taken in each way that a provider\'s help shows it, and refused where `start` would refuse it', () => {
  for (const typed of [AT, `${AT}/`, `${AT}/chat/completions`, `${AT}/chat/completions/`, `  ${AT} `, 'llm.example.com/v1', `${AT}/completions`]) assert.deepEqual(addressOf(typed), { url: AT }, typed);
  assert.deepEqual(addressOf('http://localhost:8000/v1'), { url: 'http://localhost:8000/v1' });
  for (const typed of ['', 'their-name', 'http://llm.example.com/v1', 'https://192.168.1.5/v1', 'https://10.0.0.2', 'not an address']) assert.equal(typeof addressOf(typed).no, 'string', typed);
  for (const typed of ['https://x.example', 'llm.example.com/v1', 'llm.example.com:8443']) assert.equal(looksLikeAddress(typed), true, typed);
  for (const typed of ['openai', 'claude', 'gpt 4', '']) assert.equal(looksLikeAddress(typed), false, typed);
});

test('quickstart: a provider that isn\'t on the list works by its address, and what was tried is what is saved', async (t) => {
  const { home, asked, quickstart } = withProvider(t);
  const said = await quickstart(['their-name', '', 'their-name', `${AT}/chat/completions`, 'their-model', 'the-right-key']);
  assert.match(said, /I don't know "their-name"[^]*What is its address\?[^]*✓ their-model answers\./);
  assert.deepEqual(asked(), [{ url: `${AT}/chat/completions`, key: 'the-right-key', model: 'their-model', tools: false }]);
  const saved = tomlOf(home);
  assert.deepEqual([saved.llm, saved.provider_keys], [{ provider: 'custom', base_url: AT, model: 'their-model' }, { custom: 'the-right-key' }]);

  // The address in place of a name; without its /v1, it is found. Afterwards another provider: the address goes.
  assert.match(await quickstart(['llm.example.com', 'their-model', 'the-right-key']), /✓ their-model answers at https:\/\/llm\.example\.com\/v1\./);
  assert.equal(tomlOf(home).llm.base_url, AT);
  await quickstart(['groq', 'a-model', '']);
  assert.deepEqual(tomlOf(home).llm, { provider: 'groq', model: 'a-model' });
});

test('quickstart: a wrong key, then a wrong name: each is asked for again, and only what works is saved', async (t) => {
  const { home, asked, quickstart } = withProvider(t);
  const said = await quickstart([AT, 'no-model', 'a-wrong-key', 'the-right-key', 'their-model']);
  assert.match(said, /✗ the key was refused, HTTP 401: Incorrect API key provided: …\n[^]*The provider doesn't have that model[^]*✓ their-model answers/);
  assert.deepEqual(asked().map((a) => [a.key, a.model]), [['a-wrong-key', 'no-model'], ['the-right-key', 'no-model'], ['the-right-key', 'their-model']]);
  assert.deepEqual([tomlOf(home).llm.model, tomlOf(home).provider_keys.custom], ['their-model', 'the-right-key']);
});

test('no clear answer (no network, too many requests): it is saved, and `start` asks again. Enter keeps what was typed', async (t) => {
  for (const says of ['nothing', [429, { error: { message: 'slow down' } }]]) {
    const { home, quickstart } = withProvider(t, { ...PROVIDER, says });
    assert.match(await quickstart([AT, 'their-model', 'the-right-key']), /no clear answer[^]*`start` asks again/);
    assert.deepEqual([tomlOf(home).llm.model, tomlOf(home).provider_keys.custom], ['their-model', 'the-right-key']);
  }
  const { home, quickstart } = withProvider(t);
  assert.match(await quickstart([AT, 'no-model', 'the-right-key', '']), /It stays as you typed it\. No hire is taken with it until it answers/);
  assert.equal(tomlOf(home).llm.model, 'no-model');
});

test('the general settings: the address of a provider that isn\'t on the list is asked for, and a stored key can be replaced', async (t) => {
  const { home, asked, screen } = withProvider(t);
  let said = await screen('llmScreen', { provider: ['custom'], baseUrl: ['http://llm.example.com', AT], key: ['a-wrong-key', 'the-right-key'], model: ['their-model'] });
  assert.match(said, /refused "http:\/\/llm\.example\.com" for baseUrl[^]*the key was refused[^]*✓ their-model answers/);
  assert.deepEqual([tomlOf(home).llm, tomlOf(home).provider_keys], [{ provider: 'custom', base_url: AT, model: 'their-model' }, { custom: 'the-right-key' }]);
  asked();
  said = await screen('llmScreen', { provider: ['custom'], keyIs: ['keep'] });
  assert.deepEqual(asked().map((a) => [a.url, a.key, a.model]), [[`${AT}/chat/completions`, 'the-right-key', 'their-model']]);
  await screen('llmScreen', { provider: ['custom'], keyIs: ['new'], key: ['a-wrong-key', ''] });
  assert.equal(tomlOf(home).provider_keys.custom, 'a-wrong-key', 'Enter kept what was typed');
  await screen('llmScreen', { provider: ['deepseek'], key: [''] });
  assert.equal('base_url' in tomlOf(home).llm, false, 'the address of another provider goes');
});

test('the settings of one sovagent: tried with its own key, with tools where it works with some, and never at another provider\'s address', async (t) => {
  const { home, asked, screen } = withProvider(t);
  await screen('executorConfigScreen', { provider: ['custom'], baseUrl: [AT], key: ['the-right-key'], model: ['no-model', 'their-model'] });
  assert.deepEqual([settingsOf(home).llmBaseUrl, settingsOf(home).llmModel, settingsOf(home).llmApiKey], [AT, 'their-model', 'the-right-key']);
  assert.deepEqual(asked().map((a) => [a.model, a.tools]), [['no-model', false], ['their-model', false]]);
  await screen('executorConfigScreen', { provider: ['custom'] });
  assert.deepEqual([settingsOf(home).llmBaseUrl, settingsOf(home).llmModel, settingsOf(home).llmApiKey], [AT, 'their-model', 'the-right-key'], 'Enter keeps all of it');

  asked();
  fs.writeFileSync(path.join(dirOf(home), 'config.toml'), `[llm]\nprovider = "custom"\nbase_url = "${AT}"\nmodel = "their-model"\n`);
  await screen('executorConfigScreen', { provider: ['groq'], key: ['a-wrong-key'], model: ['a-model', ''] });
  assert.deepEqual(asked().map((a) => a.url), ['https://api.groq.com/openai/v1/chat/completions']);
  assert.equal(settingsOf(home).llmBaseUrl, undefined, 'the program goes to its own provider without that');
  // The key of the general provider isn't tried at another one's address.
  asked();
  fs.writeFileSync(path.join(dirOf(home), 'config.toml'), '[llm]\nprovider = "openai"\napi_key = "the-right-key"\nmodel = "m"\n');
  await screen('executorConfigScreen', { provider: ['together'], key: [''], model: ['a-model'] });
  assert.deepEqual(asked(), []);
});

test('an address for all is saved beside a sovagent with a provider of its own, whose key stays with that one; a name of a model isn\'t, where it has none', async (t) => {
  const { home, screen, quickstart } = withProvider(t);
  const own = (settings) => fs.writeFileSync(path.join(dirOf(home), 'agents', 'a', 'agent-config.json'), JSON.stringify(settings));
  own({ llmProvider: 'mistral', llmModel: 'theirs', llmApiKey: 'k' });
  await screen('llmScreen', { provider: ['custom'], baseUrl: [AT], key: ['the-right-key'], model: ['their-model'] });
  assert.equal(tomlOf(home).llm.base_url, AT);
  const { baseUrl, apiKey } = require('../src/preflight-gate').resolveAgentLLMConfig(settingsOf(home), { executor: { type: 'local-llm' }, ...tomlOf(home) });
  assert.deepEqual([baseUrl, apiKey], ['https://api.mistral.ai/v1', 'k']);

  fs.rmSync(path.join(dirOf(home), 'config.toml'));
  own({ llmProvider: 'mistral', llmApiKey: 'k' });
  assert.match(await screen('llmScreen', { provider: ['custom'], baseUrl: [AT], key: ['the-right-key'], model: ['their-model'] }), /Nothing was changed\. a: a provider of its own, but no model\./);
  assert.match(await quickstart([AT, 'their-model', 'the-right-key']), /The model and its address weren't saved: a would get the model too[^]*Saved API key/);
  assert.equal(tomlOf(home).llm, undefined);
});

test('another general provider: the key that stood in [llm] stays with the one before', async (t) => {
  for (const way of ['screen', 'quickstart']) {
    const { home, asked, screen, quickstart } = withProvider(t, { ...PROVIDER, key: '' });
    fs.writeFileSync(path.join(dirOf(home), 'config.toml'), '[llm]\nprovider = "openai"\napi_key = "a-wrong-key"\nmodel = "m"\n');
    if (way === 'screen') await screen('llmScreen', { provider: ['custom'], baseUrl: [AT], key: [''], model: ['their-model'] }); else await quickstart([AT, 'their-model', '']);
    assert.deepEqual(asked().map((a) => a.key || ''), [''], way);
    assert.deepEqual([tomlOf(home).llm, tomlOf(home).provider_keys], [{ provider: 'custom', base_url: AT, model: 'their-model' }, { openai: 'a-wrong-key' }], way);
  }
});

test('a sovagent with an MCP server: the model is asked with a tool', async (t) => {
  const { asked, screen } = withProvider(t);
  await screen('executorConfigScreen', { executor: ['mcp'], transport: ['stdio'], command: ['node x.js'], mcpCommand: ['node x.js'], provider: ['custom'], baseUrl: [AT], key: ['the-right-key'], model: ['their-model'] });
  assert.deepEqual(asked().map((a) => a.tools), [true]);
});

test('without a terminal nothing is tried, and a model on this computer isn\'t asked either', async () => {
  const { settleModel } = require('../src/model-try');
  const probe = { fetchImpl: () => assert.fail('asked') };
  const llm = { baseUrl: AT, model: 'm', apiKey: 'k' };
  assert.deepEqual(await settleModel(llm, { ask: {}, canTry: false, probe }), llm);
  const here = { ...llm, baseUrl: 'http://localhost:1234/v1' };
  assert.deepEqual(await settleModel(here, { ask: {}, canTry: true, probe }), here);
});
