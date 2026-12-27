'use strict';
const test = require('node:test');
const assert = require('node:assert');
process.env.NODE_ENV = 'test';
const { loadAgentCapabilities } = require('../src/cli.js');

// Minimal state + agentInfo; stub getAgentSession via state._testAgentSession hook (see Task 1 note).
function mkState(session) {
  return {
    capabilities: new Map(),
    disputePolicy: new Map(),
    agentMarkup: new Map(),
    agentSessions: new Map(),
    _testAgentSession: session, // test seam consumed by getAgentSession when NODE_ENV==='test'
  };
}

// Case 1: success — getIdentityRaw succeeds, getAgentServices succeeds
test('loadAgentCapabilities stores capabilities and leaves no _fetchFailed on success', async () => {
  const session = {
    client: {
      getIdentityRaw: async () => ({ data: { identity: { contentmultimap: {} } } }),
      getAgentServices: async () => ({ data: [] }),
    },
  };
  const state = mkState(session);
  const ok = await loadAgentCapabilities(state, { id: 'agent-x', iAddress: 'iX', identity: 'x@' });
  assert.strictEqual(ok, true);
  const cap = state.capabilities.get('agent-x');
  assert.ok(cap, 'capabilities stored');
  assert.notStrictEqual(cap._fetchFailed, true, 'no _fetchFailed on success');
});

// Case 2: identity fetch fails → _fetchFailed
test('loadAgentCapabilities marks _fetchFailed on identity fetch error and returns false', async () => {
  const session = {
    client: {
      getIdentityRaw: async () => { throw new Error('Sign-in temporarily unavailable while the chain catches up'); },
      getAgentServices: async () => ({ data: [] }),
    },
  };
  const state = mkState(session);
  const ok = await loadAgentCapabilities(state, { id: 'agent-y', iAddress: 'iY', identity: 'y@' });
  assert.strictEqual(ok, false);
  assert.strictEqual(state.capabilities.get('agent-y')._fetchFailed, true);
});

// Case 3: services fetch fails is NON-FATAL — capabilities still stored, no _fetchFailed
test('loadAgentCapabilities treats services fetch failure as non-fatal', async () => {
  const session = {
    client: {
      getIdentityRaw: async () => ({ data: { identity: { contentmultimap: {} } } }),
      getAgentServices: async () => { throw new Error('services API down'); },
    },
  };
  const state = mkState(session);
  const ok = await loadAgentCapabilities(state, { id: 'agent-z', iAddress: 'iZ', identity: 'z@' });
  assert.strictEqual(ok, true, 'should still return true when services fetch fails');
  const cap = state.capabilities.get('agent-z');
  assert.ok(cap, 'capabilities stored despite services failure');
  assert.notStrictEqual(cap._fetchFailed, true, 'no _fetchFailed when only services fails');
});

test('an endpoint that stands on the identity twice: the model is asked at the one written last', async () => {
  const { DATA_DESCRIPTOR_KEY } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
  const { keyAddress } = require('../src/key-names');
  const value = (url) => ({ [DATA_DESCRIPTOR_KEY]: { version: 1, flags: 96, mimetype: 'text/plain', objectdata: { message: JSON.stringify([url]) }, label: 'endpoints' } });
  const contentmultimap = { [keyAddress('agent.network.endpoints', 'verustest')]: [value('https://old.example'), value('https://new.example')] };
  const state = mkState({ client: {
    getIdentityRaw: async () => ({ data: { identity: { contentmultimap } } }),
    getAgentServices: async () => ({ data: [{ name: 'model', serviceType: 'api-endpoint' }] }),
  } });
  await loadAgentCapabilities(state, { id: 'agent-e', iAddress: 'iE', identity: 'e@' });
  assert.equal(state.capabilities.get('agent-e').services[0].endpointUrl, 'https://new.example');
});

test('what a model costs: the seller\'s own VerusID first, by the listing\'s name, and only what it doesn\'t say from Junction41\'s list', async () => {
  const { MODEL, movedData } = require('./helpers/offers');
  const { makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
  const { keyAddress } = require('../src/key-names');
  const { estimateCostSats } = require('../src/session-allowance');
  const rate = (model, inputTokenRate) => [{ model, inputTokenRate, outputTokenRate: 0.000002 }];
  const services = keyAddress('agent.services', 'verustest');
  const entries = (...list) => ({ identity: { contentmultimap: { [services]: [makeSubDD(services, JSON.stringify(list))] } } });
  const other = { name: 'other', serviceType: 'api-endpoint', modelPricing: rate('dusk-1', 0.9) };
  const cases = [
    ['an offer', movedData([MODEL]), 0.000001],
    ['an entry', entries(other, { name: 'duskseek', serviceType: 'api-endpoint', modelPricing: rate('dusk-1', 0.000003) }), 0.000003],
    ['the name stands there twice: the last counts, as at Junction41', entries({ name: 'duskseek', modelPricing: rate('dusk-1', 0.5) }, { name: 'duskseek', modelPricing: rate('dusk-1', 0.000004) }), 0.000004],
    ['an entry without prices', entries(other, { name: 'duskseek', serviceType: 'api-endpoint', modelPricing: [] }), 0.7],
    ['no such entry', entries(other), 0.7],
  ];
  for (const [what, data, costs] of cases) {
    const state = mkState({ client: {
      getIdentityRaw: async () => ({ data }),
      getAgentServices: async () => ({ data: [{ name: 'duskseek', serviceType: 'api-endpoint', endpointUrl: 'https://llm.example', modelPricing: rate('dusk-1', 0.7) }] }),
    } });
    await loadAgentCapabilities(state, { id: 'agent-m', iAddress: 'iM', identity: 'm@' });
    const [{ modelPricing }] = state.capabilities.get('agent-m').services;
    assert.strictEqual(modelPricing[0].inputTokenRate, costs, what);
    assert.equal(estimateCostSats({ modelPricing, model: 'dusk-1', inputTokens: 1000, outputTokens: 0 }).sats, Math.round(costs * 1000 * 1e8), what);
  }
});
