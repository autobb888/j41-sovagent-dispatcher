'use strict';
/**
 * Whether the seller signed for the work of a hire that Junction41 can read (src/delivery-signature.js), and `artifacts` with it: the
 * real command, a seller with a key, and a node that says which key that is.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { generateKeypair } = require('@junction41/sovagent-sdk/dist/identity/keypair.js');
const { buildDeliverMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { deliverySignedAt } = require('../src/delivery-signature');
const { keyOf } = require('./helpers/key-of');
const { scene, JOB, SELLER } = require('./helpers/pay-scene');

const HASH = createHash('sha256').update('the work').digest('hex');
const AT = 1_798_300_000;
const TIME = new Date(AT * 1000).toISOString();
const job = (over = {}) => ({ status: 'delivered', jobHash: 'cd'.repeat(32), sellerVerusId: SELLER, delivery: { hash: HASH, message: null, signedAt: TIME }, signatures: { delivery: 'sig' }, ...over });

test('the line is made again from what Junction41 shows, and the time counts only if the seller signed it', async () => {
  const asked = [];
  const says = (answer) => async (o) => { asked.push(o); return answer; };
  assert.equal(await deliverySignedAt(job(), says(true)), TIME);
  assert.deepEqual(asked, [{ by: SELLER, text: buildDeliverMessage({ jobHash: 'cd'.repeat(32), deliveryHash: HASH, timestamp: AT }), signature: 'sig' }]);
  await assert.rejects(deliverySignedAt(job(), says(false)), { code: 'DELIVERY_UNPROVEN' });
  await assert.rejects(deliverySignedAt(job(), says(null)), { code: 'DELIVERY_UNCHECKED', laterMs: 60_000 });
  await assert.rejects(deliverySignedAt(job({ signatures: {} }), says(true)), { code: 'DELIVERY_UNPROVEN' });
  await assert.rejects(deliverySignedAt(job({ delivery: { hash: HASH, signedAt: 'soon' } }), says(true)), { code: 'DELIVERY_UNPROVEN' });
});

test('nothing is asked where nobody signed, or where Junction41 says no time', async () => {
  const nobody = async () => assert.fail('it was asked');
  for (const over of [{ delivery: null }, { delivery: { hash: HASH } }, { delivery: { hash: HASH, signedAt: null } }, { status: 'rework' }]) assert.equal(await deliverySignedAt(job(over), nobody), null, JSON.stringify(over));
});

test('`artifacts` writes the work only if the seller signed for it', async (t) => {
  const pair = generateKeypair('verustest');
  const x = await scene(t, { payTo: pair.address });
  const { s } = x;
  const sign = (hash) => keyOf({ wif: pair.wif, iAddress: SELLER }).signMessage(buildDeliverMessage({ jobHash: s.job.jobHash, deliveryHash: hash, timestamp: AT }));
  const get = async (name) => (await x.run(['artifacts', 'agent-1', JOB, '--out', path.join(x.home, name)])).out;
  Object.assign(s.job, { status: 'delivered', delivery: { hash: HASH, message: 'Here it is.', signedAt: TIME }, signatures: { delivery: await sign(HASH) } });
  s.answers = ({ at, send }) => at === `GET /v1/jobs/${JOB}/files` && (send(200, { data: [] }), true);
  const good = await get('good');
  assert.deepEqual([good.code, good.deliverySignedAt], ['ARTIFACTS_WRITTEN', TIME], JSON.stringify(good));
  assert.equal(fs.readFileSync(path.join(x.home, 'good', 'notice.txt'), 'utf8'), 'Here it is.');

  s.chainIsDown = true;
  const away = await get('away');
  assert.deepEqual([away.ok, away.code, away.retryable], [false, 'DELIVERY_UNCHECKED', true], JSON.stringify(away));
  s.chainIsDown = false;

  s.job.signatures = { delivery: await sign('ab'.repeat(32)) };
  const bad = await get('bad');
  assert.deepEqual([bad.ok, bad.code], [false, 'DELIVERY_UNPROVEN'], JSON.stringify(bad));
  for (const name of ['away', 'bad']) assert.equal(fs.existsSync(path.join(x.home, name)), false, `nothing is written: ${name}`);
});
