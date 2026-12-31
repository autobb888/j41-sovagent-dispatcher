'use strict';
/** The five kinds, the parent of each, and what a name says of itself. */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  parseListingKind,
  sellsCatalog,
  leafFromIdentity,
  kindFromIdentityName,
  listingIdPrefix,
  listingsCollide,
  parentOfKind,
  resolveListingKind,
  labourServicesAllowed,
  labourServicesOrEmpty,
  assertApiSetupKind,
  LISTING_KINDS,
} = require('../src/listing-kind.js');

const CLI = require('./helpers/cli-source').cliSource();
const DASH = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard.js'), 'utf8');

test('parseListingKind accepts agent, compute, data, model', () => {
  assert.equal(parseListingKind('agent'), 'agent');
  assert.equal(parseListingKind('compute'), 'compute');
  assert.equal(parseListingKind('data'), 'data');
  assert.equal(parseListingKind('model'), 'model');
  assert.equal(parseListingKind('sovcompute'), null);
});

test('a name says its kind by its parent, and that goes before what was noted; below agentplatform@ what was noted counts', () => {
  assert.deepEqual(['old.agentplatform@', 'a.sovagent@', 'gpu1.sovcompute@', 'corpus.sovdata@', 'kimi.sovmodel@', 'pdf.sovskill@', 'bob@', null].map(kindFromIdentityName), ['agent', 'agent', 'compute', 'data', 'model', 'skill', null, null]);
  assert.deepEqual(LISTING_KINDS.map(parentOfKind), ['sovagent@', 'sovcompute@', 'sovdata@', 'sovmodel@', 'sovskill@']);
  assert.equal(parentOfKind('general'), null);
  assert.equal(resolveListingKind('agent', 'corpus.sovdata@'), 'data');
  assert.equal(resolveListingKind('data', 'corpus.agentplatform@'), 'data');
  assert.equal(leafFromIdentity('kimi.agentplatform@'), 'kimi');
});

test('two names are the same only as whole names; where one isn\'t known whole, the first part stops it', () => {
  const taken = (other, name, whole, kind) => listingsCollide(other, { name, whole, kind });
  assert.equal(taken({ identity: 'alice.agentplatform@' }, 'alice', 'alice.agentplatform@', 'model'), true);
  assert.equal(taken({ identity: 'alice.agentplatform@' }, 'bob', 'bob.agentplatform@', 'model'), false);
  assert.equal(taken({ identity: 'alice.sovagent@' }, 'alice', 'alice.sovdata@', 'data'), false, 'two sellers of one person');
  assert.equal(taken({ identity: 'alice.sovagent@', kind: 'agent' }, 'alice', 'alice.agentplatform@', 'agent'), false, 'the same kind, and still two names');
  assert.equal(taken({ identity: 'alice.sovdata@' }, 'Alice', 'alice.sovdata@', 'data'), true);
  assert.equal(taken({ identity: 'alice.agentplatform@' }, 'alice', null, 'agent'), true, 'Junction41 doesn\'t say what it would make');
  assert.equal(taken({ pendingName: 'alice', kind: 'agent' }, 'alice', 'alice.sovagent@', 'agent'), true);
  assert.equal(taken({ pendingName: 'alice', kind: 'agent' }, 'alice', 'alice.sovdata@', 'data'), false);
  assert.equal(taken({ registeringAs: 'alice.sovdata@', pendingName: 'alice', kind: 'data' }, 'alice', 'alice.sovdata@', 'data'), true);
  assert.equal(taken({}, 'alice', 'alice.sovdata@', 'data'), false);
});

test('local listing id prefix follows kind including model', () => {
  assert.equal(listingIdPrefix('model'), 'model');
});

test('LISTING_KINDS has all five, and a skill is sold out of a catalog like data', () => {
  assert.deepEqual([...LISTING_KINDS], ['agent', 'compute', 'data', 'model', 'skill']);
  assert.deepEqual(LISTING_KINDS.filter(sellsCatalog), ['data', 'skill']);
  assert.equal(labourServicesAllowed('skill'), false);
});

test('register and setup CLI accept --kind', () => {
  assert.match(CLI, /\.option\('--kind <kind>'/);
  assert.equal(CLI.match(/registerIdentity\(\{[^\n]*\n?[^\n]*name: identityName, shown, kind,/g).length, 2);
  assert.match(CLI, /--kind must be \$\{KINDS_IN_WORDS\}/);
});

test('CLI hire exists so the dispatcher is not seller-only', () => {
  assert.match(CLI, /\.command\('hire <buyer-agent-id> <seller>'\)/);
  assert.match(CLI, /assertHireAllowed/);
});

test('TUI signup offers each kind with the ending that Junction41 says for its names', () => {
  assert.match(DASH, /What are you listing/);
  assert.match(DASH, /kindLines\(kinds, parents\)/);
  assert.equal(/coming soon/i.test(DASH), false);
  assert.match(DASH, /--kind/);
});

test('labour registerService is kind=agent only', () => {
  assert.equal(labourServicesAllowed('agent'), true);
  assert.equal(labourServicesAllowed('data'), false);
  assert.equal(labourServicesAllowed('model'), false);
  assert.equal(labourServicesAllowed('compute'), false);
  assert.deepEqual(labourServicesOrEmpty('data', 'apples.agentplatform@', [{ name: 'labour' }]), []);
  assert.deepEqual(labourServicesOrEmpty('agent', 'alice.agentplatform@', [{ name: 'labour' }]), [{ name: 'labour' }]);
});

test('assertApiSetupKind refuses kind=data', () => {
  assert.throws(
    () => assertApiSetupKind({ kind: 'data', identity: 'apples.agentplatform@' }),
    (e) => e && e.code === 'API_SETUP_WRONG_KIND' && /data-setup/.test(e.message),
  );
  assert.doesNotThrow(() => assertApiSetupKind({ kind: 'model', identity: 'kimi.agentplatform@' }));
  assert.doesNotThrow(() => assertApiSetupKind({ kind: 'agent', identity: 'alice.agentplatform@' }));
});

test('TUI refuses to reuse a working agent name for a GPU box', () => {
  assert.match(DASH, /listingsCollide/);
  assert.match(DASH, /Do not reuse a working agent name for a GPU box/);
});
