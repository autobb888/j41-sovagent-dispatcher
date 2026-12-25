'use strict';
/**
 * A started dispatcher with a sovagent that sells API access (the real `start`, test/helpers/dispatcher-harness.js): what it
 * writes and signs for that sovagent goes through its key handle.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { secp256k1 } = require('@noble/curves/secp256k1');
const { runStart } = require('./helpers/dispatcher-harness');
const { identityOfTx, realIdentityData, testKey, utxosFor } = require('./helpers/real-identity');
const { keyOf } = require('./helpers/key-of');
const g = require('./helpers/signing-goldens');
const { openAccessEnvelope } = require('@junction41/sovagent-sdk/dist/crypto/envelope.js');
const { VDXF_KEYS, makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');

const SELLER = { id: 'model-1', identity: 'golden.agentplatform@', iAddress: 'iKMJPS92zhgrS5Zia5CigCFcRdDxFjqJCY', address: g.GOLDEN_ADDRESS, chainStatus: 'active', platformStatus: 'active' };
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

test('API access works from both ends through the door: asked, minted and opened, with the buyer\'s one-time key only', async (t) => {
  const buyer = keyOf({ wif: testKey().wif, id: 'buyer-1' });
  const other = keyOf({ wif: testKey().wif, id: 'buyer-2' });
  const byId = { [SELLER.iAddress]: [g.GOLDEN_ADDRESS], [buyer.address]: [buyer.address], [other.address]: [other.address] };
  const getIdentityKeys = ([id]) => ({ iaddress: id, primaryAddresses: byId[id], minimumSignatures: 1 });
  const r = await started(t, { getIdentityKeys });
  const { onAccessRequest } = r.sideEffects.find((s) => s.call === 'startWebhookServer').args[3];

  const once = secp256k1.utils.randomPrivateKey();
  const request = await buyer.requestAccess({ sellerVerusId: SELLER.iAddress, ephPub: Buffer.from(secp256k1.getPublicKey(once, true)) });
  const envelope = await onAccessRequest(JSON.parse(JSON.stringify(request)));
  assert.equal(JSON.stringify(envelope).includes(g.goldenWif()), false);
  const open = (key, sellerVerusId = SELLER.iAddress) => openAccessEnvelope(JSON.parse(JSON.stringify(envelope)), Buffer.from(key), request.nonce, { client: { getIdentityKeys: async (id) => getIdentityKeys([id]) }, sellerVerusId, network: 'verustest' });
  const payload = await open(once);
  assert.deepEqual([payload.models, payload.endpointUrl.startsWith(LIVE), payload.apiKey.length > 20], [['duskseek'], true, true]);
  await assert.rejects(open(secp256k1.utils.randomPrivateKey()), 'another one-time key opens nothing');
  await assert.rejects(open(once, buyer.address), 'it is the seller who signed it');
  await assert.rejects(onAccessRequest({ ...request, nonce: 'ab'.repeat(16) }), /signature verification failed/, 'a request that the buyer didn\'t sign gets none');
  const said = () => r.logged(`Minted key for ${other.address}`);
  const wrong = await other.requestAccess({ sellerVerusId: SELLER.iAddress, ephPub: Buffer.concat([Buffer.from([2]), Buffer.alloc(32, 0xff)]) });
  await assert.rejects(onAccessRequest(wrong));
  assert.equal(said(), false, 'nothing can be sealed to a key that is none, and the log doesn\'t say that it was');
  await onAccessRequest(await other.requestAccess({ sellerVerusId: SELLER.iAddress, ephPub: Buffer.from(secp256k1.getPublicKey(once, true)) }));
  assert.equal(said(), true);
});
