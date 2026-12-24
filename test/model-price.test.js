'use strict';
/** Every way to list a model gives it a price: what a buyer pays for one hire. Junction41 refuses each hire of one at 0. */
const test = require('node:test');
const assert = require('node:assert/strict');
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

const SCREENS = {
  configureServicesScreen: { action: ['add_api', '__back'], apiName: ['Raw API'], apiUrl: ['https://api.example.com/v1'], model: ['llama'] },
  apiEndpointSetupScreen: { serverType: ['custom'], cont: [true], modelName: ['llama'], tunChoice: ['custom'], customUrl: ['https://proxy.example.com'] },
};
for (const [name, answers] of Object.entries(SCREENS)) {
  test(`${name} asks for that price until it gets one`, async (t) => {
    const { said } = await runWrites(homeOf(t), ['screen', name, JSON.stringify({ agentId: ['a'], ...answers, modelPrice: ['', '0', '3'], confirm: [true] })]);
    assert.deepEqual(registered(said).map((s) => s.price), [3], said);
    assert.equal(said.match(/refused "0?" for modelPrice: What a buyer pays for one hire\..*without a price nobody can hire it\./g)?.length, 2, said);
  });
}

test('what is wrong with a price is said in its own words', () => {
  assert.equal(modelPriceError('0.0001'), null);
  assert.match(modelPriceError('2000000'), /at most/);
  assert.match(modelPriceError('1,5'), /plain decimal/);
  for (const none of [undefined, '', ' ', '0', '0.00']) assert.match(modelPriceError(none), /used up at your prices per token\. It must be at least 0\.0001/);
});
