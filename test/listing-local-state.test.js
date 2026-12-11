'use strict';
/**
 * profile.json and the publish baseline follow a price or pause written on chain (Task 3 review I-2), and activate
 * brings back only what deactivate paused (m-9). Real files in a temp dir.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const st = require('../src/listing-local-state');

function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-local-state-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const profileFile = (dir) => path.join(dir, 'profile.json');
const readProfile = (dir) => JSON.parse(fs.readFileSync(profileFile(dir), 'utf8'));

test('a price change goes into profile.json and the baseline; the repeated primary price follows, other currencies stay', () => withDir((dir) => {
  fs.writeFileSync(profileFile(dir), JSON.stringify({
    profile: { name: 'T' },
    services: [
      { name: 'A', price: 0.5, currency: 'VRSCTEST', acceptedCurrencies: [{ currency: 'VRSCTEST', price: 0.5 }, { currency: 'OTHER', price: 0.5 }] },
      { name: 'B', price: 1, currency: 'VRSCTEST' },
    ],
  }));
  st.writePublishedBaseline(dir, [
    { name: 'A', status: 'active', pricing: [{ currency: 'VRSCTEST', amount: '0.5' }, { currency: 'VRSCTEST', amount: '0.5' }, { currency: 'OTHER', amount: '0.5' }] },
    { name: 'B', status: 'active', pricing: [{ currency: 'VRSCTEST', amount: '1' }] },
  ]);
  assert.deepEqual(st.recordPriceChange(dir, 'A', '2'), { profile: true, baseline: true });
  const p = readProfile(dir);
  assert.equal(p.services[0].price, 2);
  assert.deepEqual(p.services[0].acceptedCurrencies, [{ currency: 'VRSCTEST', price: 2 }, { currency: 'OTHER', price: 0.5 }]);
  assert.equal(p.services[1].price, 1, 'another service is untouched');
  const b = st.readPublishedBaseline(dir).services;
  assert.deepEqual(b[0].pricing, [{ currency: 'VRSCTEST', amount: '2' }, { currency: 'VRSCTEST', amount: '2' }, { currency: 'OTHER', amount: '0.5' }]);
  assert.deepEqual(b[1].pricing, [{ currency: 'VRSCTEST', amount: '1' }]);
  assert.equal((fs.statSync(profileFile(dir)).mode & 0o777), 0o600);
}));

test('a status change goes into profile.json and the baseline', () => withDir((dir) => {
  fs.writeFileSync(profileFile(dir), JSON.stringify({ services: [{ name: 'A', status: 'active' }, { name: 'B' }] }));
  st.writePublishedBaseline(dir, [{ name: 'A', status: 'active' }, { name: 'B', status: 'active' }]);
  assert.deepEqual(st.recordStatusChange(dir, ['A'], 'inactive'), { profile: true, baseline: true });
  assert.deepEqual(readProfile(dir).services.map((s) => s.status), ['inactive', undefined]);
  assert.deepEqual(st.readPublishedBaseline(dir).services.map((s) => s.status), ['inactive', 'active']);
}));

test('no profile.json or baseline: nothing written, nothing thrown', () => withDir((dir) => {
  assert.deepEqual(st.recordPriceChange(dir, 'A', '2'), { profile: false, baseline: false });
  assert.deepEqual(st.recordStatusChange(dir, ['A'], 'inactive'), { profile: false, baseline: false });
  assert.equal(fs.existsSync(profileFile(dir)), false);
}));

test('the deactivate record accumulates and clears', () => withDir((dir) => {
  assert.equal(st.readPausedNames(dir), null);
  st.addPausedNames(dir, ['A']);
  st.addPausedNames(dir, ['B', 'A']);
  assert.deepEqual(st.readPausedNames(dir), ['A', 'B']);
  st.clearPausedNames(dir);
  assert.equal(st.readPausedNames(dir), null);
}));
