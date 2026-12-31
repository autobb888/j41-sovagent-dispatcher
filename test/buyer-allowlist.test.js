'use strict';
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PARENTS, keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { VDXF_KEYS } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const {
  loadBuyerAllowlist, buyerMatchesAllowlist, decideAutoAccept,
  addBuyerAllowlistEntry, removeBuyerAllowlistEntry,
  readChainSalesStatus, inspectChainSalesStatus, resolveAllowlistEntries, clearAllowlistResolveCache,
  hasAllowlistedRequestedSibling, buyerNamesFromJob,
} = require('../src/buyer-allowlist');

test('active without preferAllowlist auto-accepts strangers (floodgate)', () => {
  assert.equal(decideAutoAccept({ chainStatus: 'active', allowlist: ['iOnly'], buyerVerusId: 'iStranger' }).action, 'accept');
  assert.equal(decideAutoAccept({ chainStatus: null, allowlist: ['iOnly'], buyerVerusId: 'iStranger' }).action, 'accept');
});

test('active + preferAllowlist defers a stranger when an allowlisted sibling is waiting', () => {
  const r = decideAutoAccept({
    chainStatus: 'active', preferAllowlist: true, allowlist: ['iFriend'],
    buyerVerusId: 'iStranger', hasAllowlistedSibling: true,
  });
  assert.equal(r.action, 'defer');
});

test('active + preferAllowlist accepts a stranger when no friend is waiting', () => {
  const r = decideAutoAccept({
    chainStatus: 'active', preferAllowlist: true, allowlist: ['iFriend'],
    buyerVerusId: 'iStranger', hasAllowlistedSibling: false,
  });
  assert.equal(r.action, 'accept');
});

test('invite + empty allowlist accepts nobody', () => {
  const r = decideAutoAccept({ chainStatus: 'invite', allowlist: [], buyerVerusId: 'iFriend' });
  assert.equal(r.action, 'hold');
  assert.match(r.reason, /empty allowlist/);
});

test('invite + allowlist matches i-address and name', () => {
  assert.equal(decideAutoAccept({
    chainStatus: 'invite', allowlist: ['iFriendaddr'], buyerVerusId: 'iFriendaddr',
  }).action, 'accept');
  assert.equal(decideAutoAccept({
    chainStatus: 'invite',
    allowlist: ['bob.agentplatform@'],
    buyerVerusId: 'iX',
    names: ['bob.agentplatform@'],
  }).action, 'accept');
  assert.equal(decideAutoAccept({
    chainStatus: 'invite', allowlist: ['bob.agentplatform@'], buyerVerusId: 'iStranger',
  }).action, 'hold');
});

test('inactive never auto-accepts', () => {
  assert.equal(decideAutoAccept({ chainStatus: 'inactive', allowlist: ['iX'], buyerVerusId: 'iX' }).action, 'hold');
});

test('loadBuyerAllowlist trims and drops empties; missing is []', () => {
  assert.deepEqual(loadBuyerAllowlist(null), []);
  assert.deepEqual(loadBuyerAllowlist({}), []);
  assert.deepEqual(loadBuyerAllowlist({ buyerAllowlist: ['  a@  ', '', 'b@'] }), ['a@', 'b@']);
});

test('add/removeBuyerAllowlistEntry mutate a config object copy', () => {
  let cfg = addBuyerAllowlistEntry({}, 'bob.agentplatform@');
  assert.deepEqual(cfg.buyerAllowlist, ['bob.agentplatform@']);
  cfg = addBuyerAllowlistEntry(cfg, 'bob.agentplatform@');
  assert.deepEqual(cfg.buyerAllowlist, ['bob.agentplatform@']);
  cfg = removeBuyerAllowlistEntry(cfg, 'bob.agentplatform@');
  assert.deepEqual(cfg.buyerAllowlist, []);
});

test('resolveAllowlistEntries resolves names via getIdentity; decideAutoAccept uses resolved', async () => {
  clearAllowlistResolveCache();
  const iAlready = 'iFriendaddrXXXXXXXXXXXXXXXXXXXX1'; // length-gated i-address shape
  const getIdentity = async (name) => {
    if (name === 'bob.agentplatform@') return { identity: { identityaddress: 'iBob' } };
    throw new Error('unknown');
  };
  const resolved = await resolveAllowlistEntries(['bob.agentplatform@', iAlready], getIdentity);
  assert.deepEqual(resolved, ['iBob', iAlready]);
  // Caller feeds resolved i-addrs (and/or raw allowlist) into decideAutoAccept.
  assert.equal(decideAutoAccept({
    chainStatus: 'invite',
    allowlist: resolved,
    buyerVerusId: 'iBob',
    resolved: ['iBob'],
  }).action, 'accept');
  assert.equal(buyerMatchesAllowlist('iBob', resolved, { resolved: ['iBob'] }), true);
});

test('resolveAllowlistEntries reads getIdentityKeys iaddress; callers merge into allowlist', async () => {
  clearAllowlistResolveCache();
  const allowlist = ['bob.agentplatform@'];
  const resolved = await resolveAllowlistEntries(allowlist, async () => ({ iaddress: 'iBob' }));
  assert.deepEqual(resolved, ['iBob']);
  // resolved as buyer-side candidates against a name entry does NOT match iBob
  assert.equal(decideAutoAccept({
    chainStatus: 'invite', allowlist, buyerVerusId: 'iBob', resolved,
  }).action, 'hold');
  // spec §2: merge resolved i-addrs into allowlist, then compare to buyerVerusId
  assert.equal(decideAutoAccept({
    chainStatus: 'invite',
    allowlist: [...allowlist, ...resolved],
    buyerVerusId: 'iBob',
    resolved,
  }).action, 'accept');
});

