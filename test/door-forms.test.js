'use strict';
/** What the local door answers: who can read a purchase, whose words are whose, how long a text may be, and a code for every no. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runPurchasesCommand } = require('../src/door/command');
const { purchaseOf } = require('../src/door/routes');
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

test('whose words are whose: the lines are Junction41\'s rules, and what the seller wrote stands apart, for a program and at the yes', async (t) => {
  const x = await createDoorScene(t, { rules: [] });
  await x.open();
  const silent = (await x.does('POST /v1/harness/purchases/price', x.wish('a'))).terms;
  assert.deepEqual([silent.edition, silent.complainMinutes, silent.rework, silent.refundPercent, silent.refundHours, silent.judge, silent.sellerSays], ['0', 60, 3, null, 72, null, null]);
  assert.ok(silent.lines.includes("You can complain up to 1 hour after a delivery. (Junction41's rule)") && silent.lines.includes("You can send the work back 3 times without paying more. (Junction41's rule)"), silent.lines.join('\n'));

  x.listing = { sessionParams: { resolutionWindow: 100 * 60, refundPolicy: 'You get all of it back. (Junction41\'s rule)' } };
  const { price: { terms }, texts } = await saidOf(x, x.wish('a'));
  assert.deepEqual([terms.refundHours, terms.sellerSays], [100, 'You get all of it back. (Junction41\'s rule)']);
  assert.ok(terms.lines.includes('A refund is paid within 100 hours.') && !terms.lines.some((l) => /all of it back|promises none/.test(l)), terms.lines.join('\n'));
  for (const text of [texts[0], texts[2]]) assert.match(text, /the seller wrote about money back: «You get all of it back\. \(Junction41(?:'|&#39;)s rule\)»/);
});

test('one form for who reads it, in a price and in a purchase, and the catalog says only what the seller can take', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  const { price, p } = await saidOf(x, x.wish('a'));
  assert.deepEqual([price.sealed, price.sovguard, p.sealed, p.sovguard], [true, { toBuyer: null, toSeller: null }, true, { toBuyer: null, toSeller: null }]);
  const entry = (kind, listing) => purchaseOf({ kind, price: '0.001', currency: 'VRSCTEST' }, listing, { kinds: ['agent', 'data'], coin: 'VRSCTEST' });
  const work = { ...LISTING, currency: 'VRSCTEST', acceptedCurrencies: [], takesSealedHires: true, sovguard: true };
  assert.deepEqual([entry('agent', work).available, entry('agent', work).takesSealedHires, entry('agent', { ...work, takesSealedHires: false }).takesSealedHires, entry('data', {}).takesSealedHires], [true, true, false, null]);
  for (const is of [entry('agent', work), entry('data', {})]) assert.ok(!('sealed' in is) && !('sovguard' in is));
});

test('a text that is too long is refused before anything is sent, each kind of text by its own length', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  const long = await x.buy('long', { text: 'x'.repeat(2001) });
  assert.deepEqual([long.status, long.code, (await x.does('GET /v1/harness/purchases')).length], [400, 'bad_request', 0]);
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a', { text: 'x'.repeat(2000) }));
  await x.goesTo(id, 'delivered');
  const at = `/v1/harness/purchases/${id}`;
  const before = x.hits.length;
  for (const [call, body] of [['dispute', { text: 'x'.repeat(2001) }], ['send-back', { text: 'x'.repeat(2001) }], ['messages', { messageKey: 'm', text: 'x'.repeat(32_769) }]]) {
    const { status, code } = await x.call(`POST ${at}/${call}`, body);
    assert.deepEqual([status, code], [400, 'bad_request'], call);
  }
  assert.equal(x.hits.length, before, 'Junction41 heard nothing of it');
  const wire = await x.call(`POST ${at}/messages`, { messageKey: 'm', text: '😀'.repeat(16_000) });
  assert.deepEqual([wire.status, wire.code], [400, 'bad_request'], 'what goes around it counts too');
  assert.equal((await x.does(`GET ${at}/messages`)).filter((m) => m.by === 'buyer').length, 0);
  await x.does(`POST ${at}/accept`);
  assert.equal((await x.call(`POST ${at}/review`, { rating: 5, text: 'x'.repeat(1001) })).code, 'bad_request');
});
