'use strict';
/** Every way to list a model gives it a price: what a buyer pays for one hire. Junction41 refuses each hire of one at 0. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { homeOf, runWrites } = require('./helpers/write-run');
const { modelPriceError } = require('../src/onchain-listing');

const registered = (said) => [...said.matchAll(/^registered: (.*)$/gm)].map(([, json]) => JSON.parse(json));
const SETUP = ['api-setup', 'a', '--upstream-url', 'http://127.0.0.1:1/v1', '--model', 'llama:1:4', '--public-url', 'https://x.example'];

test('api-setup lists a model at the price that it was given, and at no other', async (t) => {
  const home = homeOf(t, 'model');
  for (const price of [[], ['--price', '0'], ['--price', ''], ['--price', '0.00000001'], ['--price', 'five']]) {
    const { code, said } = await runWrites(home, [...SETUP, ...price]);
    assert.deepEqual([code, registered(said)], [1, []], said);
    assert.match(said, /✗ --price: /, price.join(' '));
  }
  const { code, said } = await runWrites(home, [...SETUP, '--price', '2.5']);
  assert.deepEqual([code, registered(said).map((s) => [s.serviceType, s.price])], [0, [['api-endpoint', 2.5]]], said);
  assert.equal((await runWrites(home, [...SETUP, '--no-register'])).code, 0, 'nothing is listed then');
});

test('a model may have a colon in its name, as programs at home write it, and a price per token has to be a number', async (t) => {
  const home = homeOf(t, 'model');
  const named = (name) => [...SETUP.map((a) => (a === 'llama:1:4' ? name : a)), '--no-register'];
  const priced = () => JSON.parse(fs.readFileSync(path.join(home, '.j41/dispatcher/agents/a/agent-config.json'), 'utf8')).modelPricing;
  for (const [spec, model] of [['mistral:7b:1:4', 'mistral:7b'], ['hf.co/some/one:Q4_K_M:1:4', 'hf.co/some/one:Q4_K_M'], ['llama:1:4', 'llama']]) {
    const { code, said } = await runWrites(home, named(spec));
    assert.equal(code, 0, said);
    assert.deepEqual(priced(), [{ model, inputTokenRate: 1 / 1e6, outputTokenRate: 4 / 1e6 }], spec);
  }
  for (const wrong of ['mistral:7b', 'mistral:7b:4', 'llama', ':1:4', ' :1:4', 'llama:1:4x', 'llama:-1:4', 'llama::4', 'llama:1:']) {
    const { code, said } = await runWrites(home, named(wrong));
    assert.equal(code, 1, wrong);
    assert.match(said, /✗ bad --model ".*": expected name:inputPer1M:outputPer1M, such as mistral:7b:0\.1:0\.2/, wrong);
    assert.equal(priced()[0].model, 'llama', 'nothing is written then');
  }
});

const SCREENS = {
  configureServicesScreen: { action: ['add_api', '__back'], apiName: ['Raw API'], apiUrl: ['https://api.example.com/v1'], model: ['llama'] },
  apiEndpointSetupScreen: { serverType: ['custom'], cont: [true], modelName: ['llama'], tunChoice: ['custom'], customUrl: ['https://proxy.example.com'] },
};
for (const [name, answers] of Object.entries(SCREENS)) {
  test(`${name} asks for that price until it gets one`, async (t) => {
    const { said } = await runWrites(homeOf(t), ['screen', name, JSON.stringify({ agentId: ['a'], ...answers, inputRate: ['', '0.5'], outputRate: ['2'], modelPrice: ['', '0', '3'], confirm: [true] })]);
    assert.deepEqual(registered(said).map((s) => [s.price, s.modelPricing[0].inputTokenRate, s.rateLimits]), [[3, 0.5 / 1e6, undefined]], said);
    assert.match(said, /refused "" for inputRate/, 'nothing is proposed for what a token costs');
    assert.equal(said.match(/refused "0?" for modelPrice: What a buyer pays for one hire\..*without a price nobody can hire it\./g)?.length, 2, said);
  });
}

test('what is wrong with a price is said in its own words', () => {
  assert.equal(modelPriceError('0.0001'), null);
  assert.match(modelPriceError('2000000'), /at most/);
  assert.match(modelPriceError('1,5'), /plain decimal/);
  for (const none of [undefined, '', ' ', '0', '0.00']) assert.match(modelPriceError(none), /used up at your prices per token\. It must be at least 0\.0001/);
});
