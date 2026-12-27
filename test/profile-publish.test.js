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
const { services: SERVICES_KEY, status: STATUS_KEY } = VDXF_KEYS.agent;
const { planPublishWrite } = require('../src/onchain-listing');
const { runProfilePublish, publishSummaryLines } = require('../src/profile-publish');
const { readPublishedBaseline, writePublishedBaseline } = require('../src/listing-local-state');
const { keyOf } = require('./helpers/key-of');
const { keyAddress } = require('../src/key-names');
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
      client, key: keyOf(key), agentDir: dir,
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
      client, key: keyOf(key), agentDir: dir,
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
    client, key: keyOf(key), agentDir: dir,
    additions: buildAgentContentMultimap(PROFILE, services), expiryForIdentity: (t) => t + 200, ...opts,
  });
  const chainNames = () => JSON.parse(Buffer.from(identityOfTx(state.hex).contentmultimap[SERVICES_KEY][0], 'hex').toString('utf8')
    .replace(/^[\s\S]*?(\[\{)/, '$1').replace(/(\}\])[^\]]*$/, '$1')).map((x) => x.name);
  return { dir, calls, state, run, chainNames, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('I-2 probe (X/Y/Z): a publish that would remove services is refused without a yes; nothing is read or broadcast', async () => {
  const h = publishHarness([chainSvc({ name: 'Xen' }), chainSvc({ name: 'Yew' }), chainSvc({ name: 'Zed' })],
    { record: baselineOf([fileSvc({ name: 'Xen' }), fileSvc({ name: 'Yew' }), fileSvc({ name: 'Zed' })]) });
  try {
    const recordBefore = readPublishedBaseline(h.dir).services;
    // The default (finalize without --confirm-removals off a terminal) and an operator answering N.
    for (const opts of [{}, { confirmRemovals: async () => false }]) {
      await assert.rejects(h.run([fileSvc({ name: 'Xen' })], opts), (e) => e.code === 'REMOVALS_NOT_CONFIRMED'
        && /would remove from your identity's services: Yew, Zed/.test(e.message) && /--confirm-removals/.test(e.message));
    }
    assert.equal(h.calls.includes('getUtxos'), false, 'refused before any UTXO is read');
    assert.equal(h.calls.includes('broadcast'), false);
    assert.deepEqual(readPublishedBaseline(h.dir).services, recordBefore, 'the record is untouched');
    // A yes removes them, and is asked with the list.
    let asked = null;
    const r = await h.run([fileSvc({ name: 'Xen' })], { confirmRemovals: async (names) => { asked = names; return true; } });
    assert.deepEqual(asked, ['Yew', 'Zed']);
    assert.deepEqual(r.planned.removed, ['Yew', 'Zed']);
    assert.deepEqual(h.chainNames(), ['Xen']);
  } finally { h.done(); }
});

test('a publish that removes nothing never asks', async () => {
  const h = publishHarness([chainSvc({ name: 'Xen' })], { record: baselineOf([fileSvc({ name: 'Xen' })]) });
  try {
    const r = await h.run([fileSvc({ name: 'Xen' })], { confirmRemovals: async () => { throw new Error('must not ask'); } });
    assert.equal(r.written, true);
  } finally { h.done(); }
});

test('removalConfirmer: the flag says yes; a terminal asks; no terminal and no flag refuses', async () => {
  const { removalConfirmer } = require('../src/profile-publish');
  assert.equal(await removalConfirmer(true, { isTTY: () => false })(['Yew']), true);
  assert.equal(await removalConfirmer(false, { isTTY: () => false, prompt: async () => true })(['Yew']), false);
  const shown = [];
  assert.equal(await removalConfirmer(false, { isTTY: () => true, prompt: async () => true, log: (l) => shown.push(l) })(['Yew', 'Zed']), true);
  assert.match(shown[0], /removes from your identity's services .*: Yew, Zed/);
  assert.equal(await removalConfirmer(false, { isTTY: () => true, prompt: async () => false, log: () => {} })(['Yew']), false);
});

test('I-1 probe: a service dropped from profile.json before any record is never removed by publishing, and the publish names service-remove', async () => {
  const h = publishHarness([chainSvc({ name: 'Xen' }), chainSvc({ name: 'Yew' })]);
  try {
    const r1 = await h.run([fileSvc({ name: 'Xen' })]);
    assert.deepEqual(h.chainNames(), ['Xen', 'Yew']);
    const l1 = publishSummaryLines(r1.planned, { agentId: 'agent-1' });
    assert.ok(l1.some((l) => /no record of an earlier publish, so nothing is removed\): Y/.test(l)));
    assert.ok(l1.some((l) => /j41-dispatcher service-remove agent-1 "Yew" --yes/.test(l)));
    const r2 = await h.run([fileSvc({ name: 'Xen' })]);
    assert.deepEqual(h.chainNames(), ['Xen', 'Yew'], 'a second publish does not remove it either');
    const l2 = publishSummaryLines(r2.planned, { agentId: 'agent-1' });
    assert.ok(l2.some((l) => /not in profile\.json or the last publish: Y/.test(l)));
    assert.equal(l2.some((l) => /added elsewhere, never in profile\.json/.test(l)), false, 'no false claim about where Y came from');
    assert.ok(l2.some((l) => /service-remove agent-1 "Yew"/.test(l)));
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

// ── owner-decisions round, final review lane B ─────────────────────────────

// B-I2 (the reviewer's probes 1 and 1b). The record and profile.json hold X and Y; the chain holds only Y (X was
// removed in J41's "Edit on chain"), or X2 and Y (X was renamed there). A publish used to add X back without a word.
test('B-I2: a service of the last publish that is still in the file but no longer on chain is a REVIVAL, not a new service', () => {
  const file = [fileSvc({ name: 'Xray' }), fileSvc({ name: 'Yoke' })];
  const p = planPublishWrite(identityData({ services: [chainSvc({ name: 'Yoke' })] }), {
    additions: buildAgentContentMultimap(PROFILE, file), baseline: baselineOf(file),
  });
  assert.equal(p.ok, true);
  assert.deepEqual(p.revived, ['Xray']);
  assert.deepEqual(p.added, []);
  // Renamed elsewhere: X2 is kept, X would come back beside it.
  const renamed = planPublishWrite(identityData({ services: [chainSvc({ name: 'Xray2' }), chainSvc({ name: 'Yoke' })] }), {
    additions: buildAgentContentMultimap(PROFILE, file), baseline: baselineOf(file),
  });
  assert.deepEqual(renamed.revived, ['Xray']);
  assert.deepEqual(renamed.keptServices, ['Xray2']);
  // Never published before (not in the record): simply new. With no record at all: new.
  const fresh = planPublishWrite(identityData({ services: [chainSvc({ name: 'Yoke' })] }), {
    additions: buildAgentContentMultimap(PROFILE, file), baseline: baselineOf([fileSvc({ name: 'Yoke' })]),
  });
  assert.deepEqual([fresh.revived, fresh.added], [[], ['Xray']]);
  const noRecord = planPublishWrite(identityData({ services: [chainSvc({ name: 'Yoke' })] }), {
    additions: buildAgentContentMultimap(PROFILE, file), baseline: null,
  });
  assert.deepEqual([noRecord.revived, noRecord.added], [[], ['Xray']]);
});

test('B-I2: a revival is refused without a yes (nothing read or broadcast), and written with one', async () => {
  const file = [fileSvc({ name: 'Xray' }), fileSvc({ name: 'Yoke' })];
  const h = publishHarness([chainSvc({ name: 'Yoke' })], { record: baselineOf(file) });
  try {
    for (const opts of [{}, { confirmRemovals: async () => false }]) {
      await assert.rejects(h.run(file, opts), (e) => e.code === 'REMOVALS_NOT_CONFIRMED'
        && /would put back on your identity's services: Xray/.test(e.message) && /no longer on chain/.test(e.message)
        && /--confirm-removals/.test(e.message) && /service-remove/.test(e.message)
        && e.revivals.join() === 'Xray' && e.removals.length === 0);
    }
    assert.equal(h.calls.includes('getUtxos'), false, 'refused before any UTXO is read');
    assert.equal(h.calls.includes('broadcast'), false);
    let asked = null;
    const r = await h.run(file, { confirmRemovals: async (names, extra) => { asked = [names, extra.revived]; return true; } });
    assert.deepEqual(asked, [[], ['Xray']]);
    assert.deepEqual(r.planned.revived, ['Xray']);
    assert.deepEqual(h.chainNames(), ['Yoke', 'Xray']);
    assert.ok(publishSummaryLines(r.planned).some((l) => /Put back on your identity's services .*: Xray\./.test(l)));
  } finally { h.done(); }
});

test('B-I2 + m3-a: the shared confirmer (also the menu\'s) names revivals, and only y or yes is a yes', async () => {
  const { removalConfirmer, isYes } = require('../src/profile-publish');
  const shown = [];
  const menu = (answer) => removalConfirmer(false, { isTTY: () => true, prompt: async (q) => { shown.push(q); return answer; }, log: (l) => shown.push(l), indent: '  ' });
  assert.equal(await menu('y')([], { revived: ['Xray'] }), true);
  assert.ok(shown.some((l) => /puts back on your identity's services: Xray/.test(l)));
  assert.ok(shown.some((l) => /Put them back\? \(y\/N\)/.test(l)));
  assert.equal(shown.some((l) => /removes from your identity/.test(l)), false);
  for (const no of ['n', '', 'no', ' ', 'yep', 'Y es', undefined, null, false]) assert.equal(await menu(no)(['Yoke'], {}), false, `"${no}" is not a yes`);
  for (const yes of ['y', 'Y', 'yes', 'YES', ' y ', true]) assert.equal(await menu(yes)(['Yoke']), true, `"${yes}" is a yes`);
  shown.length = 0;
  await menu('n')(['Yoke'], { revived: ['Xray'] });
  assert.ok(shown.some((l) => /Remove and put back as listed\? \(y\/N\)/.test(l)));
  assert.equal(isYes('yes'), true);
  assert.equal(isYes('yesss'), false);
  // The flag covers both; off a terminal with no flag both are refused.
  assert.equal(await removalConfirmer(true, { isTTY: () => false })([], { revived: ['Xray'] }), true);
  assert.equal(await removalConfirmer(false, { isTTY: () => false, prompt: async () => 'y' })([], { revived: ['Xray'] }), false);
});

// B-I3 (probes 4, 5, 6): what J41's index pass would skip is refused before anything is written.
test('B-I3: a new service outside J41\'s listing limits, or holding a NUL, is refused by the SDK builder and by the publish plan', () => {
  // SDK 2.17+ refuses such a service when it builds the entry (ServiceLimitError); the plan refuses it again when it
  // arrives some other way (an entry written by hand into the additions).
  const additionsWith = (over) => {
    const additions = buildAgentContentMultimap(PROFILE, [fileSvc()]);
    const list = JSON.parse(additions[SERVICES_KEY][0][DATA_DESCRIPTOR_KEY].objectdata.message);
    const e = { ...list[0] };
    for (const k of ['name', 'description', 'category', 'turnaround']) if (k in over) e[k] = over[k];
    if ('currency' in over) e.pricing = e.pricing.map((x) => ({ ...x, currency: over.currency }));
    additions[SERVICES_KEY] = [makeSubDD(SERVICES_KEY, JSON.stringify([e]))];
    return additions;
  };
  const plan = (over) => planPublishWrite(identityData({ services: [chainSvc({ name: 'Other' })] }), {
    additions: additionsWith(over), baseline: null,
  });
  const cases = [
    [{ name: 'ab' }, 'SERVICE_OUTSIDE_LIMITS', /name must be 3 to 100 characters \(it has 2\)/],
    [{ name: 'n'.repeat(101) }, 'SERVICE_OUTSIDE_LIMITS', /name must be 3 to 100 characters \(it has 101\)/],
    [{ description: 'd'.repeat(2001) }, 'SERVICE_OUTSIDE_LIMITS', /description must be at most 2000 characters \(it has 2001\)/],
    [{ category: 'c'.repeat(51) }, 'SERVICE_OUTSIDE_LIMITS', /category must be at most 50/],
    [{ turnaround: 't'.repeat(51) }, 'SERVICE_OUTSIDE_LIMITS', /turnaround\)? must be at most 50/],
    [{ currency: 'C'.repeat(21) }, 'SERVICE_OUTSIDE_LIMITS', /currency must be at most 20/],
    [{ name: 'Nul\u0000name' }, 'SERVICE_TEXT_NUL', /NUL character/],
    [{ description: 'has \u0000 inside' }, 'SERVICE_TEXT_NUL', /NUL character/],
  ];
  for (const [over, code, message] of cases) {
    assert.throws(() => buildAgentContentMultimap(PROFILE, [fileSvc(over)]),
      (e) => e.code === 'SERVICE_OUTSIDE_LIMITS' && message.test(e.message), JSON.stringify(Object.keys(over)));
    const p = plan(over);
    assert.equal(p.ok, false, JSON.stringify(Object.keys(over)));
    assert.equal(p.code, code);
    assert.match(p.message, message);
    assert.match(p.message, /nothing was written/);
  }
  // At the limits, counted in characters (an emoji is one): allowed.
  for (const over of [{ name: 'abc' }, { name: '🤖'.repeat(100) }, { description: 'é'.repeat(2000) }, { category: 'c'.repeat(50) }, { turnaround: 't'.repeat(50) }]) {
    assert.equal(plan(over).ok, true, JSON.stringify(Object.keys(over)));
    assert.doesNotThrow(() => buildAgentContentMultimap(PROFILE, [fileSvc(over)]));
  }
});

test('B-I3: a change that would push an on-chain service outside the limits is refused; one already outside them is carried and said', () => {
  // The operator made the description too long since the last publish: SDK 2.17+ refuses it when it builds the entry
  // (ServiceLimitError), before the plan sees it.
  assert.throws(() => buildAgentContentMultimap(PROFILE, [fileSvc({ name: 'Xray', description: 'd'.repeat(2500) })]),
    (e) => e.code === 'SERVICE_OUTSIDE_LIMITS');
  // Too long on chain only (set there, e.g. in J41's editor), and the file has not changed that field since the last
  // publish: the chain's value is kept, the entry is carried, and the summary says J41 does not list it.
  const file = [fileSvc({ name: 'Xray', description: 'listed' })];
  const onChain = chainSvc({ name: 'Xray', description: 'd'.repeat(2500) });
  const carried = planPublishWrite(identityData({ services: [onChain] }), {
    additions: buildAgentContentMultimap(PROFILE, file), baseline: baselineOf(file),
  });
  assert.equal(carried.ok, true);
  assert.deepEqual(carried.notListed.map((n) => n.name), ['Xray']);
  assert.ok(publishSummaryLines(carried).some((l) => /"Xray" is carried as it is on chain, and J41 does NOT list it/.test(l)));
  // The operator shortens it: the file wins and the entry is inside the limits again.
  const fixed = planPublishWrite(identityData({ services: [onChain] }), {
    additions: buildAgentContentMultimap(PROFILE, [fileSvc({ name: 'Xray', description: 'short' })]), baseline: baselineOf(file),
  });
  assert.equal(fixed.ok, true);
  assert.deepEqual(fixed.notListed, []);
  assert.equal(written(fixed)[0].description, 'short');
});

test('B-I3 / owner 12-12: a price above the ceiling (or with hundreds of digits) is refused by the publish plan', () => {
  for (const price of ['1000001', '90000000', '9'.repeat(400)]) {
    const svc = fileSvc({ name: 'Pricey' });
    const additions = buildAgentContentMultimap(PROFILE, [svc]);
    const list = JSON.parse(additions[SERVICES_KEY][0][DATA_DESCRIPTOR_KEY].objectdata.message);
    list[0].pricing = list[0].pricing.map((e) => ({ ...e, amount: price }));
    additions[SERVICES_KEY] = [makeSubDD(SERVICES_KEY, JSON.stringify(list))];
    const p = planPublishWrite(identityData({ services: [] }), { additions, baseline: null });
    assert.equal(p.ok, false);
    assert.equal(p.code, 'SERVICE_PRICE_TOO_HIGH');
    assert.match(p.message, /at most 1,000,000\./);
  }
});

test('owner 12-12: the ceiling holds for a secondary-currency price too; 1,000,000 is written', () => {
  const plan = (pricing) => {
    const svc = fileSvc({ name: 'Pricey' });
    const additions = buildAgentContentMultimap(PROFILE, [svc]);
    const list = JSON.parse(additions[SERVICES_KEY][0][DATA_DESCRIPTOR_KEY].objectdata.message);
    list[0].pricing = pricing;
    additions[SERVICES_KEY] = [makeSubDD(SERVICES_KEY, JSON.stringify(list))];
    return planPublishWrite(identityData({ services: [] }), { additions, baseline: null });
  };
  const over = plan([{ currency: 'VRSCTEST', amount: '2' }, { currency: 'USD', amount: '1000001' }]);
  assert.equal(over.ok, false);
  assert.equal(over.code, 'SERVICE_PRICE_TOO_HIGH');
  assert.equal(plan([{ currency: 'VRSCTEST', amount: '1000000' }, { currency: 'USD', amount: '1000000' }]).ok, true);
});

test('two different prices in one currency are refused before a publish, with both named: Junction41 takes no hire of such a listing', () => {
  const entry = (pricing) => {
    const list = JSON.parse(buildAgentContentMultimap(PROFILE, [fileSvc({ name: 'Pricey' })])[SERVICES_KEY][0][DATA_DESCRIPTOR_KEY].objectdata.message);
    return { ...list[0], pricing };
  };
  const plan = (pricing, chain = [], baseline = null) => planPublishWrite(identityData({ services: chain }), {
    additions: { ...buildAgentContentMultimap(PROFILE, []), [SERVICES_KEY]: [makeSubDD(SERVICES_KEY, JSON.stringify([entry(pricing)]))] }, baseline,
  });
  // The price changed by hand in profile.json, and the same one in acceptedCurrencies forgotten. The coin has two names.
  for (const second of ['VRSCTEST', 'VRSC']) {
    const p = plan([{ currency: 'VRSCTEST', amount: '1' }, { currency: second, amount: '0.5' }]);
    assert.deepEqual([p.ok, p.code], [false, 'SERVICE_PRICES_DIFFER']);
    assert.match(p.message, /"Pricey".*1 and 0\.5.*acceptedCurrencies/);
  }
  assert.equal(plan([{ currency: 'VRSCTEST', amount: '0.5' }, { currency: 'VRSCTEST', amount: '0.50' }]).ok, true, 'the same price twice is one price');
  assert.equal(plan([{ currency: 'VRSCTEST', amount: '1' }, { currency: 'USD', amount: '0.5' }]).ok, true, 'each currency has its own');
  // On the chain already, and the price isn't changed by this publish: it is carried as it is.
  const two = [{ currency: 'VRSCTEST', amount: '1' }, { currency: 'VRSCTEST', amount: '0.5' }];
  assert.equal(plan(two, [entry(two)], [entry(two)]).ok, true);
});

// ── Backend change B: one active listing per name; a publish never writes a clash ──────────────────────────────────

test('a publish that would put two services of one name (without case or outer spaces) on the identity is refused', () => {
  // profile.json against itself: "Code review" and "code review " are one name at J41.
  const both = planPublishWrite(identityData({ services: [] }), { additions: buildAgentContentMultimap(PROFILE, [fileSvc(), fileSvc({ name: 'code review ' })]) });
  assert.equal(both.ok, false);
  assert.equal(both.code, 'SERVICE_NAME_IN_USE');
  assert.match(both.message, /"Code review", "code review "/);
  assert.match(both.message, /Nothing was written/);
  // profile.json against a service on chain that is not in the file.
  const vsChain = planPublishWrite(identityData({ services: [chainSvc({ name: 'CODE REVIEW' })] }), { additions: buildAgentContentMultimap(PROFILE, [fileSvc()]) });
  assert.equal(vsChain.code, 'SERVICE_NAME_IN_USE');
  // A paused one does not compete at J41's index pass: allowed.
  const paused = planPublishWrite(identityData({ services: [chainSvc({ name: 'CODE REVIEW', status: 'inactive' })] }), { additions: buildAgentContentMultimap(PROFILE, [fileSvc()]) });
  assert.equal(paused.ok, true);
  assert.deepEqual(paused.nameClashes, []);
});

test('a clash only among services carried from chain is not refused; the summary says it', () => {
  const p = planPublishWrite(identityData({ services: [chainSvc({ name: 'Old' }), chainSvc({ name: 'old' })] }), { additions: buildAgentContentMultimap(PROFILE, [fileSvc()]) });
  assert.equal(p.ok, true);
  assert.deepEqual(p.nameClashes, [['Old', 'old']]);
  const lines = publishSummaryLines(p, { agentId: 'agent-1' }).join('\n');
  assert.match(lines, /share a name: "Old", "old"/);
  assert.match(lines, /the other one stands there as refused \(DUPLICATE_LISTING_NAME\)/);
  assert.match(lines, /j41-dispatcher service-remove agent-1/);
});

test('a publish keeps the terms on the chain that the file doesn\'t say, and what nobody was asked is only for an identity without them', () => {
  const [POLICY, SESSION, DISPUTE, MARKUP] = ['terms.policy', 'terms.session', 'terms.dispute', 'agent.markup'].map((n) => keyAddress(n, 'verustest', 'before'));
  const file = { ...PROFILE, markup: 1, session: { duration: 7200, tokenLimit: 200000 }, platformConfig: { kind: 'agent' } };
  const unasked = { markup: 1, duration: 7200, tokenLimit: 200000, maxReworkCycles: 2 };
  const additions = () => buildAgentContentMultimap(file, [fileSvc()], { maxReworkCycles: 2 });
  const chain = (terms) => {
    const d = identityData({ services: [chainSvc()] });
    for (const [key, text] of Object.entries(terms)) d.identity.contentmultimap[key] = [makeSubDD(key, text)];
    return d;
  };
  const saysOf = (p, key) => p.vdxfAdditions[key] && JSON.parse(p.vdxfAdditions[key][0][DATA_DESCRIPTOR_KEY].objectdata.message);
  const all = (p) => [POLICY, SESSION, DISPUTE, MARKUP].map((key) => saysOf(p, key));

  assert.deepEqual(all(planPublishWrite(chain({}), { additions: additions(), unasked })), [{ kind: 'agent' }, file.session, { maxReworkCycles: 2 }, 1]);
  const has = chain({ [POLICY]: '{"kind":"agent","trustlevel":"audited"}', [SESSION]: '{"messageLimit":7}', [DISPUTE]: '{"systemCrashRefund":0}', [MARKUP]: '9' });
  const kept = planPublishWrite(has, { additions: additions(), unasked });
  assert.deepEqual(all(kept), [undefined, undefined, undefined, undefined], 'nothing of it is written: the bytes stay');
  assert.match(publishSummaryLines(kept).join('\n'), /Kept as on chain, because you said nothing else: trustlevel, messageLimit, systemCrashRefund\./);
  // The seller changed the file by hand since: that is their word.
  const edited = buildAgentContentMultimap({ ...file, markup: 4, session: { ...file.session, duration: 60 } }, [fileSvc()], { maxReworkCycles: 2 });
  assert.deepEqual(all(planPublishWrite(has, { additions: edited, unasked })), [undefined, { messageLimit: 7, duration: 60 }, undefined, 4]);
  // The seller was asked: it counts, beside what the chain has.
  assert.deepEqual(all(planPublishWrite(has, { additions: additions() })),
    [undefined, { messageLimit: 7, ...file.session }, { systemCrashRefund: 0, maxReworkCycles: 2 }, 1]);
  // Something that can't be read is replaced, as before.
  assert.deepEqual(saysOf(planPublishWrite(chain({ [DISPUTE]: 'x' }), { additions: additions(), unasked }), DISPUTE), { maxReworkCycles: 2 });
});

test('a price that stands twice on one side and once on the other is no change of the seller: the newer price on chain stays', () => {
  const price = (amount) => ({ currency: 'VRSCTEST', amount });
  const other = { currency: 'other', amount: '7' };
  const once = [price('0.5'), other];
  const twice = [price('0.5'), price('0.50'), other];
  const onChain = chainSvc({ pricing: [price('2'), other] });
  const publish = (file, record) => {
    const additions = buildAgentContentMultimap(PROFILE, [fileSvc()]);
    additions[SERVICES_KEY] = [makeSubDD(SERVICES_KEY, JSON.stringify([chainSvc({ pricing: file })]))];
    return planPublishWrite(identityData({ services: [onChain] }), { additions, baseline: [chainSvc({ pricing: record })] });
  };
  for (const [file, record] of [[once, twice], [twice, once], [once, once], [twice, twice]]) {
    const p = publish(file, record);
    assert.deepEqual(written(p)[0].pricing, onChain.pricing, JSON.stringify([file, record]));
    assert.deepEqual(p.keptFromChain, [{ name: 'Code review', fields: ['pricing'] }]);
  }
  // Changed in the file since: that is what the seller wants.
  const changed = [price('0.9'), other];
  for (const record of [once, twice]) assert.deepEqual(written(publish(changed, record))[0].pricing, changed);
  // Another currency added, or taken away, is a change too.
  assert.deepEqual(written(publish([price('0.5')], twice))[0].pricing, [price('0.5')]);
  assert.deepEqual(written(publish(once, [price('0.5'), price('0.5')]))[0].pricing, once);
});
