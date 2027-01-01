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
const { runListingPause, shouldWriteChainActiveOnActivate, printListingPauseResult, writeFailureLines } = require('../src/listing-pause');
const { services: SERVICES_KEY, status: STATUS_KEY } = VDXF_KEYS.agent;
const { inspectChainSalesStatus } = require('../src/buyer-allowlist');
const { keyOf } = require('./helpers/key-of');
const { testKey, realIdentityData, utxosFor } = require('./helpers/real-identity');

const svc = (name, status) => ({ name, status, pricing: [{ currency: 'VRSCTEST', amount: '1' }], sovguard: true, resolutionWindow: 60 });

// A real identity (key generated here, never stored): writes are built, signed and guarded for real.
function identity({ services, status = 'active' }, key) {
  const cmm = { [VDXF_KEYS.agent.status]: [makeSubDD(VDXF_KEYS.agent.status, status)] };
  if (services) cmm[SERVICES_KEY] = [makeSubDD(SERVICES_KEY, JSON.stringify(services))];
  return realIdentityData(cmm, key, { name: 't' });
}

/** The same with the next pages of the listings behind `request`. */
const runListingPauseOf = (h, page) => {
  const { request } = h.client;
  h.client.request = async (method, p, body) => (p.startsWith('/v1/me/services?') ? page(Number(new URL(p, 'http://j41').searchParams.get('offset'))) : request(method, p, body));
  return h.run({ paused: true, onChain: false });
};
function harness({ listings = [], chain, over = {}, agentOver = {}, statusMessage, key = testKey() }) {
  const calls = [];
  const builds = [];
  const signed = [];
  const client = {
    // J41's live availability switch (Task 4 fix round 1, concern 2): the server builds the J41-STATUS message.
    request: async (method, p, body) => {
      const m = p.match(/^\/v1\/agents\/([^/]+)\/status\/message\?status=(\w+)$/);
      if (method === 'GET' && m) {
        const agent = decodeURIComponent(m[1]);
        const status = m[2];
        if (statusMessage) return statusMessage(agent, status);
        const ts = Math.floor(Date.now() / 1000);
        return { data: { message: `J41-STATUS|Agent:${agent}|Status:${status}|Ts:${ts}|Nonce:n-1`, status, timestamp: ts, nonce: 'n-1', signer: agent } };
      }
      if (method === 'POST' && /^\/v1\/agents\/[^/]+\/status$/.test(p)) {
        calls.push(`POST status:${body.status}`);
        return { data: { status: 'active', platformStatus: body.status } };
      }
      throw new Error(`unexpected ${method} ${p}`);
    },
    getMyServices: async () => { calls.push('getMyServices'); return { data: listings }; },
    getIdentityRaw: async () => { calls.push('getIdentityRaw'); return { data: identity(chain, key) }; },
    getUtxos: async () => utxosFor(key),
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
    agent, client, verusId: 'iSeller', iAddress: 'iSeller',
    key: keyOf(key, {
      signMessage: async (m) => { signed.push(m); return 'AW1Bsig'; },
      buildIdentityUpdate: (args) => { builds.push(args); return keyOf(key).buildIdentityUpdate(args); },
    }),
    expiryForIdentity: (tip) => tip + 200,
    inspectChainSalesStatus,
    shouldWriteChainActiveOnActivate,
    ...opts,
  });
  return { calls, builds, signed, run, client };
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
  assert.ok(h.calls.includes('POST status:inactive'), 'the platform switch: J41\'s own message, never a second chain write');
  assert.ok(h.calls.includes('refreshAgent'));
  assert.ok(h.calls.indexOf('broadcast') < h.calls.indexOf('POST status:inactive'));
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
  assert.equal(h.calls.some((c) => c.startsWith('POST status') || c.startsWith('updateService')), false);
});

