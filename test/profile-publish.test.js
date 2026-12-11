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

test('without a record of the last publish, status and pricing keep the chain\'s; the file wins for the rest', () => {
  const p = planPublishWrite(identityData({ services: [chainSvc({ status: 'inactive', description: 'Old.', pricing: [{ currency: 'VRSCTEST', amount: '2' }] })] }), {
    additions: buildAgentContentMultimap(PROFILE, [fileSvc({ description: 'From the file.' })]),
  });
  const [svc] = written(p);
  assert.equal(svc.status, 'inactive');
  assert.deepEqual(svc.pricing, [{ currency: 'VRSCTEST', amount: '2' }]);
  assert.equal(svc.description, 'From the file.');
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
    // No baseline: the chain's price (2) wins over the file's (0.5); the status stays invite.
    const r1 = await run([fileSvc()]);
    assert.equal(r1.written, true);
    const after = identityOfTx(hex);
    assert.equal(after.privateaddress, z);
    assert.ok(after.contentmultimap[REVIEW_KEY], 'a key the publish does not own is carried');
    const statusHex = after.contentmultimap[STATUS_KEY][0];
    assert.match(Buffer.from(statusHex, 'hex').toString('utf8'), /invite/);
    assert.match(Buffer.from(after.contentmultimap[SERVICES_KEY][0], 'hex').toString('utf8'), /"amount":"2"/);
    assert.deepEqual(readPublishedBaseline(dir).services, baselineOf([fileSvc()]), 'the baseline is the file as published');
    assert.ok(publishSummaryLines(r1.planned).some((l) => /kept as on chain: invite/.test(l)));

    // J41's editor reprices to 7 later; publishing the same file again keeps 7 (the file did not change).
    chain = realIdentityData(chainCmm({ status: 'active', services: [chainSvc({ pricing: [{ currency: 'VRSCTEST', amount: '7' }] })] }), key, { privateaddress: z });
    await run([fileSvc()]);
    assert.match(Buffer.from(identityOfTx(hex).contentmultimap[SERVICES_KEY][0], 'hex').toString('utf8'), /"amount":"7"/);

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
