'use strict';
/**
 * A started dispatcher with a sovagent that sells API access (the real `start`, test/helpers/dispatcher-harness.js): what it
 * writes and signs for that sovagent goes through its key handle.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { runStart } = require('./helpers/dispatcher-harness');
const { identityOfTx, realIdentityData, utxosFor } = require('./helpers/real-identity');
const g = require('./helpers/signing-goldens');
const { VDXF_KEYS, makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');

const SELLER = { id: 'model-1', identity: 'golden.agentplatform@', iAddress: 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg', address: g.GOLDEN_ADDRESS, chainStatus: 'active', platformStatus: 'active' };
const LIVE = 'https://proxy.example.com';

async function started(t, responses = {}) {
  const sent = [];
  const key = { address: g.GOLDEN_ADDRESS };
  const chain = realIdentityData({ [VDXF_KEYS.agent.profileWebsite]: [makeSubDD(VDXF_KEYS.agent.profileWebsite, 'https://gone.trycloudflare.com')] }, key, { name: 'golden' });
  const r = await runStart({
    agents: [{ ...SELLER, wif: g.goldenWif(), files: { 'keys.json': { ...SELLER, wif: g.goldenWif(), network: 'verustest', kind: 'model' }, 'agent-config.json': { kind: 'model', publicUrl: LIVE, apiEndpointUrl: 'http://127.0.0.1:8080/v1' } } }],
    argv: ['--webhook-url', LIVE],
    sdk: {
      responses: {
        getAgentServices: () => ({ data: [{ id: 's-1', name: 'duskseek', serviceType: 'api-endpoint', status: 'active', endpointUrl: 'http://127.0.0.1:8080/v1', modelPricing: [{ model: 'duskseek', inputTokenRate: 1e-6, outputTokenRate: 2e-6 }] }] }),
        getIdentityRaw: () => ({ data: chain }),
        getUtxos: () => utxosFor(key),
        broadcast: ([hex]) => { sent.push(hex); return { txid: 'ab'.repeat(32) }; },
        ...responses,
      },
    },
  });
  t.after(() => r.teardown());
  assert.deepEqual([r.startError, r.exits], [null, []], r.output.slice(-20).join('\n'));
  assert.equal(r.timedOut, false, r.output.slice(-20).join('\n'));
  return { ...r, sent };
}

test('start puts the live public address on the sovagent\'s identity, signed by its key handle', async (t) => {
  const r = await started(t);
  assert.equal(r.sent.length, 1, r.output.join('\n'));
  const text = Buffer.from(identityOfTx(r.sent[0]).contentmultimap[VDXF_KEYS.agent.profileWebsite][0], 'hex').toString('utf8');
  assert.match(text, /https:\/\/proxy\.example\.com/);
});
