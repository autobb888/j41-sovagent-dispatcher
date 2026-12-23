'use strict';
/** One side's keys of a hire are gone: when that is said, that it is said once, and what still works then. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { generateSealKeys } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
const keystore = require('../src/keystore');
const { createScene, reader, signedBy, unlock, SELLER, BUYER } = require('./helpers/sealed-scene');

const idsOf = (s) => [Buffer.from(s.intake.pub.keyId).toString('hex'), s.intake.pub.keyId];
const viewOf = (job) => ({ id: job.id, jobHash: job.ref, sealed: { order: job.order } });

test('a folder that is gone: the other side is told once, and both sides say what is the matter', async (t) => {
  const s = await createScene(t);
  const { seller, buyer, job } = await s.hire();
  await seller.say({ id: '1', kind: 'chat', text: 'before' });
  fs.rmSync(seller.dir, { recursive: true });
  s.again('seller');
  assert.equal(s.seller.where(viewOf(job), idsOf(s)), 'lost');
  const o = { ref: seller.ref, jobId: job.id };
  assert.deepEqual(await s.seller.lose(o), { no: 2 });
  const [, e] = job.entries;
  assert.match(e.text, new RegExp(`^J41-KEYS-LOST\\|v:2\\|${seller.ref}\\|Ts:\\d+$`));
  assert.equal(e.signature, signedBy(SELLER, e.text));
  const asked = s.j41.hits.length;
  assert.deepEqual(await s.again('seller').lose(o), { no: 2 });
  assert.equal(s.j41.hits.length, asked, 'nothing is sent a second time');
  assert.throws(() => s.seller.open(seller.ref), { code: 'HIRE_KEYS_LOST_HERE' });
  assert.deepEqual(s.seller.lost(), [{ ...o, isTold: true }]);
  assert.equal(s.seller.where(viewOf(job), []), 'lost');

  const got = reader();
  await buyer.receive(got);
  assert.deepEqual([got.texts(), got.events.map((x) => [x.event, x.by, x.isSigned])], [['before'], [['keys_lost', 'seller', true]]]);
  const status = await buyer.status();
  assert.deepEqual([status.isLostThere, status.troubles.map((x) => x.code)], [true, ['HIRE_KEYS_LOST_THERE']]);
  await assert.rejects(buyer.say({ id: '2', kind: 'chat', text: 'are you there?' }), { code: 'HIRE_KEYS_LOST_THERE' });
  assert.equal((await buyer.say({ id: '3', kind: 'dispute_reason', text: 'nothing came' })).sent, true, 'what a step of the hire names still goes');
});

test('keys that are here, or only locked, aren\'t lost', async (t) => {
  const s = await createScene(t);
  const { seller, job } = await s.hire();
  const o = { ref: seller.ref, jobId: job.id };
  assert.equal(s.seller.where(viewOf(job), idsOf(s)), 'here');
  await assert.rejects(s.seller.lose(o), { code: 'HIRE_KEYS_HERE' });
  s.again('seller');
  keystore.lock();
  assert.throws(() => s.seller.where(viewOf(job), idsOf(s)), { code: 'KEYSTORE_LOCKED' });
  await assert.rejects(s.seller.lose(o), { code: 'KEYSTORE_LOCKED' });
  assert.deepEqual([job.last, s.seller.lost()], [0, []]);
  unlock(s.root);
  assert.equal(s.seller.where(viewOf(job), idsOf(s)), 'here');
});

test('an order that was sealed for another dispatcher\'s key, or can\'t be seen, is elsewhere and not lost', async (t) => {
  const s = await createScene(t);
  const { seller, job } = await s.hire();
  fs.rmSync(seller.dir, { recursive: true });
  s.again('seller');
  const other = await generateSealKeys(crypto.randomBytes(32), { fromIAddr: SELLER, toIAddr: SELLER, index: 0 });
  assert.equal(s.seller.where(viewOf(job), [Buffer.from(other.pub.keyId).toString('hex')]), 'elsewhere');
  for (const order of [null, { packet: '{' }, { packet: '{}' }]) assert.equal(s.seller.where({ ...viewOf(job), sealed: { order } }, idsOf(s)), 'elsewhere');
});

test('the line is signed anew when it is too old, or Junction41\'s clock says so', async (t) => {
  let time = 1_800_000_000_000;
  const s = await createScene(t, { now: () => time });
  const { seller, job } = await s.hire();
  fs.rmSync(seller.dir, { recursive: true });
  s.again('seller');
  const o = { ref: seller.ref, jobId: job.id };
  s.j41.lie.answer = ({ stage }) => stage === 'before' && 'cut';
  await assert.rejects(s.seller.lose(o), { code: 'NO_CONNECTION' });
  time += 3600_000;
  let refused = 0;
  s.j41.lie.answer = ({ path: p, stage }) => stage === 'before' && p.endsWith('/keys-lost') && !refused++ && { status: 400, code: 'INVALID_TIMESTAMP' };
  assert.deepEqual(await s.seller.lose(o), { no: 1 });
  assert.match(job.entries[0].text, new RegExp(`Ts:${time / 1000}$`));
  assert.equal(refused, 2);
  s.j41.lie.answer = null;
});

test('an answer that was lost on the way: sent again, it is one', async (t) => {
  const s = await createScene(t);
  const { buyer, seller, job } = await s.hire();
  fs.rmSync(buyer.dir, { recursive: true });
  s.again('buyer');
  s.j41.lie.answer = ({ stage }) => stage === 'after' && 'cut';
  await assert.rejects(s.buyer.lose({ ref: buyer.ref, jobId: job.id }), { code: 'NO_CONNECTION' });
  s.j41.lie.answer = null;
  assert.deepEqual(await s.again('buyer').lose({ ref: buyer.ref, jobId: job.id }), { no: 1 });
  assert.deepEqual(job.entries.map((e) => [e.event, e.by]), [['keys_lost', BUYER]]);
  const got = reader();
  await seller.receive(got);
  assert.deepEqual(got.events.map((e) => [e.event, e.by]), [['keys_lost', 'buyer']]);
});

test('Junction41 can\'t make up a loss', async (t) => {
  const s = await createScene(t);
  const { buyer, seller, job } = await s.hire();
  const other = await s.hire();
  const text = (ref) => `J41-KEYS-LOST|v:2|${ref}|Ts:1800000000`;
  s.j41.event(job.id, SELLER, 'keys_lost', text(seller.ref), signedBy(BUYER, text(seller.ref)));
  s.j41.event(job.id, SELLER, 'keys_lost', text(other.seller.ref), signedBy(SELLER, text(other.seller.ref))); // a real one, for another hire
  s.j41.event(job.id, SELLER, 'keys_lost', null, null);
  const got = reader();
  await buyer.receive(got);
  assert.deepEqual([got.events, got.codes()], [[], ['HIRE_EVENT_UNPROVEN', 'HIRE_EVENT_UNPROVEN', 'HIRE_EVENT_UNPROVEN']]);
  assert.equal((await buyer.say({ id: '1', kind: 'chat', text: 'still here' })).sent, true);
});

test('what was noted about a loss goes 90 days later, with the damaged folder', async (t) => {
  let time = 1_800_000_000_000;
  const s = await createScene(t, { now: () => time });
  const { seller, job } = await s.hire();
  fs.writeFileSync(path.join(seller.dir, 'hire-keys.json'), 'x');
  s.again('seller');
  await s.seller.lose({ ref: seller.ref, jobId: job.id });
  time += 89 * 24 * 3600_000;
  await s.seller.clean();
  assert.equal(s.seller.lost().length, 1);
  time += 2 * 24 * 3600_000;
  await s.seller.clean();
  assert.deepEqual([s.seller.lost(), fs.existsSync(seller.dir)], [[], false]);
});
