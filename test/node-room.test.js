'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { NEEDS, needs, roomFor } = require('../src/node/room');

const GB = 1e9;
const here = (more) => ({ system: 'linux-x64', isContainer: false, freeDisk: 100 * GB, totalMemory: 16 * GB, freeMemory: 8 * GB, ...more });
const missing = (more, o) => roomFor({ network: 'verustest', ...o }, here(more)).missing;

test('enough of everything', () => {
  assert.deepEqual(roomFor({ network: 'verustest' }, here()), { missing: [], warnings: [] });
  assert.deepEqual(roomFor({ network: 'verus' }, here()), { missing: [], warnings: [] });
});

test('the disk: 24 GB for testnet, 52 for mainnet, less where some of it is there', () => {
  assert.equal(missing({ freeDisk: 23.9 * GB }).length, 1);
  assert.equal(missing({ freeDisk: 24.1 * GB }).length, 0);
  assert.equal(missing({ freeDisk: 51.9 * GB }, { network: 'verus' }).length, 1);
  assert.equal(missing({ freeDisk: 18 * GB }, { have: 7 * GB }).length, 0, 'what is fetched already isn\'t needed twice');
  assert.equal(missing({ freeDisk: 11 * GB }, { hasChain: true }).length, 0);
  assert.equal(missing({ freeDisk: 5 * GB }, { hasChain: true }).length, 1);
  assert.deepEqual(needs('verustest'), NEEDS.verustest);
});

test('the memory: what the computer has, and what is free now', () => {
  assert.equal(missing({ totalMemory: 2.5 * GB, freeMemory: 2.4 * GB }).length, 1);
  assert.equal(missing({ freeMemory: 1.8 * GB }).length, 1);
  assert.equal(missing({ freeMemory: 1.8 * GB, system: 'darwin-arm64' }).length, 0, 'macOS calls nearly nothing free');
  const r = roomFor({ network: 'verustest' }, here({ freeMemory: 2.2 * GB }));
  assert.deepEqual([r.missing.length, r.warnings.length], [0, 1]);
});

test('a container, and a system for which Verus has no program', () => {
  assert.equal(missing({ isContainer: true }).length, 1);
  assert.equal(missing({ system: 'linux-arm' }).length, 1);
});
