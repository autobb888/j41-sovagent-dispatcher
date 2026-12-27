'use strict';
/** `skill publish` sends its seller to `datasets list`. There it stands when nobody can have a skill of theirs, and why: Junction41 says so with their catalog. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { datasetsListLines } = require('../src/datasets-cli');

const listed = (stopped) => datasetsListLines({
  local: { datasets: [] }, served: null, published: null, chain: { ok: true, entryName: 'Skills', status: 'active', catalog: 'ab'.repeat(32) },
  j41: { state: 'verified', verifiedHash: 'ab'.repeat(32), chainHash: 'ab'.repeat(32), lastError: null, nextAttemptAt: null, count: 4, ...(stopped && { stopped }) },
}, { agentId: 'shop' }).filter((line) => line.includes('Nobody can have'));

test('a seller reads which of their skills nobody can have, and why', () => {
  assert.deepEqual(listed([
    { datasetId: 'weather', why: 'withdrawn', reason: 'harmful', message: null, nextTryAt: null },
    { datasetId: 'tides', why: 'hidden', reason: 'dishonest', message: null, nextTryAt: null },
    { datasetId: 'moon', why: 'no_files', reason: null, message: 'FETCH_FAILED: HTTP 404', nextTryAt: '2026-12-27T14:00:00Z' },
    { datasetId: 'new', why: 'no_files', reason: null, message: null, nextTryAt: '2026-12-27T14:00:00Z' },
  ]), [
    '⚠️  Nobody can have weather: it was withdrawn. It was reported as harmful.',
    '⚠️  Nobody can have tides: Junction41 hid it, because it doesn\'t say honestly what it is.',
    '⚠️  Nobody can have moon yet: Junction41 couldn\'t get the list of its files from this computer (FETCH_FAILED: HTTP 404). It tries again at 2026-12-27T14:00:00Z. Keep the dispatcher running.',
    '⚠️  Nobody can have new yet: Junction41 hasn\'t fetched the list of its files from this computer. It tries again at 2026-12-27T14:00:00Z. Keep the dispatcher running.',
  ]);
});

test('nothing is said where all can be had, by a Junction41 of before, or in words that nobody knows', () => {
  assert.deepEqual([listed([]), listed(undefined)], [[], []]);
  assert.deepEqual(listed([{ datasetId: 'odd', why: 'else', reason: 'x\x1b[2J', message: null, nextTryAt: null }]), ['⚠️  Nobody can have odd at the moment.']);
});
