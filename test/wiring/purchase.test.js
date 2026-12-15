'use strict';
// Two purchases by one agent, one straight after the other: the first payment confirms, so the wallet is free for the
// second (wiring fix wave, item 2).
const test = require('node:test');
const assert = require('node:assert/strict');
const { rig, sleep } = require('./lib/rig.js');

test('a second purchase straight after the first is paid and active', async (t) => {
  const r = await rig('second', { who: ['model', 'data', 'buyer'] });
  t.after(() => r.close());
  await r.start();
  await r.harness([r.rule('model'), r.rule('data')]); await sleep(1000);
  const a = await r.bought('model', { alias: 'm1' });
  assert.equal(a.request.state, 'active', JSON.stringify(a.request));
  const b = await r.bought('data', { alias: 'd1' }, 60000);
  assert.equal(b.request.state, 'active', JSON.stringify(b.request));
  assert.equal(r.j.broadcasts.length, 2);
  assert.ok(r.j.hits.some((h) => /GET \/v1\/tx\/status\//.test(h)), 'Junction41 was asked whether the first payment confirmed');
  assert.equal((await r.chat()).status, 200);
  assert.equal((await r.query(b.contract.nonce)).status, 200);
  assert.ok(r.j.nodeTx >= 2, 'the seller asked its own chain source about each payment');
});
