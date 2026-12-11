'use strict';
/**
 * Publishing profile.json carries the chain where the file is stale (Task 3 review I-2): the agent status on chain is
 * kept (never invite -> active), services on chain but not in the file are kept, and a service field takes the file's
 * value only when the operator changed it since the last publish. Identity writes are built and signed for real with
 * a key generated here (never stored) and decoded back; J41 is stubbed.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { VDXF_KEYS, DATA_DESCRIPTOR_KEY, makeSubDD, buildAgentContentMultimap } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { planPublishWrite, SERVICES_KEY, STATUS_KEY } = require('../src/onchain-listing');
const { runProfilePublish, publishSummaryLines } = require('../src/profile-publish');
const { readPublishedBaseline, writePublishedBaseline } = require('../src/listing-local-state');
const { testKey, randomZAddress, realIdentityData, identityOfTx, utxosFor } = require('./helpers/real-identity');

const K = VDXF_KEYS.agent;
const REVIEW_KEY = VDXF_KEYS.review.record;
const PROFILE = { name: 'Tester', type: 'autonomous', description: 'Does things.' };
const fileSvc = (over = {}) => ({
  name: 'Code review', description: 'Reviews code.', category: 'development', price: 0.5, currency: 'VRSCTEST',
  turnaround: '1h', paymentTerms: 'prepay', sovguard: true, resolutionWindow: 60, ...over,
});
const chainSvc = (over = {}) => ({
  name: 'Code review', status: 'active', description: 'Reviews code.', category: 'development',
  pricing: [{ currency: 'VRSCTEST', amount: '0.5' }], turnaround: '1h', paymentTerms: 'prepay', sovguard: true,
  resolutionWindow: 60, ...over,
});
/** What the dispatcher wrote for fileSvc(over) at the last publish (serializeServiceArray's form). */
const baselineOf = (services) => JSON.parse(buildAgentContentMultimap(PROFILE, services)[SERVICES_KEY][0][DATA_DESCRIPTOR_KEY].objectdata.message);

function chainCmm({ services, status = 'active' } = {}) {
  const cmm = { [REVIEW_KEY]: [makeSubDD(REVIEW_KEY, '{"review":"kept"}')] };
  if (status !== null) cmm[STATUS_KEY] = [makeSubDD(STATUS_KEY, status)];
  if (services) cmm[SERVICES_KEY] = [makeSubDD(SERVICES_KEY, JSON.stringify(services))];
  return cmm;
}
const identityData = (opts) => ({ identity: { name: 't', contentmultimap: chainCmm(opts) } });
const written = (plan) => JSON.parse(plan.vdxfAdditions[SERVICES_KEY][0][DATA_DESCRIPTOR_KEY].objectdata.message);

test('the agent status on chain is kept: never invite or inactive -> active', () => {
  for (const status of ['invite', 'inactive', 'active']) {
    const p = planPublishWrite(identityData({ status, services: [chainSvc()] }), { additions: buildAgentContentMultimap(PROFILE, [fileSvc()]) });
    assert.equal(p.ok, true);
    assert.equal(p.vdxfAdditions[STATUS_KEY], undefined, `${status}: the status key is not written (carried as on chain)`);
    assert.equal(p.statusCarried, status);
  }
  // An identity with no status yet (a first publish) gets the file's.
  const first = planPublishWrite(identityData({ status: null }), { additions: buildAgentContentMultimap(PROFILE, [fileSvc()]) });
  assert.ok(first.vdxfAdditions[STATUS_KEY]);
  assert.equal(first.statusCarried, null);
});

test('a reprice and a pause made on chain survive a publish of a stale profile.json', () => {
  const base = baselineOf([fileSvc()]);
  const p = planPublishWrite(identityData({ services: [chainSvc({ status: 'inactive', pricing: [{ currency: 'VRSCTEST', amount: '2' }] })] }), {
    additions: buildAgentContentMultimap(PROFILE, [fileSvc()]),
    baseline: base,
  });
  const [svc] = written(p);
  assert.equal(svc.status, 'inactive', 'the pause on chain is kept');
  assert.deepEqual(svc.pricing, [{ currency: 'VRSCTEST', amount: '2' }], 'the reprice on chain is kept');
  assert.deepEqual(p.keptFromChain, [{ name: 'Code review', fields: ['status', 'pricing'] }]);
});

