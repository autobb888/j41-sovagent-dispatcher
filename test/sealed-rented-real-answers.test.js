'use strict';
/**
 * A computer and a model, rented out and hired here by both of our programs, against a stand-in for Junction41: all of its answers are held against the form of the real ones, as
 * sealed-sale-real-answers.test.js does for data. Junction41's own server gave those to the same two programs, for a hire with more time and its end, a complaint, and an order that
 * was taken back (test/fixtures/real-answers/sealed-rented.shapes.json: which fields, of what type, and no value).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-rented-real-'));
os.homedir = () => process.env.HOME;
process.env.NODE_ENV = 'test';
process.env.J41_ALLOW_INSECURE = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const real = require('./fixtures/real-answers/sealed-rented.shapes.json');
const { listen, notThere } = require('./helpers/answer-shapes');
const { createComputerScene } = require('./helpers/sealed-computer-scene');
const { createModelScene } = require('./helpers/sealed-model-scene');
const { createWayCli, BUYER, SELLER } = require('./helpers/sealed-way-cli');

const ok = ({ out }) => { assert.equal(out?.ok, true, JSON.stringify(out)); return out; };
async function world(t, kind, make, amount) {
  const urls = [];
  const seen = listen(t, () => urls, BUYER);
  const x = await createWayCli(t, () => make(t), { kind });
  urls.push(x.url, x.s.j41.url);
  x.order = async () => ok(await x.run(['hire', 'one', SELLER, '--service', 'svc-1', '--amount', amount, '--currency', 'VRSCTEST'])).jobId;
  x.rents = async (is) => {
    const id = await x.order();
    await x.s.program.poll();
    x.coins += 1; // what was paid before is in a block
    ok(await x.run(['pay', 'one', id]));
    await x.paid(id);
    await x.goes(() => is(x.job(id)));
    return id;
  };
  x.more = async (id) => {
    await x.run(['extend', 'one', id, '--amount', amount, '--reason', 'It takes longer.']);
    await x.goes(() => x.job(id).extensions.at(-1)?.status === 'approved');
    ok(await x.run(['extend', 'one', id, '--amount', amount, '--reason', 'It takes longer.', '--pay']));
    await x.s.program.poll();
  };
  return { x, seen };
}

test('a computer: the stand-in answers in no other form than Junction41 does', async (t) => {
  const { x, seen } = await world(t, 'compute', createComputerScene, '0.5');
  const id = await x.rents((job) => job.status === 'delivered');
  ok(await x.run(['rental-access', 'one', id]));
  await x.more(id);
  ok(await x.run(['complete', 'one', id]));
  await x.s.program.poll();
  ok(await x.run(['cancel', 'one', await x.order()]));
  const bad = await x.rents((job) => job.status === 'delivered');
  ok(await x.run(['dispute', 'one', bad, '--reason', 'The card is another one.']));
  await x.s.program.poll();
  assert.deepEqual(notThere(seen, real).others, []);
});

test('a model: the stand-in answers in no other form than Junction41 does', async (t) => {
  const { x, seen } = await world(t, 'model', createModelScene, '1');
  const id = await x.rents((job) => x.s.book({ job })?.sealed?.isOpen);
  await x.more(id);
  ok(await x.run(['complete', 'one', id]));
  await x.s.program.poll();
  assert.deepEqual(notThere(seen, real).others, []);
});