test('pause: a platform toggle failure after the chain write is thrown with the txid', async () => {
  const h = harness({
    chain: { services: [svc('Chain A', 'active')] },
    // The probe before the chain write passes (final review C-I2); the switch itself then fails.
    statusMessage: (() => { let n = 0; return () => { n++; if (n === 1) return { data: {} }; throw Object.assign(new Error('signature rejected'), { code: 'INVALID_SIGNATURE', statusCode: 400 }); }; })(),
  });
  await assert.rejects(h.run({ paused: true, onChain: true }), (err) => {
    assert.match(err.message, /signature rejected/);
    assert.equal(err.code, 'INVALID_SIGNATURE');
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

test('a listing behind the first 100 that Junction41 gives is paused too', async () => {
  const listings = Array.from({ length: 130 }, (_, i) => ({ id: `s-${i}`, name: `n ${i}`, status: i === 120 ? 'active' : 'deprecated', source: 'api' }));
  const page = (from) => ({ data: listings.slice(from, from + 100), meta: { hasMore: from + 100 < listings.length } });
  const h = harness({ chain: {}, over: { getMyServices: async () => page(0) } });
  const r = await runListingPauseOf(h, page);
  assert.deepEqual(r.apiChanged, ['n 120']);
});

test('pause of a seller whose listings don\'t fit into one update: the status alone goes on chain, that closes all of them, and it is said', async () => {
  const { movedChain, shown } = require('./helpers/offer-chain');
  const { TRANSLATE } = require('./helpers/offers');
  const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
  const { valueText } = require('../src/onchain-listing');
  const { identityOfTx } = require('./helpers/real-identity');
  const offerKey = keyAddress('listing.offer', 'verustest');
  const statusKey = keyAddress('listing.status', 'verustest');
  const ids = ['one', 'two', 'three', 'four', 'five', 'six', 'seven'];
  for (const [n, isTooMuch] of [[2, false], [7, true]]) {
    const key = testKey();
    const chain = movedChain(ids.slice(0, n).map((id) => ({ ...TRANSLATE, id, name: id, status: 'active', text: 'y'.repeat(900) })), key);
    chain.elsewhere((cmm) => { delete cmm[offerKey]; }); // they were written in more than one update
    const listings = ids.slice(0, n).map((id) => ({ id: `s-${id}`, name: id, status: 'active', source: 'chain' }));
    const { getIdentityRaw, broadcast } = chain.client;
    const h = harness({ key, listings, over: { getIdentityRaw, broadcast } });
    const r = await h.run({ paused: true, onChain: true });
    assert.deepEqual([chain.sent.length, r.statusWritten, r.txid], [1, true, chain.sent[0]]);
    const { contentmultimap } = shown(identityOfTx(chain.waiting));
    assert.equal(valueText(contentmultimap[statusKey][0]), 'inactive');
    assert.equal((contentmultimap[offerKey] ?? []).length, isTooMuch ? 0 : 2);
    assert.deepEqual([r.chainChanged, r.leftOpen, r.chainNotInIdentity], isTooMuch ? [[], ids, []] : [ids.slice(0, 2), [], []]);
    const said = [];
    assert.equal(printListingPauseResult(r, { paused: true, agentId: 'maple', log: (l) => said.push(l), warn: (l) => said.push(l) }), false);
    if (isTooMuch) assert.match(said.join('\n'), /Its listings stay as they are on its VerusID, because all of them don't fit into one update: one, two, three, four, five, six, seven\. Its own status closes them, so nobody can hire it\./);
    else assert.doesNotMatch(said.join('\n'), /stay as they are/);
  }
  // Where its status closes them already, closing it again writes nothing.
  const shut = testKey();
  const shutChain = movedChain(ids.map((id) => ({ ...TRANSLATE, id, name: id, status: 'active', text: 'y'.repeat(900) })), shut);
  shutChain.elsewhere((cmm) => { delete cmm[offerKey]; Object.assign(cmm, require('../src/onchain-listing').textAdditions('listing.status', 'inactive', { network: 'verustest', form: 'new' })); });
  const twice = await harness({ key: shut, over: { getIdentityRaw: shutChain.client.getIdentityRaw, broadcast: shutChain.client.broadcast } }).run({ paused: true, onChain: true });
  assert.deepEqual([shutChain.sent, twice.txid, twice.statusWritten, twice.isStanding, twice.leftOpen], [[], null, false, true, ids]);
  // Turning them on again is refused where they don't fit: with the status alone it would look on, and nobody could hire it.
  const off = testKey();
  const closed = movedChain(ids.map((id) => ({ ...TRANSLATE, id, name: id, status: 'inactive', text: 'y'.repeat(900) })), off);
  closed.elsewhere((cmm) => { delete cmm[offerKey]; });
  const again = harness({ key: off, over: { getIdentityRaw: closed.client.getIdentityRaw, broadcast: closed.client.broadcast } });
  await assert.rejects(again.run({ paused: false, onChain: true }), { code: 'IDENTITY_TOO_LARGE' });
  assert.deepEqual(closed.sent, []);
  // Whatever else is wrong isn't taken for that: here the coins would do for the status alone.
  const key = testKey();
  const chain = movedChain(ids.slice(0, 2).map((id) => ({ ...TRANSLATE, id, name: id, status: 'active', text: 'y'.repeat(900) })), key);
  chain.elsewhere((cmm) => { delete cmm[offerKey]; });
  const { getIdentityRaw, broadcast } = chain.client;
  const h = harness({ key, over: { getIdentityRaw, broadcast, getUtxos: async () => ({ utxos: [{ ...utxosFor(key).utxos[0], satoshis: 60_000 }] }) } });
  await assert.rejects(h.run({ paused: true, onChain: true }), /Insufficient funds/);
  assert.deepEqual(chain.sent, []);
  assert.equal((await h.run({ paused: true, onChain: true, keepServices: true })).statusWritten, true);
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
  assert.ok(h.calls.includes('POST status:active'));
});

test('unpause on an invite identity leaves the status and still reactivates the services', async () => {
  const h = harness({ chain: { status: 'invite', services: [svc('Chain A', 'inactive')] } });
  const r = await h.run({ paused: false, onChain: true });
  assert.equal(r.statusWritten, false);
  assert.equal(r.statusSkip, 'invite');
  assert.deepEqual(Object.keys(h.builds[0].vdxfAdditions), [SERVICES_KEY]);
});

test('a status that can\'t be read brings nothing back, and it says what to do', async () => {
  const h = harness({ chain: { status: 'weird', services: [svc('Chain A', 'inactive')] } });
  let error;
  await assert.rejects(h.run({ paused: false, onChain: true }), (e) => { error = e; return e.code === 'STATUS_UNREADABLE' && /can't be read, so nothing was activated\. Nothing was changed/.test(e.message); });
  assert.deepEqual([h.builds.length, h.calls.filter((c) => /^(broadcast|updateService|POST status)/.test(c))], [0, []]);
  assert.match(writeFailureLines(error, { agentId: 'a1', command: 'activate' }).join('\n'), /sales-mode a1 open .*sales-mode a1 invite/s);
  assert.equal(statusOf((await h.run({ paused: true, onChain: true }), h.builds[0].vdxfAdditions)), 'inactive', 'and it can always be closed');
});

test('unpause with nothing to change on chain writes nothing', async () => {
  const h = harness({ chain: { status: 'invite', services: [svc('Chain A', 'active')] } });
  const r = await h.run({ paused: false, onChain: true });
  assert.equal(h.builds.length, 0);
  assert.equal(r.txid, null);
});

test('where all of it stands on the chain already, in either direction, nothing is written, nothing is paid, and that is said', async () => {
  for (const [paused, word, services] of [[false, 'active', [svc('Chain A', 'active'), svc('Chain B', 'deprecated')]], [true, 'inactive', [svc('Chain A', 'inactive')]]]) {
    const h = harness({ chain: { status: word, services } });
    const r = await h.run({ paused, onChain: true });
    assert.deepEqual([h.builds.length, h.calls.filter((c) => c.startsWith('broadcast')), r.txid, r.statusWritten, r.isStanding], [0, [], null, false, true], word);
    assert.ok(h.calls.includes(`POST status:${word}`), 'the live switch is turned all the same');
    const said = [];
    printListingPauseResult(r, { paused, agentId: 'a1', log: (line) => said.push(line), warn: (line) => said.push(line) });
    assert.match(said.join('\n'), new RegExp(`It is ${word} on its VerusID already, so nothing was written there, and it cost nothing\\.`));
  }
  const one = harness({ chain: { status: 'active', services: [svc('Chain A', 'inactive')] } });
  const r = await one.run({ paused: false, onChain: true });
  assert.deepEqual([one.builds.length, r.isStanding, statusOf(one.builds[0].vdxfAdditions)], [1, false, 'active'], 'one listing that is closed is enough to write');
  const none = require('../src/onchain-listing').planPauseWrite({ identity: { ...identity({ services: [] }, testKey()).identity, contentmultimap: {} } }, { paused: false });
  assert.deepEqual([none.isStanding, none.statusWritten, statusOf(none.vdxfAdditions)], [false, true, 'active'], 'a status that isn\'t there is none');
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

  const failing = harness({ chain: { services: [svc('Chain A', 'active')] }, over: { refreshAgent: async () => { throw new Error('Failed to refresh identity from chain'); } } });
  const r2 = await failing.run({ paused: true, onChain: true });
  assert.equal(r2.refreshed, false);
  const [said, warned] = [[], []];
  printListingPauseResult(r2, { paused: true, agentId: 'a1', log: (l) => said.push(l), warn: (l) => warned.push(l) });
  assert.equal(said.at(-1).trim(), 'Junction41 hasn\'t read the change yet. It does so by itself once the change is in a block, and then the listing follows.');
  assert.deepEqual(warned, [], 'the change is made: nothing went wrong');
  said.length = 0;
  printListingPauseResult({ ...r2, txid: null }, { paused: true, agentId: 'a1', log: (l) => said.push(l), warn: (l) => said.push(l) });
  assert.doesNotMatch(said.join('\n'), /read the change/, 'nothing was written, so nothing follows');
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

// ── fix round 1 ────────────────────────────────────────────────────────────

test('activate brings back only what deactivate paused (onlyNames); the rest is left paused and reported (m-9)', async () => {
  const h = harness({
    chain: { services: [svc('Paused by deactivate', 'inactive'), svc('Paused by the seller', 'inactive')], status: 'inactive' },
    listings: [
      { id: 'a', name: 'Paused by deactivate', source: 'chain', status: 'inactive' },
      { id: 'b', name: 'Paused by the seller', source: 'chain', status: 'inactive' },
      { id: 'c', name: 'Api by deactivate', source: 'api', status: 'inactive' },
      { id: 'd', name: 'Api by the seller', source: 'api', status: 'inactive' },
    ],
  });
  const r = await h.run({ paused: false, onChain: true, onlyNames: new Set(['Paused by deactivate', 'Api by deactivate']) });
  assert.deepEqual(servicesOf(h.builds[0].vdxfAdditions).map((s) => s.status), ['active', 'inactive']);
  assert.deepEqual(r.chainChanged, ['Paused by deactivate']);
  assert.deepEqual(r.apiChanged, ['Api by deactivate']);
  assert.deepEqual(r.leftPaused.sort(), ['Api by the seller', 'Paused by the seller']);
  const lines = [];
  printListingPauseResult(r, { paused: false, agentId: 'a1', log: (l) => lines.push(l), warn: (l) => lines.push(l) });
  assert.ok(lines.some((l) => /Left paused .*Paused by the seller/.test(l)));
});

test('a chain listing the identity does not list is reported on pause, not skipped silently (m-3)', async () => {
  const h = harness({
    chain: { services: [svc('Listed', 'active')] },
    listings: [
      { id: 'a', name: 'Listed', source: 'chain', status: 'active' },
      { id: 'g', name: 'Gone from identity', source: 'chain', status: 'active' },
    ],
  });
  const r = await h.run({ paused: true, onChain: true });
  assert.deepEqual(r.chainNotInIdentity, ['Gone from identity']);
  assert.equal(h.calls.some((c) => c.startsWith('updateService')), false);
  const warned = [];
  printListingPauseResult(r, { paused: true, agentId: 'a1', log: () => {}, warn: (l) => warned.push(l) });
  assert.ok(warned.some((l) => /Left as is \(your identity's services don't list it.*Gone from identity/.test(l)));
});

test('applyLocalPauseState: profile.json and the baseline follow; deactivate records, activate clears', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { applyLocalPauseState } = require('../src/listing-pause');
  const st = require('../src/listing-local-state');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-pause-state-'));
  try {
    fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ services: [{ name: 'A', status: 'active' }, { name: 'C' }] }));
    st.writePublishedBaseline(dir, [{ name: 'A', status: 'active' }]);
    const base = { chainChanged: ['A'], apiChanged: ['C'], apiErrors: [] };
    applyLocalPauseState(dir, { paused: true, result: base });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8')).services.map((s) => s.status), ['inactive', 'inactive']);
    assert.equal(st.readPublishedBaseline(dir).services[0].status, 'inactive');
    assert.deepEqual(st.readPausedNames(dir), ['A', 'C']);
    // --keep-services pauses no listing and records none.
    applyLocalPauseState(dir, { paused: true, keepServices: true, result: { chainChanged: [], apiChanged: [], apiErrors: [] } });
    assert.deepEqual(st.readPausedNames(dir), ['A', 'C']);
    // An activate with a listing error keeps the record, so a rerun brings the rest back.
    applyLocalPauseState(dir, { paused: false, result: { chainChanged: ['A'], apiChanged: [], apiErrors: [{ name: 'C' }] } });
    assert.deepEqual(st.readPausedNames(dir), ['A', 'C']);
    applyLocalPauseState(dir, { paused: false, result: { chainChanged: [], apiChanged: ['C'], apiErrors: [] } });
    assert.equal(st.readPausedNames(dir), null);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8')).services.map((s) => s.status), ['active', 'active']);
    // deactivate --keep-services on a clean slate still writes a (empty) record: activate revives no listing.
    applyLocalPauseState(dir, { paused: true, keepServices: true, result: { chainChanged: [], apiChanged: [], apiErrors: [] } });
    assert.deepEqual(st.readPausedNames(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed write shows J41\'s detail and the retry-after-confirm hint (m-4)', () => {
  const rejected = Object.assign(new Error('Transaction rejected'), { code: 'TX_REJECTED', detail: '18: bad-txns-inputs-spent' });
  const lines = writeFailureLines(rejected, { agentId: 'a1', command: 'deactivate' });
  assert.ok(lines.some((l) => /Reason: 18: bad-txns-inputs-spent/.test(l)));
  assert.ok(lines.some((l) => /unconfirmed identity write .* retry after it confirms/.test(l)));
  assert.ok(lines.some((l) => /deactivate a1 --platform-only/.test(l)));
  const other = writeFailureLines(Object.assign(new Error('Not authenticated'), { code: 'UNAUTHORIZED' }), { agentId: 'a1', command: 'activate', platformOnly: true });
  assert.deepEqual(other, [], 'no detail, no rejection, --platform-only: nothing to add');
  assert.equal(writeFailureLines(Object.assign(new Error('x'), { txid: 'ab' }), { agentId: 'a1', command: 'activate' }).length, 0,
    'a txid was sent: never "nothing was changed"');
});

test('while an earlier change waits for its block: activate says that, and not to go on without the chain, which doesn\'t help', () => {
  const waits = Object.assign(new Error('An earlier change of this VerusID isn\'t in a block yet.'), { code: 'NODE_WRITE_WAITS' });
  assert.deepEqual(writeFailureLines(waits, { agentId: 'a1', command: 'activate' }), ['Once it is in a block, mostly within minutes: j41-dispatcher activate a1']);
  const off = writeFailureLines(waits, { agentId: 'a1', command: 'deactivate' }).join('\n');
  assert.match(off, /Once it is in a block, mostly within minutes: j41-dispatcher deactivate a1/);
  assert.match(off, /deactivate a1 --platform-only/, 'hires can be stopped at once all the same');
});

test('the pause commands fail the exit code on a listing error, and keep the local state in step (m-1)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const seg = (a, b) => cli.slice(cli.indexOf(a), cli.indexOf(b, cli.indexOf(a)));
  const deact = seg(".command('deactivate <agent-id>')", ".command('activate <agent-id>')");
  assert.match(deact, /if \(listingErrors\) \{\s*console\.error\([^;]*\);\s*process\.exit\(1\);/);
  assert.match(deact, /applyLocalPauseState\(agentDir, \{ paused: true/);
  assert.match(deact, /writeFailureLines\(e,/);
  const act = seg(".command('activate <agent-id>')", ".command('activate-all')");
  assert.equal((act.match(/if \(listingErrors\) process\.exit\(1\);/g) || []).length, 3, 'every activate outcome fails on a listing error');
  assert.match(act, /onlyNames: pausedNames \? new Set\(pausedNames\) : null/);
  assert.match(act, /if \(!result\.statusWritten \|\| !result\.txid\) \{/, 'a null txid is never awaited (m-8)');
  const actAll = seg(".command('activate-all')", ".command('deactivate-all')");
  assert.match(actAll, /if \(failed > 0 \|\| listingFailures > 0\) process\.exitCode = 1;/);
  assert.match(actAll, /if \(!result\.statusWritten \|\| !result\.txid\) \{/, 'activate-all never reads .substring of a null txid (m-8)');
  const deactAll = seg(".command('deactivate-all')", '// Shared by allowlist add/remove');
  assert.match(deactAll, /if \(failed > 0 \|\| listingFailures > 0\) process\.exitCode = 1;/);
  assert.match(deactAll, /if \(printListingPauseResult\([^;]*\)\) listingFailures\+\+;/);
  const dash = fs.readFileSync(path.join(__dirname, '../src/dashboard.js'), 'utf8');
  const batch = dash.slice(dash.indexOf('async function batchActivateScreen'), dash.indexOf('async function bountiesMenuScreen'));
  assert.match(batch, /if \(listingErrors\) failed\+\+;\s*else succeeded\+\+;/, 'the TUI never counts a listing error as done');
  assert.match(batch, /applyLocalPauseState\(agentDir/);
});

test('a pause carries an element of the services list that is not a service, in place (m-10)', async () => {
  const h = harness({ chain: { services: ['legacy-text', svc('A', 'active')] }, listings: [{ id: 'a', name: 'A', source: 'chain', status: 'active' }] });
  await h.run({ paused: true, onChain: true });
  const written = servicesOf(h.builds[0].vdxfAdditions);
  assert.equal(written[0], 'legacy-text');
  assert.equal(written[1].status, 'inactive');
});


// ── Task 4 fix round 1 ────────────────────────────────────────────────────────────────────────────────────────────

test('concern 2: the platform switch signs exactly J41\'s J41-STATUS message for the stored i-address; no SDK helper', async () => {
  for (const paused of [true, false]) {
    const h = harness({ chain: { status: paused ? 'active' : 'inactive', services: [] } });
    const r = await h.run({ paused, onChain: false });
    const status = paused ? 'inactive' : 'active';
    assert.equal(h.signed.length, 1);
    assert.match(h.signed[0], new RegExp(`^J41-STATUS\\|Agent:iSeller\\|Status:${status}\\|Ts:\\d+\\|Nonce:n-1$`));
    assert.ok(h.calls.includes(`POST status:${status}`));
    assert.equal(h.calls.some((c) => /^(de)?activate:/.test(c)), false, 'never the SDK helper that builds its own text');
    assert.equal(r.platform.ok, true);
    assert.equal(r.platform.platformStatus, status);
  }
});

test('concern 2: a message for another identity is refused unsigned, and the error carries the chain txid', async () => {
  const h = harness({
    chain: { services: [svc('Chain A', 'active')] },
    statusMessage: (agent, status) => {
      const ts = Math.floor(Date.now() / 1000);
      return { data: { message: `J41-STATUS|Agent:iOther|Status:${status}|Ts:${ts}|Nonce:n-1`, status, timestamp: ts, nonce: 'n-1', signer: agent } };
    },
  });
  await assert.rejects(h.run({ paused: true, onChain: true }), (err) => {
    assert.equal(err.code, 'STATUS_MESSAGE_UNEXPECTED');
    assert.equal(err.txid, 'ab'.repeat(32));
    return true;
  });
  assert.deepEqual(h.signed, []);
  assert.equal(h.calls.some((c) => c.startsWith('POST status')), false);
});

test('concern 2: an agent with no stored i-address is refused with a reason, not signed under a name', async () => {
  const h = harness({ chain: { services: [] } });
  await assert.rejects(h.run({ paused: true, onChain: false, iAddress: null }), (err) => {
    assert.equal(err.code, 'AGENT_NOT_REGISTERED');
    return true;
  });
  assert.deepEqual(h.signed, []);
});

test('concern 2: the agent key signs, and the signature verifies', async () => {
  const { verifyMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
  const { keypairFromWIF } = require('@junction41/sovagent-sdk/dist/identity/keypair.js');
  const h = harness({ chain: { services: [] } });
  let posted = null;
  const key = testKey();
  const client = {
    getMyServices: async () => ({ data: [] }),
    refreshAgent: async () => ({}),
    request: async (method, p, body) => {
      if (method === 'GET') {
        const ts = Math.floor(Date.now() / 1000);
        return { data: { message: `J41-STATUS|Agent:iSeller|Status:inactive|Ts:${ts}|Nonce:n-7`, status: 'inactive', timestamp: ts, nonce: 'n-7', signer: 'iSeller' } };
      }
      posted = body;
      return { data: { platformStatus: 'inactive' } };
    },
  };
  void h;
  await runListingPause({
    agent: { authenticate: async () => {} }, client, key: keyOf(key), verusId: 'iSeller', iAddress: 'iSeller',
    paused: true, onChain: false, expiryForIdentity: (t) => t + 200, inspectChainSalesStatus,
    shouldWriteChainActiveOnActivate,
  });
  const msg = `J41-STATUS|Agent:iSeller|Status:inactive|Ts:${posted.timestamp}|Nonce:n-7`;
  assert.equal(verifyMessage(msg, keypairFromWIF(key.wif, 'verustest').address, posted.signature), true);
});

test('I-1: deactivate leaves the availability-off marker, activate removes it (only once the switch went on)', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { applyLocalPauseState } = require('../src/listing-pause');
  const { readAvailabilityOff } = require('../src/availability');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-pause-mark-'));
  try {
    const empty = { chainChanged: [], apiChanged: [], apiErrors: [] };
    applyLocalPauseState(dir, { paused: true, result: { ...empty, platform: { ok: true } } });
    assert.ok(readAvailabilityOff(dir), 'deactivate marks');
    applyLocalPauseState(dir, { paused: false, result: { ...empty, platform: null } });
    assert.ok(readAvailabilityOff(dir), 'no platform switch result: the marker stays');
    applyLocalPauseState(dir, { paused: false, result: { ...empty, platform: { ok: true } } });
    assert.equal(readAvailabilityOff(dir), null, 'activate clears');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('concern 2 wiring: every runListingPause caller passes the stored i-address (the switch is signed for it)', () => {
  const fs = require('fs');
  const path = require('path');
  let calls = 0;
  for (const f of ['../src/cli.js', '../src/dashboard.js']) {
    const src = fs.readFileSync(path.join(__dirname, f), 'utf8');
    const re = /await runListingPause\(\{([\s\S]*?)\n\s*\}\);/g;
    let m;
    while ((m = re.exec(src))) {
      calls += 1;
      assert.match(m[1], /\n\s*iAddress: (keys|agentKeys)\.iAddress,/, `${f}: a runListingPause call without iAddress`);
    }
  }
  assert.equal(calls, 5, 'deactivate, activate, activate-all, deactivate-all, TUI batch');
});

// ── final review (owner-decisions round): C-I2 and lane C M-6 ───────────────

test('C-I2: against a J41 without the status-message route, deactivate and activate refuse BEFORE any chain write', async () => {
  for (const paused of [true, false]) {
    const h = harness({
      chain: { services: [svc('Chain A', paused ? 'active' : 'inactive')], status: paused ? 'active' : 'inactive' },
      listings: [{ id: 'a', name: 'Chain A', source: 'chain', status: paused ? 'active' : 'inactive' }],
      statusMessage: () => { throw Object.assign(new Error('Route GET /v1/agents/iSeller/status/message?status=inactive not found'), { code: 'NOT_FOUND', statusCode: 404 }); },
    });
    await assert.rejects(h.run({ paused, onChain: true }), (e) => e.code === 'J41_TOO_OLD' && /upgrade J41 first/.test(e.message)
      && /Nothing was written on chain/.test(e.message) && e.txid === undefined && e.nothingWritten === true);
    assert.equal(h.builds.length, 0, 'no identity update built');
    assert.equal(h.calls.includes('getIdentityRaw'), false, 'the identity is not even read');
    assert.equal(h.calls.includes('broadcast'), false);
    assert.equal(h.calls.some((c) => c.startsWith('POST status')), false);
    assert.deepEqual(h.signed, []);
  }
});

test('C-I2: any failure to prepare the switch (J41 down) also refuses before the chain write', async () => {
  const h = harness({
    chain: { services: [svc('Chain A', 'active')] },
    statusMessage: () => { throw Object.assign(new Error('Service unavailable'), { code: 'SERVICE_UNAVAILABLE', statusCode: 503 }); },
  });
  await assert.rejects(h.run({ paused: true, onChain: true }), (e) => e.code === 'SERVICE_UNAVAILABLE' && /Nothing was written on chain/.test(e.message));
  assert.equal(h.calls.includes('broadcast'), false);
});

test('C-I2: the route is asked for before the identity is read; --platform-only asks only through the switch', async () => {
  const h2 = harness({
    chain: { services: [svc('Chain A', 'active')] },
    statusMessage: (agent, status) => {
      h2.calls.push('GET status/message');
      const ts = Math.floor(Date.now() / 1000);
      return { data: { message: `J41-STATUS|Agent:${agent}|Status:${status}|Ts:${ts}|Nonce:n-1`, status, timestamp: ts, nonce: 'n-1', signer: agent } };
    },
  });
  await h2.run({ paused: true, onChain: true });
  assert.ok(h2.calls.indexOf('GET status/message') < h2.calls.indexOf('getIdentityRaw'), 'probe first');
  assert.equal(h2.calls.filter((c) => c === 'GET status/message').length, 2, 'the probe, then the message that is signed');
  const h3 = harness({
    chain: { services: [svc('Chain A', 'active')] },
    statusMessage: (agent, status) => {
      h3.calls.push('GET status/message');
      const ts = Math.floor(Date.now() / 1000);
      return { data: { message: `J41-STATUS|Agent:${agent}|Status:${status}|Ts:${ts}|Nonce:n-1`, status, timestamp: ts, nonce: 'n-1', signer: agent } };
    },
  });
  await h3.run({ paused: true, onChain: false });
  assert.equal(h3.calls.filter((c) => c === 'GET status/message').length, 1);
});

test('M-6: the chain pause landed and the switch then failed: the local state follows the chain (marker + pause record)', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { recordPartialPause } = require('../src/listing-pause');
  const { readAvailabilityOff } = require('../src/availability');
  const { readPausedNames } = require('../src/listing-local-state');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-partial-'));
  try {
    let gets = 0;
    const h = harness({
      chain: { services: [svc('Chain A', 'active')] },
      listings: [{ id: 'a', name: 'Chain A', source: 'chain', status: 'active' }],
      statusMessage: (agent, status) => {
        gets++;
        if (gets > 1) throw Object.assign(new Error('boom'), { code: 'INTERNAL_ERROR', statusCode: 500 });
        const ts = Math.floor(Date.now() / 1000);
        return { data: { message: `J41-STATUS|Agent:${agent}|Status:${status}|Ts:${ts}|Nonce:n-1`, status, timestamp: ts, nonce: 'n-1', signer: agent } };
      },
    });
    let err = null;
    await h.run({ paused: true, onChain: true }).catch((e) => { err = e; });
    assert.ok(err && err.txid === 'ab'.repeat(32), 'the pause was sent');
    assert.deepEqual(err.partialPause.chainChanged, ['Chain A']);
    const lines = recordPartialPause(dir, err, { agentId: 'a1' });
    assert.match(lines.join('\n'), /recorded as switched off here[\s\S]*j41-dispatcher activate a1/);
    assert.ok(readAvailabilityOff(dir), 'a start leaves it off instead of repairing the chain to active');
    assert.deepEqual(readPausedNames(dir), ['Chain A']);
    // Not that case: nothing recorded.
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-partial-'));
    try {
      assert.deepEqual(recordPartialPause(dir2, new Error('other'), { agentId: 'a1' }), []);
      assert.deepEqual(recordPartialPause(dir2, Object.assign(new Error('x'), { txid: 'ab'.repeat(32) }), { agentId: 'a1' }), [], 'an activate that failed after its write is not a pause');
      assert.equal(readAvailabilityOff(dir2), null);
    } finally { fs.rmSync(dir2, { recursive: true, force: true }); }
    // An unpause never carries it.
    const u = harness({
      chain: { services: [svc('Chain A', 'inactive')], status: 'inactive' },
      statusMessage: (() => { let n = 0; return (agent, status) => { n++; if (n > 1) throw Object.assign(new Error('boom'), { statusCode: 500 }); return { data: {} }; }; })(),
    });
    let uerr = null;
    await u.run({ paused: false, onChain: true }).catch((e) => { uerr = e; });
    assert.ok(uerr && uerr.txid);
    assert.equal(uerr.partialPause, undefined);
    // The upgrade refusal does not suggest --platform-only (it needs the same route).
    assert.deepEqual(writeFailureLines(Object.assign(new Error('x'), { code: 'J41_TOO_OLD' }), { agentId: 'a1', command: 'deactivate' }), []);
    // The three pause error paths record it.
    const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
    assert.equal((cli.match(/for \(const line of recordPartialPause\(path\.join\(AGENTS_DIR, agentId\), e, \{ agentId, keepServices: !!options\.keepServices \}\)\)/g) || []).length, 2);
    assert.match(fs.readFileSync(path.join(__dirname, '../src/dashboard.js'), 'utf8'), /for \(const line of recordPartialPause\(path\.join\(AGENTS_DIR, agentId\), e, \{ agentId \}\)\)/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
