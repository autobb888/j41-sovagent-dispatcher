'use strict';
/**
 * `service-remove` takes one service off the identity by name (fix round 3 I-1 ruling): one guarded identity update
 * carrying every other service and key, then J41 refreshes; profile.json and the publish record forget it. Writes are
 * built and signed for real with a key generated here (never stored); J41 is stubbed.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { VDXF_KEYS, makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { runServiceRemove } = require('../src/service-remove');
const { services: SERVICES_KEY } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js').VDXF_KEYS.agent;
const st = require('../src/listing-local-state');
const { keyOf } = require('./helpers/key-of');
const { testKey, randomZAddress, realIdentityData, identityOfTx, utxosFor } = require('./helpers/real-identity');

const REVIEW = VDXF_KEYS.review.record;
const svc = (name, over = {}) => ({ name, status: 'active', pricing: [{ currency: 'VRSCTEST', amount: '1' }], ...over });

function harness(services, over = {}) {
  const key = testKey();
  const z = randomZAddress();
  const cmm = { [REVIEW]: [makeSubDD(REVIEW, '{"r":1}')] };
  if (services) cmm[SERVICES_KEY] = [makeSubDD(SERVICES_KEY, JSON.stringify(services))];
  const data = realIdentityData(cmm, key, { privateaddress: z });
  const calls = [];
  const state = { hex: null };
  const client = {
    getIdentityRaw: async () => { calls.push('getIdentityRaw'); return { data }; },
    getUtxos: async () => { calls.push('getUtxos'); return utxosFor(key); },
    getChainInfo: async () => ({ blockHeight: 10 }),
    broadcast: async (h) => { calls.push('broadcast'); state.hex = h; return { txid: 'ab'.repeat(32) }; },
    refreshAgent: async (id) => { calls.push(`refresh:${id}`); return {}; },
    ...over,
  };
  const run = (name) => runServiceRemove({ client, key: keyOf(key), verusId: 'iSeller', name, expiryForIdentity: (t) => t + 200 });
  const servicesAfter = () => {
    const text = Buffer.from(identityOfTx(state.hex).contentmultimap[SERVICES_KEY][0], 'hex').toString('utf8');
    return JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1));
  };
  return { run, calls, state, z, servicesAfter };
}

test('removes the named service; every other service, key and the private address are carried; J41 refreshes', async () => {
  const h = harness([svc('A'), 'legacy-text', svc('B', { modelPricing: [{ model: 'm' }] }), svc('C')]);
  const r = await h.run('B');
  assert.equal(r.ok, true);
  assert.equal(r.txid, 'ab'.repeat(32));
  assert.equal(r.refreshed, true);
  assert.deepEqual(h.servicesAfter(), [svc('A'), 'legacy-text', svc('C')]);
  const after = identityOfTx(h.state.hex);
  assert.equal(after.privateaddress, h.z);
  assert.ok(after.contentmultimap[REVIEW]);
  assert.deepEqual(h.calls, ['getIdentityRaw', 'getUtxos', 'broadcast', 'refresh:iSeller']);
});

test('refuses a name listed twice, a name not on chain, and an unreadable services entry; nothing is broadcast', async () => {
  for (const [services, name, code] of [
    [[svc('A'), svc('A')], 'A', 'SERVICE_NAME_AMBIGUOUS'],
    [[svc('A')], 'B', 'NOT_ON_CHAIN'],
    [null, 'A', 'NOT_ON_CHAIN'],
    [[svc('A')], '', 'SERVICE_NAME_MISSING'],
  ]) {
    const h = harness(services);
    const r = await h.run(name);
    assert.equal(r.ok, false);
    assert.equal(r.code, code, `${name}: ${code}`);
    assert.equal(h.calls.includes('broadcast'), false);
  }
});

test('an identity read failure says so', async () => {
  const h = harness([svc('A')], { getIdentityRaw: async () => { throw new Error('socket hang up'); } });
  const r = await h.run('A');
  assert.equal(r.code, 'IDENTITY_UNREADABLE');
});

test('forgetService drops it from profile.json and the record; removeListingState clears both records', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-remove-'));
  try {
    fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ profile: {}, services: [{ name: 'A' }, { name: 'B' }] }));
    st.writePublishedBaseline(dir, [{ name: 'A' }, { name: 'B' }]);
    assert.deepEqual(st.forgetService(dir, 'B'), { profile: true, baseline: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8')).services, [{ name: 'A' }]);
    assert.deepEqual(st.readPublishedBaseline(dir).services, [{ name: 'A' }]);
    assert.deepEqual(st.forgetService(dir, 'nope'), { profile: false, baseline: false });
    st.addPausedNames(dir, ['A']);
    // Final review C-I1: deactivate --purge KEEPS the availability-off marker (a purged sovagent stays off at start).
    require('../src/availability').writeAvailabilityOff(dir);
    assert.deepEqual(st.removeListingState(dir).sort(), ['paused-by-deactivate.json', 'published-listing.json']);
    assert.ok(require('../src/availability').readAvailabilityOff(dir));
    assert.equal(st.readPublishedBaseline(dir), null);
    assert.equal(st.readPausedNames(dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: service-remove previews without --yes, goes through runServiceRemove, forgets the service locally, fails the exit code', () => {
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const cmd = cli.slice(cli.indexOf(".command('service-remove <agent-id> <service-name>')"), cli.indexOf(".command('data-setup <agent-id>')"));
  // m3-d: the preview reads the chain (previewServiceRemove), prints its lines and writes nothing.
  assert.match(cmd, /if \(!options\.yes\) \{[\s\S]*?const p = await previewServiceRemove\(\{ client: agent\.client, name: serviceName \}\);[\s\S]*?if \(!p\.ok\) failed = true;\s*return;\s*\}/);
  assert.ok(cmd.indexOf('previewServiceRemove({') < cmd.indexOf('runServiceRemove({'), 'the preview returns before the write');
  assert.match(cmd, /runServiceRemove\(\{/);
  assert.match(cmd, /forgetService\(path\.join\(AGENTS_DIR, agentId\), serviceName\);/);
  assert.match(cmd, /if \(!r\.ok\) \{\s*console\.error\([^;]*\);\s*failed = true;/);
  assert.match(cmd, /if \(failed\) process\.exit\(1\);/);
  // deactivate --purge removes the records (m2-b).
  const deact = cli.slice(cli.indexOf(".command('deactivate <agent-id>')"), cli.indexOf(".command('activate <agent-id>')"));
  assert.match(deact, /if \(options\.purge\) \{[\s\S]*removeListingState\(agentDir\)/);
});

// ── final fix wave (owner-decisions round): T3 m3-d ─────────────────────────

test('m3-d: service-remove without --yes reads the chain: what stays, or why there is nothing to remove; nothing is written', async () => {
  process.env.NODE_ENV = 'test';
  const { previewServiceRemove } = require('../src/service-remove');
  const { serviceRemovePreviewLines } = require('../src/cli.js');
  const { VDXF_KEYS, makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
  const K = VDXF_KEYS.agent.services;
  const calls = [];
  const clientFor = (services) => ({
    getIdentityRaw: async () => { calls.push('getIdentityRaw'); return { data: { identity: { name: 't', parent: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', contentmultimap: services === null ? {} : { [K]: [makeSubDD(K, JSON.stringify(services))] } } } }; },
    getUtxos: async () => { calls.push('getUtxos'); return []; },
    broadcast: async () => { calls.push('broadcast'); return {}; },
  });
  const two = [{ name: 'Alpha one', pricing: [{ currency: 'VRSCTEST', amount: '1' }] }, { name: 'Bravo two', pricing: [{ currency: 'VRSCTEST', amount: '2' }] }];
  const ok = await previewServiceRemove({ client: clientFor(two), name: 'Alpha one' });
  assert.deepEqual(ok, { ok: true, remaining: ['Bravo two'] });
  assert.match(serviceRemovePreviewLines(ok, { agentId: 'a1', name: 'Alpha one' }).join('\n'), /Preview only: nothing was written[\s\S]*keeps: Bravo two[\s\S]*Pass --yes/);
  const last = await previewServiceRemove({ client: clientFor([two[0]]), name: 'Alpha one' });
  assert.match(serviceRemovePreviewLines(last, { agentId: 'a1', name: 'Alpha one' }).join('\n'), /It is the last service/);
  const missing = await previewServiceRemove({ client: clientFor(two), name: 'Nope' });
  assert.equal(missing.code, 'NOT_ON_CHAIN');
  assert.match(serviceRemovePreviewLines(missing, { agentId: 'a1', name: 'Nope' }).join('\n'), /NOT_ON_CHAIN[\s\S]*nothing was written/);
  const down = await previewServiceRemove({ client: { getIdentityRaw: async () => { throw new Error('offline'); } }, name: 'Alpha one' });
  assert.equal(down.code, 'IDENTITY_UNREADABLE');
  assert.deepEqual(calls.filter((c) => c !== 'getIdentityRaw'), [], 'only the identity is read');
});
