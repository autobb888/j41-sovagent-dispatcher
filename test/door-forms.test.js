'use strict';
/** What the local door answers: who can read a purchase, whose words are whose, how long a text may be, and a code for every no. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runPurchasesCommand } = require('../src/door/command');
const { runApprovalsCommand } = require('../src/harness-approvals');
const { createDataScene } = require('./helpers/door-data-scene');
const { createDoorScene } = require('./helpers/door-scene');
const { asOurs, madeUpSovguard } = require('./helpers/made-up-sovguard');
const { LISTING } = require('./helpers/sealed-seller-scene');

const printed = async (x, command, action, args = [], o = {}) => {
  const out = [];
  await command(action, args, o, { log: (l) => out.push(l) }, { port: x.at.port, token: x.at.token });
  return out.join('\n');
};
/** Everything that says who can read a purchase that waits for its owner: its price, itself, the owner's two lists, and the web page. */
async function saidOf(x, wish) {
  const price = await x.does('POST /v1/harness/purchases/price', wish);
  const p = await x.does('POST /v1/harness/purchases', wish);
  const { data: approvals } = await x.owner('GET /v1/owner/approvals');
  const texts = [await printed(x, runApprovalsCommand, 'list'), await printed(x, runPurchasesCommand, 'show', [p.id]), JSON.stringify(require('../src/web/app.js').renderApprovals(approvals))];
  return { price, p, texts };
}

test('whoever agrees to a purchase reads who can read it: nobody of Junction41, or its SovGuard where one side has it on', async (t) => {
  const x = await createDoorScene(t, { rules: [] });
  await x.open();
  const nobody = await saidOf(x, x.wish('a'));
  assert.deepEqual([nobody.price.readers, nobody.p.readers], [['No server of Junction41 can read this hire'], ['No server of Junction41 can read this hire']]);
  for (const text of nobody.texts) assert.match(text, /No server of Junction41 can read this hire/);
  await x.shut();

  x.ours = asOurs(t, await madeUpSovguard(t, { isOurs: true }), { chains: [x.s.chain], j41: x.j41 });
  x.lists([{ ...LISTING, sovguard: true }]); // the buyer's own yes
  await x.open();
  await x.owner(`POST /v1/owner/approvals/${nobody.p.id}/approve`);
  await x.until(async () => (await x.get(nobody.p.id)).reason === 'price_changed', () => 'it was ordered on the first yes');
  assert.deepEqual([(await x.get(nobody.p.id)).state, x.j41.jobs.size], ['pending_approval', 0], 'the yes was to something that nobody of Junction41 reads');
  await x.owner(`POST /v1/owner/approvals/${nobody.p.id}/deny`);
  const ours = await saidOf(x, x.wish('b'));
  const line = 'Junction41\'s SovGuard reads what comes in to the buyer';
  assert.deepEqual([ours.price.sealed, ours.price.readers, ours.p.readers], [true, [line], [line]]);
  for (const text of ours.texts) {
    assert.ok(text.includes(line), text);
    assert.doesNotMatch(text, /only you and the seller|No server of Junction41/i);
  }
});

test('a hire that Junction41 can read says so, and data says what of it Junction41 can read', async (t) => {
  const x = await createDoorScene(t, { rules: [], isMarked: false, sellerIsOn: false });
  await x.open();
  const { price, p, texts } = await saidOf(x, x.wish('a', { readableBy: 'junction41' }));
  assert.deepEqual([price.readers, p.readers], [['Junction41 can read this hire'], ['Junction41 can read this hire']]);
  for (const text of texts) assert.match(text, /Junction41 can read this hire/);
  await x.shut();

  const d = await createDataScene(t, { rules: [] });
  await d.open();
  const data = await saidOf(d, d.wish('a'));
  assert.deepEqual(data.price.readers, ['Junction41 can read which data you order, and which rows you ask for', 'No server of Junction41 can read the data']);
  assert.deepEqual(data.p.readers, data.price.readers);
  for (const text of data.texts) for (const line of data.price.readers) assert.ok(text.includes(line), text);
});