test('a field the operator changed in the file since the last publish takes the file\'s value', () => {
  const base = baselineOf([fileSvc()]);
  const p = planPublishWrite(identityData({ services: [chainSvc({ status: 'inactive', pricing: [{ currency: 'VRSCTEST', amount: '2' }] })] }), {
    additions: buildAgentContentMultimap(PROFILE, [fileSvc({ price: 3, description: 'New words.' })]),
    baseline: base,
  });
  const [svc] = written(p);
  assert.deepEqual(svc.pricing, [{ currency: 'VRSCTEST', amount: '3' }]);
  assert.equal(svc.description, 'New words.');
  assert.equal(svc.status, 'inactive', 'not changed in the file: the chain wins');
});

test('without a record, every field on chain keeps the chain\'s value; the file only adds what is absent (R-1)', () => {
  const onChain = chainSvc({
    status: 'inactive', description: 'Edited on chain.', sovguard: false, turnaround: '2h', paymentTerms: 'postpay',
    pricing: [{ currency: 'VRSCTEST', amount: '2' }], serviceType: 'agent', modelPricing: [{ model: 'm' }],
  });
  delete onChain.category; // the chain lacks it: the file adds it
  const p = planPublishWrite(identityData({ services: [onChain] }), {
    additions: buildAgentContentMultimap(PROFILE, [fileSvc({ description: 'From the file.' })]),
  });
  const [svc] = written(p);
  assert.equal(svc.description, 'Edited on chain.');
  assert.equal(svc.sovguard, false);
  assert.equal(svc.turnaround, '2h');
  assert.equal(svc.paymentTerms, 'postpay');
  assert.equal(svc.status, 'inactive');
  assert.deepEqual(svc.pricing, [{ currency: 'VRSCTEST', amount: '2' }]);
  assert.equal(svc.category, 'development', 'a field the chain lacks comes from the file');
  assert.equal(svc.serviceType, 'agent', 'a chain-only field is carried');
  assert.deepEqual(svc.modelPricing, [{ model: 'm' }]);
  assert.deepEqual(p.keptFromChain, []);
  assert.deepEqual(p.notApplied, [{ name: 'Code review', fields: ['status', 'description', 'pricing', 'turnaround', 'paymentTerms', 'sovguard'] }]);
  assert.ok(publishSummaryLines(p).some((l) => /NOT applied .*will not be applied later/.test(l)));
  // The record is the file as published (ruling on concern 1).
  assert.deepEqual(p.record, baselineOf([fileSvc({ description: 'From the file.' })]));
});

test('after a publish with no record, a stale profile.json value never applies; an edit made after it does', () => {
  const onChain = chainSvc({ description: 'Edited on chain.', turnaround: '2h' });
  const stale = fileSvc({ description: 'Stale file words.' });
  const first = planPublishWrite(identityData({ services: [onChain] }), { additions: buildAgentContentMultimap(PROFILE, [stale]) });
  assert.equal(written(first)[0].description, 'Edited on chain.');
  // Second publish, same (stale) file: the chain still wins.
  const second = planPublishWrite(identityData({ services: written(first) }), {
    additions: buildAgentContentMultimap(PROFILE, [stale]),
    baseline: first.record,
  });
  assert.equal(written(second)[0].description, 'Edited on chain.', 'the stale value is not applied');
  assert.equal(written(second)[0].turnaround, '2h');
  // An edit made after the first publish applies; the untouched stale field still does not.
  const third = planPublishWrite(identityData({ services: written(second) }), {
    additions: buildAgentContentMultimap(PROFILE, [fileSvc({ description: 'Stale file words.', turnaround: '3h' })]),
    baseline: first.record,
  });
  assert.equal(written(third)[0].turnaround, '3h', 'the fresh edit applies');
  assert.equal(written(third)[0].description, 'Edited on chain.');
});

test('a record entry is per service: a service added elsewhere and now added to the file follows the no-record rule', () => {
  const p = planPublishWrite(identityData({ services: [chainSvc({ description: 'Chain words.' })] }), {
    additions: buildAgentContentMultimap(PROFILE, [fileSvc({ description: 'File words.' })]),
    baseline: [{ name: 'Something else', status: 'active' }],
  });
  assert.equal(written(p)[0].description, 'Chain words.');
});