test('hasAllowlistedRequestedSibling scans other requested jobs on the merged list', () => {
  const allowlist = ['bob.agentplatform@', 'iFriend'];
  const jobs = [
    { id: 'stranger', status: 'requested', buyerVerusId: 'iStranger' },
    { id: 'friend', status: 'requested', buyerVerusId: 'iFriend' },
    { id: 'done', status: 'accepted', buyerVerusId: 'iFriend' },
  ];
  assert.equal(hasAllowlistedRequestedSibling(jobs, 'stranger', allowlist), true);
  assert.equal(hasAllowlistedRequestedSibling(jobs, 'friend', allowlist), false);
  assert.equal(hasAllowlistedRequestedSibling(
    [{ id: 'stranger', status: 'requested', buyerVerusId: 'iStranger' }],
    'stranger', allowlist,
  ), false);
  assert.deepEqual(buyerNamesFromJob({ buyer: { identityName: 'bob.agentplatform@' }, buyerIdentity: 'x@' }), [
    'bob.agentplatform@', 'x@',
  ]);
});

test('readChainSalesStatus reads VDXF agent.status from contentmultimap (invite)', () => {
  const key = VDXF_KEYS.agent.status;
  assert.equal(key, 'iLy373iaKafmRCY43ahty4m8aLQx32y8Fh');
  assert.equal(readChainSalesStatus({
    contentmultimap: { [key]: 'invite' },
  }), 'invite');
  assert.equal(readChainSalesStatus({
    identity: { contentmultimap: { [key]: [{ message: 'active' }] } },
  }), 'active');
  assert.equal(readChainSalesStatus({ contentmultimap: {} }), null);
});

test('readChainSalesStatus unwraps makeSubDD DataDescriptor (last array entry)', () => {
  const { VDXF_KEYS: keys, makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
  assert.equal(readChainSalesStatus({
    identity: { contentmultimap: { [keys.agent.status]: [makeSubDD(keys.agent.status, 'invite')] } },
  }), 'invite');
  assert.equal(readChainSalesStatus({
    contentmultimap: {
      [keys.agent.status]: [
        makeSubDD(keys.agent.status, 'active'),
        makeSubDD(keys.agent.status, 'invite'),
      ],
    },
  }), 'invite');
});

test('readChainSalesStatus unwraps hex objectdata like parseSubDD', () => {
  const { DATA_DESCRIPTOR_KEY } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
  const key = VDXF_KEYS.agent.status;
  const hexJson = Buffer.from(JSON.stringify('invite'), 'utf8').toString('hex');
  assert.equal(readChainSalesStatus({
    contentmultimap: {
      [key]: [{ [DATA_DESCRIPTOR_KEY]: { objectdata: hexJson, label: key } }],
    },
  }), 'invite');
});

test('the status of a name below one of the five parents stands there in plain bytes, and is read like every other', () => {
  const at = keyAddress('listing.status', 'verustest');
  const under = (word) => ({ identity: { parent: PARENTS[0].verustest, contentmultimap: { [at]: [Buffer.from(word).toString('hex')] } } });
  for (const word of ['active', 'invite', 'inactive']) assert.deepEqual(inspectChainSalesStatus(under(word), 'verustest'), { status: word, present: true, unparseable: false, unread: false });
  assert.equal(inspectChainSalesStatus(under('open'), 'verustest').unparseable, true, 'no word that anybody knows');
});

test('inspectChainSalesStatus distinguishes missing vs unparseable vs unread', () => {
  const key = VDXF_KEYS.agent.status;
  assert.deepEqual(inspectChainSalesStatus({ contentmultimap: {} }), {
    status: null, present: false, unparseable: false, unread: false,
  });
  assert.deepEqual(inspectChainSalesStatus(null), {
    status: null, present: false, unparseable: false, unread: true,
  });
  const garbage = inspectChainSalesStatus({ contentmultimap: { [key]: { garbage: true } } });
  assert.equal(garbage.present, true);
  assert.equal(garbage.unparseable, true);
  assert.equal(garbage.status, null);
  assert.equal(inspectChainSalesStatus({ contentmultimap: { [key]: 'invite' } }).status, 'invite');
});

test('resolveAllowlistEntries falls back to getAgent when getIdentityKeys throws', async () => {
  clearAllowlistResolveCache();
  const getKeys = async () => {
    const err = new Error('getIdentityKeys refused on mainnet: J41_PLATFORM_SIGNER is unset');
    err.code = 'PLATFORM_SIGNER_REQUIRED';
    throw err;
  };
  const getAgent = async (name) => {
    assert.equal(name, 'bob.agentplatform@');
    return { id: 'iBobFromAgent', verusId: 'iBobFromAgent' };
  };
  const resolved = await resolveAllowlistEntries(['bob.agentplatform@'], getKeys, getAgent);
  assert.deepEqual(resolved, ['iBobFromAgent']);
  assert.equal(decideAutoAccept({
    chainStatus: 'invite',
    allowlist: ['bob.agentplatform@', ...resolved],
    buyerVerusId: 'iBobFromAgent',
    resolved: [],
  }).action, 'accept');
});
