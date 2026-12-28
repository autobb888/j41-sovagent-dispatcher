'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { judge, compare } = require('../src/node/state');

const NOW = 1_800_000_000_000;
const info = (more) => ({ name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', blocks: 5000, longestchain: 5000, connections: 8, tiptime: NOW / 1000 - 60, errors: '', VRSCversion: '1.3.0-3', ...more });
const good = (more) => ({ network: 'verustest', isWanted: true, info: info(), compared: { isSame: true, at: NOW - 1000, height: 4990, theirHeight: 5001, by: ['Junction41'] }, freeBytes: 100e9, service: { isActive: true }, ...more });
const code = (facts) => judge(facts, NOW).code;

test('ready: right chain, a peer, a young tip, Junction41\'s height, and the same block', () => {
  const s = judge(good(), NOW);
  assert.deepEqual([s.code, s.isReady, s.isUp, s.isRed], ['NODE_READY', true, true, false]);
});

test('each thing that is missing makes it not ready, and says which', () => {
  for (const [want, facts] of [
    ['NODE_WRONG_CHAIN', good({ info: info({ name: 'VRSC' }) })],
    ['NODE_WRONG_CHAIN', good({ info: info({ testnet: false }) })],
    ['NODE_WRONG_CHAIN', good({ info: info({ chainid: 'i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV' }) })],
    ['NODE_NO_PEERS', good({ info: info({ connections: 0 }) })],
    ['NODE_SYNCING', good({ info: info({ tiptime: NOW / 1000 - 20 * 60 - 1 }) })],
    ['NODE_SYNCING', good({ compared: { isSame: true, at: NOW, height: 4990, theirHeight: 5006 } })],
    ['NODE_SYNCING', good({ info: info({ longestchain: 5006 }) })],
    ['NODE_OTHER_BRANCH', good({ compared: { isSame: false, at: NOW, height: 4990, theirHeight: 5000, by: ['Junction41'] } })],
    ['NODE_UNCOMPARED', good({ compared: null })],
    ['NODE_UNCOMPARED', good({ compared: { isSame: true, at: NOW - 60 * 60_000 - 1, height: 4900, theirHeight: 5000 } })],
    ['NODE_SETTINGS', good({ missing: ['-walletbroadcast=0'] })],
  ]) {
    const s = judge(facts, NOW);
    assert.equal(s.code, want);
    assert.equal(s.isReady, false, want);
    assert.ok(s.line.length > 10 && s.line.length < 260, s.line);
  }
  assert.equal(code(good({ info: info({ tiptime: NOW / 1000 - 20 * 60 + 1 }) })), 'NODE_READY');
  assert.equal(code(good({ compared: { isSame: true, at: NOW, height: 4990, theirHeight: 5005 } })), 'NODE_READY');
  assert.equal(code(good({ info: { blocks: 5000 } })), 'NODE_WRONG_CHAIN', 'half an answer is no answer');
});

test('another branch is red, and wins over everything that would pass by itself', () => {
  const s = judge(good({ info: info({ connections: 0, tiptime: 1 }), compared: { isSame: false, at: NOW - 90 * 60_000, height: 4990, theirHeight: 5000, by: ['Junction41'] } }), NOW);
  assert.deepEqual([s.code, s.isRed, s.isUp], ['NODE_OTHER_BRANCH', true, false]);
});

test('texts can be signed while it catches up, not on a wrong chain, a wrong branch or with wrong settings', () => {
  assert.equal(judge(good({ info: info({ tiptime: 1 }) }), NOW).isUp, true);
  assert.equal(judge(good({ compared: null }), NOW).isUp, true);
  assert.equal(judge(good({ info: info({ name: 'VRSC' }) }), NOW).isUp, false);
  assert.equal(judge(good({ missing: ['-gen=0'] }), NOW).isUp, false);
});

test('no answer: off because somebody wanted it, starting, given up, or gone', () => {
  const none = (more) => good({ info: null, fault: { code: 'NODE_AWAY', message: 'x' }, ...more });
  assert.equal(code(none({ isWanted: false, service: { isActive: false } })), 'NODE_STOPPED');
  assert.equal(code(none()), 'NODE_STARTING');
  assert.equal(code(none({ fault: { code: 'NODE_STARTING', message: 'x' } })), 'NODE_STARTING');
  assert.equal(code(none({ service: { isActive: false, hasGivenUp: true } })), 'NODE_GAVE_UP');
  assert.equal(judge(none({ service: { isActive: false, hasGivenUp: true } }), NOW).isRed, true);
  assert.equal(code(none({ service: { isActive: false } })), 'NODE_OFF');
  assert.equal(code(none({ fault: { code: 'NODE_NOT_OURS', message: 'Port 5 belongs to another user' } })), 'NODE_NOT_OURS');
  assert.equal(code(none({ fault: { code: 'NODE_LOGIN', message: 'x' } })), 'NODE_LOGIN');
  for (const s of [judge(none(), NOW)]) assert.deepEqual([s.isReady, s.isUp], [false, false]);
});

test('the disk: a warning under 10 GB, red under 2', () => {
  assert.deepEqual(judge(good({ freeBytes: 9e9 }), NOW).warnings.length, 1);
  assert.equal(judge(good({ freeBytes: 9e9 }), NOW).isRed, false);
  const s = judge(good({ freeBytes: 1.9e9 }), NOW);
  assert.deepEqual([s.code, s.isRed, s.isReady], ['NODE_READY', true, true]);
  assert.equal(judge(good({ freeBytes: null }), NOW).warnings.length, 0);
});

// ── the comparison ──
const J41 = { blockHeight: 5001, settledBlock: { height: 4991, hash: 'a'.repeat(64) } };
const own = (map) => async (h) => map[h] ?? 'a'.repeat(64);
const chain = (hash, blocks = 5001) => async (method, params) => (method === 'getblockcount' ? blocks : (assert.deepEqual(params, [4990]), hash));

test('compared with Junction41 and the second source: both must have our block', async () => {
  const of = (o) => compare({ blocks: 5000, hashAt: own({}), junction41: async () => J41, ask: chain('a'.repeat(64)), ...o });
  assert.deepEqual(await of(), { isSame: true, height: 4991, theirHeight: 5001, by: ['Junction41', 'the second source'] });
  assert.equal((await of({ ask: chain('b'.repeat(64)) })).isSame, false);
  assert.deepEqual((await of({ ask: chain('b'.repeat(64)) })).by, ['the second source'], 'who differs');
  assert.equal((await of({ hashAt: own({ 4991: 'c'.repeat(64) }) })).isSame, false);
  assert.deepEqual((await of({ ask: null })).by, ['Junction41']);
  const away = async () => { throw new Error('away'); };
  assert.deepEqual((await of({ ask: away })).by, ['Junction41']);
  assert.deepEqual(await of({ junction41: away }), { isSame: true, height: 4990, theirHeight: 5001, by: ['the second source'] });
  assert.equal(await of({ junction41: away, ask: away }), null);
});

test('no hash from Junction41 is no answer from it, and a block that we don\'t have yet compares nothing', async () => {
  const of = (o) => compare({ blocks: 5000, hashAt: own({}), junction41: async () => J41, ask: null, ...o });
  assert.deepEqual(await of({ junction41: async () => ({ blockHeight: 5001 }) }), { isSame: null, height: null, theirHeight: 5001, by: [] });
  assert.deepEqual(await of({ junction41: async () => ({ blockHeight: 5001, settledBlock: { height: 'x', hash: 7 } }) }), { isSame: null, height: null, theirHeight: 5001, by: [] });
  assert.deepEqual(await of({ blocks: 3000 }), { isSame: null, height: null, theirHeight: 5001, by: [] });
});