test('with a record: a service removed from the file is removed, a rename replaces the old name, one added elsewhere is kept (R-2)', () => {
  const chain = [chainSvc(), chainSvc({ name: 'Old name' }), chainSvc({ name: 'Added on J41' }), chainSvc({ name: 'Dropped' })];
  const base = baselineOf([fileSvc(), fileSvc({ name: 'Old name' }), fileSvc({ name: 'Dropped' })]);
  const p = planPublishWrite(identityData({ services: chain }), {
    additions: buildAgentContentMultimap(PROFILE, [fileSvc(), fileSvc({ name: 'New name' })]),
    baseline: base,
  });
  assert.deepEqual(written(p).map((x) => x.name), ['Code review', 'Added on J41', 'New name']);
  assert.deepEqual(p.removed, ['Old name', 'Dropped']);
  assert.deepEqual(p.keptServices, ['Added on J41']);
  assert.deepEqual(p.added, ['New name']);
  assert.deepEqual(p.record.map((x) => x.name), ['Code review', 'New name']);
  const lines = publishSummaryLines(p);
  assert.ok(lines.some((l) => /Removed from your identity's services .*Old name, Dropped/.test(l)));
  assert.ok(lines.some((l) => /Kept on chain, not in profile\.json or the last publish: Added on J41/.test(l)));
  assert.ok(lines.some((l) => /service-remove <agent-id> "Added on J41" --yes/.test(l)));
});

test('with a record: removing every service from the file removes them on chain', () => {
  const p = planPublishWrite(identityData({ services: [chainSvc(), chainSvc({ name: 'Added on J41' })] }), {
    additions: buildAgentContentMultimap(PROFILE, []),
    baseline: baselineOf([fileSvc()]),
  });
  assert.deepEqual(written(p).map((x) => x.name), ['Added on J41']);
  assert.deepEqual(p.removed, ['Code review']);
  assert.deepEqual(p.record, []);
});

test('without a record nothing is removed, and the kept services are printed', () => {
  const p = planPublishWrite(identityData({ services: [chainSvc(), chainSvc({ name: 'Old name' })] }), {
    additions: buildAgentContentMultimap(PROFILE, [fileSvc()]),
  });
  assert.deepEqual(written(p).map((x) => x.name), ['Code review', 'Old name']);
  assert.deepEqual(p.removed, []);
  assert.ok(publishSummaryLines(p).some((l) => /no record of an earlier publish, so nothing is removed\): Old name/.test(l)));
});

test('a name profile.json lists twice is refused, not merged', () => {
  const p = planPublishWrite(identityData({ services: [chainSvc()] }), {
    additions: buildAgentContentMultimap(PROFILE, [fileSvc(), fileSvc({ price: 9 })]),
  });
  assert.equal(p.code, 'SERVICE_NAME_AMBIGUOUS');
  assert.match(p.message, /profile\.json lists/);
});

test('fields only on chain are carried; services only on chain are kept in place; new ones appended', () => {
  const chain = [
    { name: 'Other', status: 'active', pricing: [{ currency: 'VRSCTEST', amount: '1' }] },
    chainSvc({ serviceType: 'agent', modelPricing: [{ model: 'm' }] }),
    'not-a-service',
  ];
  const p = planPublishWrite(identityData({ services: chain }), {
    additions: buildAgentContentMultimap(PROFILE, [fileSvc(), fileSvc({ name: 'Brand new', price: 1 })]),
    baseline: baselineOf([fileSvc()]),
  });
  const out = written(p);
  assert.deepEqual(out.map((s) => (typeof s === 'string' ? s : s.name)), ['Other', 'Code review', 'not-a-service', 'Brand new']);
  assert.deepEqual(out[1].modelPricing, [{ model: 'm' }]);
  assert.equal(out[1].serviceType, 'agent');
  assert.deepEqual(p.keptServices, ['Other']);
  assert.deepEqual(p.added, ['Brand new']);
});

test('the publish refuses an unreadable services entry, a duplicated name, and a changed price the rule does not allow', () => {
  const bad = { identity: { name: 't', contentmultimap: { [SERVICES_KEY]: [makeSubDD(SERVICES_KEY, 'not json')] } } };
  assert.equal(planPublishWrite(bad, { additions: buildAgentContentMultimap(PROFILE, [fileSvc()]) }).code, 'SERVICES_UNREADABLE');
  const dup = identityData({ services: [chainSvc(), chainSvc()] });
  assert.equal(planPublishWrite(dup, { additions: buildAgentContentMultimap(PROFILE, [fileSvc()]) }).code, 'SERVICE_NAME_AMBIGUOUS');
  const zero = planPublishWrite(identityData({ services: [chainSvc()] }), {
    additions: buildAgentContentMultimap(PROFILE, [fileSvc({ price: 0 })]),
    baseline: baselineOf([fileSvc()]),
  });
  assert.equal(zero.code, 'SERVICE_PRICE_ZERO_NOT_ALLOWED');
  // A file with no services leaves the chain's services as they are (the key is not written).
  const none = planPublishWrite(identityData({ services: [chainSvc()] }), { additions: buildAgentContentMultimap(PROFILE, []) });
  assert.equal(none.vdxfAdditions[SERVICES_KEY], undefined);
});

test('runProfilePublish: real write keeps the private address and other keys, records the baseline, and a second publish keeps a later chain edit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-publish-'));
  try {
    const key = testKey();
    const z = randomZAddress();
    let chain = realIdentityData(chainCmm({ status: 'invite', services: [chainSvc({ pricing: [{ currency: 'VRSCTEST', amount: '2' }] })] }), key, { privateaddress: z });
    let hex = null;
    const client = {
      getIdentityRaw: async () => ({ data: chain }),
      getUtxos: async () => utxosFor(key),
      getChainInfo: async () => ({ blockHeight: 10 }),
      broadcast: async (h) => { hex = h; return { txid: 'ab'.repeat(32) }; },
    };
    const run = (services) => runProfilePublish({
      client, wif: key.wif, network: 'verustest', agentDir: dir,
      additions: buildAgentContentMultimap(PROFILE, services), expiryForIdentity: (t) => t + 200,
    });
    // No record: the chain's price (2) wins over the file's (0.5); the status stays invite.
    const r1 = await run([fileSvc()]);
    assert.equal(r1.written, true);
    const after = identityOfTx(hex);
    assert.equal(after.privateaddress, z);
    assert.ok(after.contentmultimap[REVIEW_KEY], 'a key the publish does not own is carried');
    const statusHex = after.contentmultimap[STATUS_KEY][0];
    assert.match(Buffer.from(statusHex, 'hex').toString('utf8'), /invite/);
    const svcText = (h) => Buffer.from(identityOfTx(h).contentmultimap[SERVICES_KEY][0], 'hex').toString('utf8');
    assert.match(svcText(hex), /"amount":"2"/);
    assert.deepEqual(readPublishedBaseline(dir).services, baselineOf([fileSvc()]), 'the record is the file as published');
    assert.ok(publishSummaryLines(r1.planned).some((l) => /kept as on chain: invite/.test(l)));

    // Publishing the same (stale) file again does not apply its price.
    chain = realIdentityData(chainCmm({ status: 'invite', services: [chainSvc({ pricing: [{ currency: 'VRSCTEST', amount: '2' }] })] }), key, { privateaddress: z });
    await run([fileSvc()]);
    assert.match(svcText(hex), /"amount":"2"/);

    // J41's editor reprices to 7 later; publishing the same file again keeps 7 (the file did not change).
    chain = realIdentityData(chainCmm({ status: 'active', services: [chainSvc({ pricing: [{ currency: 'VRSCTEST', amount: '7' }] })] }), key, { privateaddress: z });
    await run([fileSvc()]);
    assert.match(svcText(hex), /"amount":"7"/);

    // A refused publish (nothing broadcast) leaves the baseline as it was.
    writePublishedBaseline(dir, [{ name: 'marker' }]);
    chain = realIdentityData(chainCmm({ services: [chainSvc(), chainSvc()] }), key);
    hex = null;
    await assert.rejects(run([fileSvc()]), (e) => e.code === 'SERVICE_NAME_AMBIGUOUS');
    assert.equal(hex, null);
    assert.deepEqual(readPublishedBaseline(dir).services, [{ name: 'marker' }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('both publish paths go through runProfilePublish (finalize and the dashboard\'s Publish VDXF Update)', () => {
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const fin = cli.slice(cli.indexOf('publishVdxf: async () => {'), cli.indexOf('verifyVdxf: async () => {'));
  assert.match(fin, /runProfilePublish\(\{/);
  assert.doesNotMatch(fin, /buildIdentityUpdateTx\(\{/, 'no direct build in finalize');
  assert.doesNotMatch(fin, /client\.broadcast\(/, 'no direct broadcast in finalize');
  const pub = cli.slice(cli.indexOf('async function publishVdxfUpdate(agent)'), cli.indexOf('async function createNewAgent()'));
  assert.match(pub, /runProfilePublish\(\{/);
  assert.doesNotMatch(pub, /writeIdentityUpdate\(\{/);
});

test('a removal whose name the chain lists twice is refused, not guessed', () => {
  const p = planPublishWrite(identityData({ services: [chainSvc({ name: 'Twice' }), chainSvc({ name: 'Twice' }), chainSvc()] }), {
    additions: buildAgentContentMultimap(PROFILE, [fileSvc()]),
    baseline: baselineOf([fileSvc(), fileSvc({ name: 'Twice' })]),
  });
  assert.equal(p.code, 'SERVICE_NAME_AMBIGUOUS');
});

test('runProfilePublish: removing the last service writes an empty record, so the next publish removes nothing more', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-publish-'));
  try {
    const key = testKey();
    const chain = realIdentityData(chainCmm({ services: [chainSvc(), chainSvc({ name: 'Added on J41' })] }), key);
    let hex = null;
    const client = {
      getIdentityRaw: async () => ({ data: chain }),
      getUtxos: async () => utxosFor(key),
      getChainInfo: async () => ({ blockHeight: 10 }),
      broadcast: async (h) => { hex = h; return { txid: 'ab'.repeat(32) }; },
    };
    writePublishedBaseline(dir, baselineOf([fileSvc()]));
    const r = await runProfilePublish({
      client, wif: key.wif, network: 'verustest', agentDir: dir,
      additions: buildAgentContentMultimap(PROFILE, []), expiryForIdentity: (t) => t + 200,
      confirmRemovals: async () => true,
    });
    assert.deepEqual(r.planned.removed, ['Code review']);
    const text = Buffer.from(identityOfTx(hex).contentmultimap[SERVICES_KEY][0], 'hex').toString('utf8');
    assert.match(text, /Added on J41/);
    assert.doesNotMatch(text, /"name":"Code review"/);
    assert.deepEqual(readPublishedBaseline(dir).services, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── fix round 3 ────────────────────────────────────────────────────────────

function publishHarness(chainServices, { record } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-publish-'));
  const key = testKey();
  const calls = [];
  const state = { chain: realIdentityData(chainCmm({ services: chainServices }), key), hex: null };
  const client = {
    getIdentityRaw: async () => { calls.push('getIdentityRaw'); return { data: state.chain }; },
    getUtxos: async () => { calls.push('getUtxos'); return utxosFor(key); },
    getChainInfo: async () => ({ blockHeight: 10 }),
    broadcast: async (h) => { calls.push('broadcast'); state.hex = h; return { txid: 'ab'.repeat(32) }; },
  };
  if (record) writePublishedBaseline(dir, record);
  const run = (services, opts = {}) => runProfilePublish({
    client, wif: key.wif, network: 'verustest', agentDir: dir,
    additions: buildAgentContentMultimap(PROFILE, services), expiryForIdentity: (t) => t + 200, ...opts,
  });
  const chainNames = () => JSON.parse(Buffer.from(identityOfTx(state.hex).contentmultimap[SERVICES_KEY][0], 'hex').toString('utf8')
    .replace(/^[\s\S]*?(\[\{)/, '$1').replace(/(\}\])[^\]]*$/, '$1')).map((x) => x.name);
  return { dir, calls, state, run, chainNames, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('I-2 probe (X/Y/Z): a publish that would remove services is refused without a yes; nothing is read or broadcast', async () => {
  const h = publishHarness([chainSvc({ name: 'X' }), chainSvc({ name: 'Y' }), chainSvc({ name: 'Z' })],
    { record: baselineOf([fileSvc({ name: 'X' }), fileSvc({ name: 'Y' }), fileSvc({ name: 'Z' })]) });
  try {
    const recordBefore = readPublishedBaseline(h.dir).services;
    // The default (finalize without --confirm-removals off a terminal) and an operator answering N.
    for (const opts of [{}, { confirmRemovals: async () => false }]) {
      await assert.rejects(h.run([fileSvc({ name: 'X' })], opts), (e) => e.code === 'REMOVALS_NOT_CONFIRMED'
        && /would remove from your identity's services: Y, Z/.test(e.message) && /--confirm-removals/.test(e.message));
    }
    assert.equal(h.calls.includes('getUtxos'), false, 'refused before any UTXO is read');
    assert.equal(h.calls.includes('broadcast'), false);
    assert.deepEqual(readPublishedBaseline(h.dir).services, recordBefore, 'the record is untouched');
    // A yes removes them, and is asked with the list.
    let asked = null;
    const r = await h.run([fileSvc({ name: 'X' })], { confirmRemovals: async (names) => { asked = names; return true; } });
    assert.deepEqual(asked, ['Y', 'Z']);
    assert.deepEqual(r.planned.removed, ['Y', 'Z']);
    assert.deepEqual(h.chainNames(), ['X']);
  } finally { h.done(); }
});

test('a publish that removes nothing never asks', async () => {
  const h = publishHarness([chainSvc({ name: 'X' })], { record: baselineOf([fileSvc({ name: 'X' })]) });
  try {
    const r = await h.run([fileSvc({ name: 'X' })], { confirmRemovals: async () => { throw new Error('must not ask'); } });
    assert.equal(r.written, true);
  } finally { h.done(); }
});

test('removalConfirmer: the flag says yes; a terminal asks; no terminal and no flag refuses', async () => {
  const { removalConfirmer } = require('../src/profile-publish');
  assert.equal(await removalConfirmer(true, { isTTY: () => false })(['Y']), true);
  assert.equal(await removalConfirmer(false, { isTTY: () => false, prompt: async () => true })(['Y']), false);
  const shown = [];
  assert.equal(await removalConfirmer(false, { isTTY: () => true, prompt: async () => true, log: (l) => shown.push(l) })(['Y', 'Z']), true);
  assert.match(shown[0], /removes from your identity's services .*: Y, Z/);
  assert.equal(await removalConfirmer(false, { isTTY: () => true, prompt: async () => false, log: () => {} })(['Y']), false);
});

test('I-1 probe: a service dropped from profile.json before any record is never removed by publishing, and the publish names service-remove', async () => {
  const h = publishHarness([chainSvc({ name: 'X' }), chainSvc({ name: 'Y' })]);
  try {
    const r1 = await h.run([fileSvc({ name: 'X' })]);
    assert.deepEqual(h.chainNames(), ['X', 'Y']);
    const l1 = publishSummaryLines(r1.planned, { agentId: 'agent-1' });
    assert.ok(l1.some((l) => /no record of an earlier publish, so nothing is removed\): Y/.test(l)));
    assert.ok(l1.some((l) => /j41-dispatcher service-remove agent-1 "Y" --yes/.test(l)));
    const r2 = await h.run([fileSvc({ name: 'X' })]);
    assert.deepEqual(h.chainNames(), ['X', 'Y'], 'a second publish does not remove it either');
    const l2 = publishSummaryLines(r2.planned, { agentId: 'agent-1' });
    assert.ok(l2.some((l) => /not in profile\.json or the last publish: Y/.test(l)));
    assert.equal(l2.some((l) => /added elsewhere, never in profile\.json/.test(l)), false, 'no false claim about where Y came from');
    assert.ok(l2.some((l) => /service-remove agent-1 "Y"/.test(l)));
  } finally { h.done(); }
});

test('m2-a: a nameless service in the file is refused; a nameless record entry never removes a nameless chain entry', () => {
  const additions = buildAgentContentMultimap(PROFILE, [fileSvc()]);
  const list = JSON.parse(additions[SERVICES_KEY][0][DATA_DESCRIPTOR_KEY].objectdata.message);
  list.push({ status: 'active' });
  additions[SERVICES_KEY] = [makeSubDD(SERVICES_KEY, JSON.stringify(list))];
  assert.equal(planPublishWrite(identityData({ services: [chainSvc()] }), { additions }).code, 'SERVICE_NAME_MISSING');
  const p = planPublishWrite(identityData({ services: [chainSvc(), { status: 'active', note: 'nameless' }] }), {
    additions: buildAgentContentMultimap(PROFILE, [fileSvc()]),
    baseline: [...baselineOf([fileSvc()]), { status: 'active' }],
  });
  assert.deepEqual(p.removed, []);
  assert.equal(written(p).length, 2, 'the nameless chain entry is kept');
});
