'use strict';
/**
 * deactivate / activate (and their -all and TUI forms) go on chain: ONE identity write carries the agent status and
 * the services' status (an identity takes one unconfirmed write at a time). API-only listings keep the API edit, and
 * no J41 error is swallowed (Task 2 review M-6). J41 and the identity read are stubbed.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { VDXF_KEYS, DATA_DESCRIPTOR_KEY, makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { runListingPause, shouldWriteChainActiveOnActivate } = require('../src/listing-pause');
const { SERVICES_KEY, STATUS_KEY } = require('../src/onchain-listing');
const { inspectChainSalesStatus } = require('../src/buyer-allowlist');

const svc = (name, status) => ({ name, status, pricing: [{ currency: 'VRSCTEST', amount: '1' }], sovguard: true, resolutionWindow: 60 });

function identity({ services, status = 'active' }) {
  const cmm = { [VDXF_KEYS.agent.status]: [makeSubDD(VDXF_KEYS.agent.status, status)] };
  if (services) cmm[SERVICES_KEY] = [makeSubDD(SERVICES_KEY, JSON.stringify(services))];
  return { identity: { name: 't', primaryaddresses: ['RTestOnly'], minimumsignatures: 1, contentmultimap: cmm }, prevOutput: { txid: '11'.repeat(32), vout: 0, scriptHex: '00', value: 0 } };
}

function harness({ listings = [], chain, over = {}, agentOver = {} }) {
  const calls = [];
  const builds = [];
  const client = {
    getMyServices: async () => { calls.push('getMyServices'); return { data: listings }; },
    getIdentityRaw: async () => { calls.push('getIdentityRaw'); return { data: identity(chain) }; },
    getUtxos: async () => ({ utxos: [{ txid: '22'.repeat(32), vout: 0, satoshis: 50000 }] }),
    getChainInfo: async () => ({ blockHeight: 10 }),
    broadcast: async () => { calls.push('broadcast'); return { txid: 'ab'.repeat(32) }; },
    refreshAgent: async () => { calls.push('refreshAgent'); return {}; },
    updateService: async (id, body) => { calls.push(`updateService:${id}:${body.status}`); return { id }; },
    ...over,
  };
  const agent = {
    authenticate: async () => { calls.push('authenticate'); },
    deactivate: async (opts) => { calls.push(`deactivate:${JSON.stringify(opts)}`); return { status: 'inactive' }; },
    activate: async (opts) => { calls.push(`activate:${JSON.stringify(opts)}`); return { status: 'active' }; },
    ...agentOver,
  };
  const run = (opts) => runListingPause({
    agent, client, wif: 'placeholder-not-a-key', network: 'verustest', verusId: 'iSeller',
    buildIdentityUpdateTx: (args) => { builds.push(args); return 'cafe'; },
    expiryForIdentity: (tip) => tip + 200,
    inspectChainSalesStatus,
    shouldWriteChainActiveOnActivate,
    ...opts,
  });
  return { calls, builds, run };
}

const statusOf = (additions) => additions[STATUS_KEY] && additions[STATUS_KEY][0][DATA_DESCRIPTOR_KEY].objectdata.message;
const servicesOf = (additions) => additions[SERVICES_KEY] && JSON.parse(additions[SERVICES_KEY][0][DATA_DESCRIPTOR_KEY].objectdata.message);

test('pause: one identity write sets the agent and its chain services inactive; API listings via the API', async () => {
  const h = harness({
    chain: { services: [svc('Chain A', 'active'), svc('Chain B', 'deprecated')] },
    listings: [
      { id: 'a', name: 'Chain A', source: 'chain', status: 'active' },
      { id: 'b', name: 'Chain B', source: 'chain', status: 'deprecated' },
      { id: 'c', name: 'Api C', source: 'api', status: 'active' },
      { id: 'd', name: 'Api D', source: 'api', status: 'inactive' },
    ],
  });
  const r = await h.run({ paused: true, onChain: true });
  assert.equal(h.builds.length, 1, 'exactly one identity write');
  assert.equal(statusOf(h.builds[0].vdxfAdditions), 'inactive');
  assert.deepEqual(servicesOf(h.builds[0].vdxfAdditions).map((s) => s.status), ['inactive', 'deprecated']);
  assert.notEqual(h.builds[0].clearContentmultimap, true);
  assert.equal(r.txid, 'ab'.repeat(32));
  assert.deepEqual(r.chainChanged, ['Chain A']);
  assert.deepEqual(r.apiChanged, ['Api C']);
  assert.deepEqual(r.apiErrors, []);
  assert.ok(h.calls.includes('updateService:c:inactive'));
  assert.equal(h.calls.some((c) => c.startsWith('updateService:a')), false, 'a chain listing is never edited through the API');
  assert.ok(h.calls.includes('deactivate:{"onChain":false,"removeServices":false}'), 'the platform toggle never writes on chain a second time');
  assert.ok(h.calls.includes('refreshAgent'));
  assert.ok(h.calls.indexOf('broadcast') < h.calls.indexOf('deactivate:{"onChain":false,"removeServices":false}'));
});

test('a chain listing matched by name is not edited through the API even when J41 has no source field', async () => {
  const h = harness({
    chain: { services: [svc('Chain A', 'active')] },
    listings: [{ id: 'a', name: 'Chain A', status: 'active' }],
  });
  await h.run({ paused: true, onChain: true });
  assert.equal(h.calls.some((c) => c.startsWith('updateService')), false);
});

test('pause: an API error is reported, never swallowed', async () => {
  const boom = Object.assign(new Error('This listing comes from your identity'), { statusCode: 409, code: 'CHAIN_SOURCED' });
  const h = harness({
    chain: { services: [] },
    listings: [{ id: 'c', name: 'Api C', source: 'api', status: 'active' }],
    over: { updateService: async () => { throw boom; } },
  });
  const r = await h.run({ paused: true, onChain: true });
  assert.deepEqual(r.apiErrors, [{ name: 'Api C', id: 'c', code: 'CHAIN_SOURCED', message: 'This listing comes from your identity' }]);
  assert.deepEqual(r.apiChanged, []);
});

test('pause: listing the services failing is an error, not a silent zero', async () => {
  const h = harness({ chain: { services: [] }, over: { getMyServices: async () => { throw new Error('503'); } } });
  await assert.rejects(h.run({ paused: true, onChain: true }), /503/);
  assert.equal(h.calls.includes('broadcast'), false);
});

test('pause: a failed chain write stops before the platform toggle and the API edits', async () => {
  const h = harness({
    chain: { services: [svc('Chain A', 'active')] },
    listings: [{ id: 'c', name: 'Api C', source: 'api', status: 'active' }],
    over: { broadcast: async () => { throw new Error('No spendable R-address UTXOs for fee'); } },
  });
  await assert.rejects(h.run({ paused: true, onChain: true }), /No spendable/);
  assert.equal(h.calls.some((c) => c.startsWith('deactivate') || c.startsWith('updateService')), false);
});

test('pause: a platform toggle failure after the chain write is thrown with the txid', async () => {
  const h = harness({
    chain: { services: [svc('Chain A', 'active')] },
    agentOver: { deactivate: async () => { throw new Error('signature rejected'); } },
  });
  await assert.rejects(h.run({ paused: true, onChain: true }), (err) => {
    assert.match(err.message, /signature rejected/);
    assert.equal(err.txid, 'ab'.repeat(32));
    return true;
  });
});

test('pause --keep-services writes only the agent status and edits no listing', async () => {
  const h = harness({
    chain: { services: [svc('Chain A', 'active')] },
    listings: [{ id: 'c', name: 'Api C', source: 'api', status: 'active' }],
  });
  await h.run({ paused: true, onChain: true, keepServices: true });
  assert.deepEqual(Object.keys(h.builds[0].vdxfAdditions), [STATUS_KEY]);
  assert.equal(h.calls.some((c) => c.startsWith('updateService')), false);
  assert.equal(h.calls.includes('getMyServices'), false);
});

test('pause --platform-only writes nothing on chain and reports the chain listings it left', async () => {
  const h = harness({
    chain: { services: [svc('Chain A', 'active')] },
    listings: [
      { id: 'a', name: 'Chain A', source: 'chain', status: 'active' },
      { id: 'c', name: 'Api C', source: 'api', status: 'active' },
    ],
  });
  const r = await h.run({ paused: true, onChain: false });
  assert.equal(h.builds.length, 0);
  assert.equal(h.calls.includes('getIdentityRaw'), false);
  assert.deepEqual(r.chainSkipped, ['Chain A']);
  assert.deepEqual(r.apiChanged, ['Api C']);
});

test('unpause: inactive chain services and the status go active in one write; retired stay retired', async () => {
  const h = harness({
    chain: { status: 'inactive', services: [svc('Chain A', 'inactive'), svc('Chain B', 'deprecated')] },
    listings: [
      { id: 'a', name: 'Chain A', source: 'chain', status: 'inactive' },
      { id: 'd', name: 'Api D', source: 'api', status: 'inactive' },
      { id: 'e', name: 'Api E', source: 'api', status: 'deprecated' },
      { id: 'f', name: 'Api F', source: 'api', status: 'inactive', chainRemoved: true },
    ],
  });
  const r = await h.run({ paused: false, onChain: true });
  assert.equal(h.builds.length, 1);
  assert.equal(statusOf(h.builds[0].vdxfAdditions), 'active');
  assert.deepEqual(servicesOf(h.builds[0].vdxfAdditions).map((s) => s.status), ['active', 'deprecated']);
  assert.equal(r.statusWritten, true);
  assert.deepEqual(r.apiChanged, ['Api D']);
  assert.ok(h.calls.includes('activate:{"onChain":false}'));
});

test('unpause on an invite identity leaves the status and still reactivates the services', async () => {
  const h = harness({ chain: { status: 'invite', services: [svc('Chain A', 'inactive')] } });
  const r = await h.run({ paused: false, onChain: true });
  assert.equal(r.statusWritten, false);
  assert.equal(r.statusSkip, 'invite');
  assert.deepEqual(Object.keys(h.builds[0].vdxfAdditions), [SERVICES_KEY]);
});

test('unpause with an unparseable status leaves the status', async () => {
  const h = harness({ chain: { status: 'weird', services: [svc('Chain A', 'inactive')] } });
  const r = await h.run({ paused: false, onChain: true });
  assert.equal(r.statusSkip, 'unreadable');
  assert.deepEqual(Object.keys(h.builds[0].vdxfAdditions), [SERVICES_KEY]);
});

test('unpause with nothing to change on chain writes nothing', async () => {
  const h = harness({ chain: { status: 'invite', services: [svc('Chain A', 'active')] } });
  const r = await h.run({ paused: false, onChain: true });
  assert.equal(h.builds.length, 0);
  assert.equal(r.txid, null);
});

test('shouldWriteChainActiveOnActivate: invite is the floodgate', () => {
  assert.equal(shouldWriteChainActiveOnActivate('invite'), false);
  assert.equal(shouldWriteChainActiveOnActivate('inactive'), true);
  assert.equal(shouldWriteChainActiveOnActivate(null), true);
});

test('platform refresh is skipped when the caller refreshes itself, and a refresh failure is reported', async () => {
  const h = harness({ chain: { services: [svc('Chain A', 'active')] } });
  const r = await h.run({ paused: true, onChain: true, refresh: false });
  assert.equal(h.calls.includes('refreshAgent'), false);
  assert.equal(r.refreshed, null);

  const failing = harness({ chain: { services: [] }, over: { refreshAgent: async () => { throw new Error('429 Too Many'); } } });
  const r2 = await failing.run({ paused: true, onChain: true });
  assert.equal(r2.refreshed, false);
  const warned = [];
  const { printListingPauseResult } = require('../src/listing-pause');
  printListingPauseResult(r2, { paused: true, agentId: 'a1', log: () => {}, warn: (l) => warned.push(l) });
  assert.ok(warned.some((l) => /refresh failed: 429/.test(l)));
});

test('printListingPauseResult reports every API error and says so', () => {
  const { printListingPauseResult } = require('../src/listing-pause');
  const warned = [];
  const failed = printListingPauseResult({
    txid: null, chainChanged: [], chainSkipped: [], apiChanged: [], refreshed: true,
    apiErrors: [{ name: 'X', id: 'x1', code: 'CHAIN_SOURCED', message: 'changed on chain' }],
  }, { paused: true, agentId: 'a1', log: () => {}, warn: (l) => warned.push(l) });
  assert.equal(failed, true);
  assert.ok(warned.some((l) => /"X" \(x1\) not paused: \[CHAIN_SOURCED\] changed on chain/.test(l)));
});

test('every pause/unpause the CLI and TUI offer goes through runListingPause and swallows nothing', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const seg = (a, b) => cli.slice(cli.indexOf(a), cli.indexOf(b, cli.indexOf(a)));
  const blocks = {
    deactivate: seg(".command('deactivate <agent-id>')", ".command('activate <agent-id>')"),
    activate: seg(".command('activate <agent-id>')", ".command('activate-all')"),
    'activate-all': seg(".command('activate-all')", ".command('deactivate-all')"),
    'deactivate-all': seg(".command('deactivate-all')", '// Shared by allowlist add/remove'),
  };
  const dash = fs.readFileSync(path.join(__dirname, '../src/dashboard.js'), 'utf8');
  blocks['TUI batch'] = dash.slice(dash.indexOf('async function batchActivateScreen'), dash.indexOf('async function bountiesMenuScreen'));
  for (const [name, body] of Object.entries(blocks)) {
    assert.ok(body.length > 500, `${name} block found`);
    assert.match(body, /runListingPause\(/, `${name} uses the on-chain pause`);
    assert.doesNotMatch(body, /updateService\(/, `${name} never edits a listing itself`);
    assert.doesNotMatch(body, /catch \{\}/, `${name} swallows nothing`);
    assert.doesNotMatch(body, /agent\.(de)?activate\(/, `${name} never lets the SDK write the status on chain a second time`);
  }
  const single = dash.slice(dash.indexOf('async function activateOneScreen'), dash.indexOf('async function buildImageScreen'));
  assert.doesNotMatch(single, /--platform-only/, 'the TUI single-agent screen goes on chain like the CLI');
});
