'use strict';
// Side task CS: the CLI hands its one chain source (a Verus node over JSON-RPC, from [chain]) to the key checker every
// agent's contracts use, and to setup's chain-source step. A fake fetch stands in for the node; no network is used.
// cli.js resolves the dispatcher's folder from the home directory when it loads: sandbox it first.
const TEST_HOME = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'j41-cs-wiring-'));
process.env.HOME = TEST_HOME;
require('node:os').homedir = () => TEST_HOME;
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { SERVICES_KEY } = require('../src/onchain-listing');
const { termsFromFlags } = require('../src/access-contract-terms');
const { makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { testKey } = require('./helpers/real-identity');

const SELLER = 'iL8d9bavSDDCMTm8UDY2NrkbWCo5DDvvvH';
const TIP = 1360000;
const RAW_TERMS = termsFromFlags({ modes: 'metered_term', unit: 'token', price: '0.0001', terms: '30:1', capacity: '3/2', tokenizer: 'j41-utf8-4', minDeposit: '0.0001' }).raw;
const ENTRY = { name: 'duskseek', description: 'A model', serviceType: 'api-endpoint', pricing: [{ currency: 'VRSCTEST', price: '0.1' }], status: 'active', contractTerms: RAW_TERMS };
const identityWith = (services) => ({ data: { identity: { name: 'seller', identityaddress: SELLER,
  contentmultimap: { [SERVICES_KEY]: [makeSubDD(SERVICES_KEY, JSON.stringify(services))] } } } });

const TESTNET_INFO = { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq' };
const MAINNET_INFO = { name: 'VRSC', testnet: false, chainid: 'i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV' };

function fakeClient(sellerKey) {
  return {
    getChainInfo: async () => ({ blockHeight: TIP }),
    getIdentityHistory: async () => ({ data: { history: [{ height: 1000, identity: { primaryaddresses: [sellerKey.address], minimumsignatures: 1, revocationauthority: SELLER, recoveryauthority: SELLER } }] } }),
    getIdentityRaw: async () => identityWith([ENTRY]),
    putKeyBinding: async () => ({ ok: true }),
    listContracts: async () => [],
    getKeyBinding: async () => { throw new Error('not used'); },
    getContract: async () => null,
    acceptContract: async () => ({}),
  };
}

/** The fake node the global fetch answers as: the seller's identity as Junction41 holds it. */
function nodeFetch(info, sellerKey, seen) {
  return async (url, init) => {
    const b = JSON.parse(init.body);
    seen.push([String(url), b.method]);
    const ok = (result) => new Response(JSON.stringify({ result, id: b.id }));
    if (b.method === 'getinfo') return ok(info);
    if (b.method === 'getblockcount') return ok(TIP);
    if (b.method === 'getidentity') {
      return ok({ blockheight: 1000, status: 'active', identity: { identityaddress: SELLER, primaryaddresses: [sellerKey.address], minimumsignatures: 1, revocationauthority: SELLER, recoveryauthority: SELLER, flags: 0 } });
    }
    return new Response(JSON.stringify({ error: { code: -32601, message: 'Method not found' } }));
  };
}

async function runtimeKeyCheck(info) {
  process.env.NODE_ENV = 'test';
  const cli = require('../src/cli.js');
  const sellerKey = testKey();
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = nodeFetch(info, sellerKey, seen);
  const agentInfo = { id: `cs-wiring-${process.pid}-${info.name}`, wif: sellerKey.wif, iAddress: SELLER, address: sellerKey.address };
  const state = { agents: [agentInfo], _testAgentSession: { client: fakeClient(sellerKey) }, emitEvent: () => {} };
  fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher', 'agents', agentInfo.id), { recursive: true });
  try {
    assert.equal(cli.ensureContractRuntime(state, agentInfo, identityWith([ENTRY])), true);
    const rt = state.contractRuntimes.get(agentInfo.id);
    await rt.first;
    const r = await state.contractContexts.for(agentInfo.id).keyChecker.checkIdentity(SELLER);
    rt.stop();
    state.contractContexts.stop();
    return { r, seen, describe: state.chainSource.describe() };
  } finally {
    globalThis.fetch = realFetch;
  }
}

test('the running dispatcher\'s key checks ask the [chain] node (testnet default) and pass when it agrees with Junction41', async () => {
  const { r, seen, describe } = await runtimeKeyCheck(TESTNET_INFO);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(seen.map(([, m]) => m), ['getinfo', 'getblockcount', 'getidentity']);
  assert.ok(seen.every(([u]) => u === 'https://api.verustest.net/'), JSON.stringify(seen));
  assert.equal(describe.url, 'https://api.verustest.net');
  assert.equal(describe.expect, 'VRSCTEST');
});

test('a node on another chain: the running dispatcher\'s key checks refuse (wrong_chain)', async () => {
  const { r, seen } = await runtimeKeyCheck(MAINNET_INFO);
  assert.deepEqual(r, { ok: false, reason: 'wrong_chain' });
  assert.deepEqual(seen.map(([, m]) => m), ['getinfo']);
});

test('setup and doctor build their chain source from [chain], with the mainnet gate', () => {
  const cli = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const guided = cli.slice(cli.indexOf('async function guidedSources() {'), cli.indexOf('async function doctorLiveInputs() {'));
  assert.ok(guided.length > 0);
  assert.match(guided, /const chainvue = chainSourceFromConfig\(loadDispatcherConfig\(\), \{ mainnet: IS_MAINNET \}\);/);
  assert.match(guided, /return \{ j41: j41Source\(client\), client, chainvue, network: J41_NETWORK \};/);
  assert.match(cli, /setup: \{ port: [^\n]*sources: guidedSources/);
  const contexts = cli.slice(cli.indexOf('function chainSourceOf(state) {'), cli.indexOf('function agentContractWallet('));
  assert.match(contexts, /chainSourceFromConfig\(loadDispatcherConfig\(\), \{ mainnet: IS_MAINNET,/);
  assert.match(contexts, /chainvue: \(\) => chainSourceOf\(state\),/);
});
