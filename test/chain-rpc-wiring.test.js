'use strict';
// Side task CS: the CLI hands its one chain source (a Verus node over JSON-RPC, from [chain]) to the key checker every
// agent's contracts use, and to setup's chain-source step. A fake fetch stands in for the node; no network is used.
// cli.js resolves the dispatcher's folder from the home directory when it loads: sandbox it first.
const TEST_HOME = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'j41-cs-wiring-'));
process.env.HOME = TEST_HOME;
require('node:os').homedir = () => TEST_HOME;
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const path = require('node:path');

const { keyOf } = require('./helpers/key-of');
const { services: SERVICES_KEY } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js').VDXF_KEYS.agent;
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
  const agentInfo = { id: `cs-wiring-${process.pid}-${info.name}`, key: keyOf(sellerKey), iAddress: SELLER, address: sellerKey.address };
  // Without sealed hires: whether this sovagent takes those is asked of the same node, and only the key checks are looked at here.
  const state = { agents: [agentInfo], _testAgentSession: { client: fakeClient(sellerKey) }, emitEvent: () => {}, sealedHires: { isOn: false } };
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

// Fix round 1: guidedSources (what `setup` and `doctor` compare) checked by what it does, not by its source text.
async function guided(tomlText) {
  process.env.NODE_ENV = 'test';
  const cli = require('../src/cli.js');
  const { invalidateConfigCache } = require('../src/config-loader.js');
  const file = path.join(TEST_HOME, '.j41', 'dispatcher', 'config.toml');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (tomlText === null) fs.rmSync(file, { force: true }); else fs.writeFileSync(file, tomlText, { mode: 0o600 });
  invalidateConfigCache();
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const b = JSON.parse(init.body);
    seen.push([String(url), b.method, (init.headers && init.headers.Authorization) || null]);
    const ok = (result) => new Response(JSON.stringify({ result, id: b.id }));
    if (b.method === 'getinfo') return ok(TESTNET_INFO);
    return ok(TIP);
  };
  try {
    const src = await cli.guidedSources();
    let height = null;
    let error = null;
    try { height = await src.chainvue.getHeight(); } catch (e) { error = e.code; }
    return { src, seen, height, error, describe: src.chainvue.describe() };
  } finally {
    globalThis.fetch = realFetch;
    fs.rmSync(file, { force: true });
    invalidateConfigCache();
  }
}

test('setup and doctor (guidedSources) ask the [chain] node: the testnet default, then the configured one', async () => {
  const d = await guided(null);
  assert.equal(d.height, TIP);
  assert.equal(d.describe.url, 'https://api.verustest.net');
  assert.ok(d.seen.length > 0 && d.seen.every(([u]) => u === 'https://api.verustest.net/'), JSON.stringify(d.seen));
  assert.equal(typeof d.src.j41.getIdentityAt, 'function');
  assert.equal(d.src.network, 'verustest');
  const c = await guided('[chain]\nrpc_url = "http://127.0.0.1:18843"\nrpc_user = "wire-u"\nrpc_password = "wire-p"\n');
  assert.equal(c.height, TIP);
  assert.ok(c.seen.every(([u, , auth]) => u === 'http://127.0.0.1:18843/' && auth === `Basic ${Buffer.from('wire-u:wire-p').toString('base64')}`), JSON.stringify(c.seen.map(([u, m]) => [u, m])));
});

test('guidedSources: credentials with no rpc_url are refused and nothing is sent; a refused URL is refused', async () => {
  const creds = await guided('[chain]\nrpc_password = "wire-p"\n');
  assert.equal(creds.error, 'CHAIN_RPC_CONFIG');
  assert.equal(creds.seen.length, 0, 'nothing reaches the public node');
  assert.equal(creds.describe.state, 'refused');
  const http = await guided('[chain]\nrpc_url = "http://verusd:18843"\n');
  assert.equal(http.error, 'CHAIN_RPC_CONFIG');
  assert.equal(http.seen.length, 0);
});
