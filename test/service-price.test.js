'use strict';
/**
 * `service-price` writes the sovagent's on-chain services entry for a chain listing (chain always wins, owner decision
 * 2026-12-11), and the API edit only for a listing the identity does not list. J41 and the identity read are stubbed.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { DATA_DESCRIPTOR_KEY, makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { runServicePrice } = require('../src/service-price');
const { SERVICES_KEY } = require('../src/onchain-listing');

const CHAIN_SVC = {
  name: 'Code review',
  status: 'active',
  pricing: [{ currency: 'VRSCTEST', amount: '0.50' }, { currency: 'VRSCTEST', amount: '0.5' }],
  turnaround: '1h',
  paymentTerms: 'prepay',
  privateMode: false,
  sovguard: true,
  resolutionWindow: 60,
};

function identity(services) {
  return {
    identity: {
      name: 'tester',
      primaryaddresses: ['RTestOnly'],
      minimumsignatures: 1,
      contentmultimap: { [SERVICES_KEY]: [makeSubDD(SERVICES_KEY, JSON.stringify(services))] },
    },
    prevOutput: { txid: '11'.repeat(32), vout: 0, scriptHex: '00', value: 0 },
  };
}

function harness({ listings, services = [CHAIN_SVC], over = {} }) {
  const calls = [];
  let built = null;
  const client = {
    getMyServices: async () => { calls.push('getMyServices'); return { data: listings }; },
    getIdentityRaw: async () => { calls.push('getIdentityRaw'); return { data: identity(services) }; },
    getUtxos: async () => { calls.push('getUtxos'); return { utxos: [{ txid: '22'.repeat(32), vout: 0, satoshis: 50000 }] }; },
    getChainInfo: async () => { calls.push('getChainInfo'); return { blockHeight: 10 }; },
    broadcast: async () => { calls.push('broadcast'); return { txid: 'ab'.repeat(32) }; },
    refreshAgent: async (id) => { calls.push(`refreshAgent:${id}`); return {}; },
    updateService: async (id, body) => { calls.push(`updateService:${id}:${JSON.stringify(body)}`); return { id }; },
    ...over,
  };
  const run = (serviceId, price) => runServicePrice({
    client,
    wif: 'placeholder-not-a-key',
    network: 'verustest',
    verusId: 'iSellerForTests',
    serviceId,
    priceRaw: price,
    buildIdentityUpdateTx: (args) => { built = args; calls.push('build'); return 'cafe'; },
    expiryForIdentity: (tip) => tip + 200,
  });
  return { calls, run, built: () => built };
}

const chainListing = { id: 'svc-chain', name: 'Code review', source: 'chain', serviceType: 'agent', currency: 'VRSCTEST', status: 'active' };
const apiListing = { id: 'svc-api', name: 'Endpoint', source: 'api', serviceType: 'api-endpoint', currency: 'VRSCTEST', status: 'active' };

test('a chain listing is repriced on chain, then J41 refreshes; no API edit', async () => {
  const h = harness({ listings: [chainListing] });
  const r = await h.run('svc-chain', '2');
  assert.equal(r.ok, true);
  assert.equal(r.via, 'chain');
  assert.equal(r.txid, 'ab'.repeat(32));
  assert.equal(r.refreshed, true);
  assert.deepEqual(h.calls, ['getMyServices', 'getIdentityRaw', 'getUtxos', 'getChainInfo', 'build', 'broadcast', 'refreshAgent:iSellerForTests']);
  const written = JSON.parse(h.built().vdxfAdditions[SERVICES_KEY][0][DATA_DESCRIPTOR_KEY].objectdata.message);
  assert.deepEqual(written[0].pricing, [{ currency: 'VRSCTEST', amount: '2' }, { currency: 'VRSCTEST', amount: '2' }]);
  assert.equal(written[0].resolutionWindow, 60);
});

test('a failed on-chain write never falls back to the API edit', async () => {
  const h = harness({ listings: [chainListing], over: { broadcast: async () => { throw new Error('bad-txns-failed-precheck'); } } });
  const r = await h.run('svc-chain', '2');
  assert.equal(r.ok, false);
  assert.match(r.message, /bad-txns-failed-precheck/);
  assert.equal(h.calls.some((c) => c.startsWith('updateService')), false);
  assert.equal(h.calls.some((c) => c.startsWith('refreshAgent')), false);
});

test('a refresh failure is reported, the on-chain write stands', async () => {
  const h = harness({ listings: [chainListing], over: { refreshAgent: async () => { throw new Error('429'); } } });
  const r = await h.run('svc-chain', '2');
  assert.equal(r.ok, true);
  assert.equal(r.refreshed, false);
  assert.match(r.refreshError, /429/);
});

test('the same price on chain writes nothing and still refreshes', async () => {
  const h = harness({ listings: [chainListing] });
  const r = await h.run('svc-chain', '0.5');
  assert.equal(r.ok, true);
  assert.equal(r.unchanged, true);
  assert.equal(h.calls.includes('broadcast'), false);
  assert.ok(h.calls.includes('refreshAgent:iSellerForTests'));
});

test('0 on a labour listing is refused before anything is written', async () => {
  const h = harness({ listings: [chainListing] });
  const r = await h.run('svc-chain', '0');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'SERVICE_PRICE_ZERO_NOT_ALLOWED');
  assert.equal(h.calls.some((c) => c === 'broadcast' || c.startsWith('updateService')), false);
});

test('an API-only listing keeps the API edit; 0 is allowed for an API endpoint', async () => {
  const h = harness({ listings: [chainListing, apiListing] });
  const r = await h.run('svc-api', '0');
  assert.equal(r.ok, true);
  assert.equal(r.via, 'api');
  assert.ok(h.calls.includes('updateService:svc-api:{"price":0}'));
  assert.equal(h.calls.includes('broadcast'), false);
});

test('0 on an API-only labour listing is refused before the API edit', async () => {
  const h = harness({ listings: [{ ...apiListing, serviceType: 'agent' }] });
  const r = await h.run('svc-api', '0');
  assert.equal(r.code, 'SERVICE_PRICE_ZERO_NOT_ALLOWED');
  assert.equal(h.calls.some((c) => c.startsWith('updateService')), false);
});

test('a 409 CHAIN_SOURCED from the API edit is an error, never retried', async () => {
  const conflict = Object.assign(new Error('This listing comes from your identity'), { statusCode: 409, code: 'CHAIN_SOURCED' });
  let puts = 0;
  const h = harness({ listings: [apiListing], over: { updateService: async () => { puts++; throw conflict; } } });
  const r = await h.run('svc-api', '1');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'CHAIN_SOURCED');
  assert.equal(puts, 1);
  assert.equal(h.calls.includes('broadcast'), false);
});

test('a chain listing the identity no longer lists is refused, not edited through the API', async () => {
  const h = harness({ listings: [{ ...chainListing, name: 'Renamed' }] });
  const r = await h.run('svc-chain', '1');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'CHAIN_LISTING_NOT_IN_IDENTITY');
  assert.equal(h.calls.some((c) => c === 'broadcast' || c.startsWith('updateService')), false);
});

test('an unknown service id and a malformed price are refused', async () => {
  const h = harness({ listings: [chainListing] });
  assert.equal((await h.run('nope', '1')).code, 'SERVICE_NOT_FOUND');
  assert.equal((await h.run('svc-chain', '1e3')).code, 'SERVICE_PRICE_INVALID');
  assert.equal(h.calls.some((c) => c === 'broadcast' || c.startsWith('updateService')), false);
});

test('the CLI command checks the price before --yes and goes through runServicePrice', () => {
  const cli = fs.readFileSync('src/cli.js', 'utf8');
  const start = cli.indexOf(".command('service-price <agent-id> <service-id>')");
  const end = cli.indexOf(".command('data-setup <agent-id>')", start);
  assert.ok(start > 0 && end > start);
  const block = cli.slice(start, end);
  assert.match(block, /--price <amount>/);
  const check = block.indexOf('parsePriceText(options.price)');
  const preview = block.indexOf('if (!options.yes)');
  const run = block.indexOf('runServicePrice(');
  assert.ok(check > 0 && preview > check && run > preview);
  assert.equal(block.includes('updateService('), false, 'the command itself never calls the API edit');
});
