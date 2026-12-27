'use strict';
/**
 * All four kinds are live. VRSCTEST DeFi is off, so advertised names mint
 * under agentplatform@; kind is stored separately (keys.json / config.kind).
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  parseListingKind,
  sellsCatalog,
  advertisedIdentity,
  leafFromIdentity,
  kindFromIdentityName,
  listingIdPrefix,
  listingsCollide,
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

test('advertisedIdentity mints under agentplatform@ for every kind (DeFi off)', () => {
  assert.equal(advertisedIdentity('alice', 'agent'), 'alice.agentplatform@');
  assert.equal(advertisedIdentity('gpu1', 'compute'), 'gpu1.agentplatform@');
  assert.equal(advertisedIdentity('corpus', 'data'), 'corpus.agentplatform@');
  assert.equal(advertisedIdentity('kimi', 'model'), 'kimi.agentplatform@');
});

test('sov suffixes still decode when DeFi later turns on', () => {
  assert.equal(kindFromIdentityName('old.agentplatform@'), 'agent');
  assert.equal(kindFromIdentityName('gpu1.sovcompute@'), 'compute');
  assert.equal(kindFromIdentityName('kimi.sovmodel@'), 'model');
  assert.equal(leafFromIdentity('kimi.agentplatform@'), 'kimi');
});

test('same leaf collides across kinds because there is only one parent', () => {
  assert.equal(listingsCollide('alice.agentplatform@', 'alice', 'model'), true);
  assert.equal(listingsCollide('bob.agentplatform@', 'alice', 'model'), false);
});

test('local listing id prefix follows kind including model', () => {
  assert.equal(listingIdPrefix('model'), 'model');
});

test('LISTING_KINDS has all five, and a skill is sold out of a catalog like data', () => {
  assert.deepEqual([...LISTING_KINDS], ['agent', 'compute', 'data', 'model', 'skill']);
  assert.deepEqual(LISTING_KINDS.filter(sellsCatalog), ['data', 'skill']);
  assert.equal(advertisedIdentity('weather', 'skill'), 'weather.agentplatform@');
  assert.equal(labourServicesAllowed('skill'), false);
});

test('register and setup CLI accept --kind', () => {
  assert.match(CLI, /\.option\('--kind <kind>'/);
  assert.equal(CLI.match(/registerIdentity\(\{\s*agent, name: identityName, preview(: \w+)?, kind,/g).length, 2);
  assert.match(fs.readFileSync(path.join(__dirname, '../src/register-identity.js'), 'utf8'), /agent\.register\(name, network, \{ kind \}\)/);
  assert.match(CLI, /--kind must be \$\{KINDS_IN_WORDS\}/);
});

test('CLI hire exists so the dispatcher is not seller-only', () => {
  assert.match(CLI, /\.command\('hire <buyer-agent-id> <seller>'\)/);
  assert.match(CLI, /assertHireAllowed/);
});

test('TUI signup offers model as a live kind under agentplatform@', () => {
  assert.match(DASH, /What are you listing/);
  assert.match(DASH, /agentplatform@/);
  assert.match(DASH, /value: 'model'/);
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
