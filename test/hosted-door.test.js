'use strict';
/** The local door and a seller that somebody runs for its owner: a program and its owner are told who runs it, the owner is paid, and one that begins to be run by somebody is asked about again. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDoorScene, once } = require('./helpers/door-scene');
const { hostedIn, OWNER, OTHER, RUN_BY, SAYS } = require('./helpers/hosted-scene');
const { pays } = require('./helpers/pay-scene');

test('a program hears who runs it before it buys, and the owner is paid', async (t) => {
  const x = hostedIn(await createDoorScene(t));
  x.delivers = null;
  await x.open();
  const price = await x.does('POST /v1/harness/purchases/price', { ...x.wish('a'), idempotencyKey: undefined });
  assert.deepEqual(price.runBy, RUN_BY);
  assert.ok(price.readers.some((line) => `${line}.`.startsWith(SAYS)), JSON.stringify(price.readers));
  const { id, runBy } = await x.does('POST /v1/harness/purchases', x.wish('a'));
  assert.deepEqual(runBy, RUN_BY);
  await x.goesTo(id, 'working');
  assert.deepEqual([x.broadcasts.length, pays(x.broadcasts[0], OWNER), pays(x.broadcasts[0], x.SELLER)], [1, true, false]);
});

test('somebody runs it by the time of the owner\'s yes: it is asked about again, and nothing is ordered', async (t) => {
  const x = await createDoorScene(t, { rules: [] });
  x.delivers = null;
  await x.open();
  const { id, state, runBy } = await x.does('POST /v1/harness/purchases', x.wish('a'));
  assert.deepEqual([state, runBy], ['pending_approval', undefined]);
  hostedIn(x);
  await x.owner(`POST /v1/owner/approvals/${id}/approve`);
  await x.until(async () => (await x.get(id)).runBy, () => 'it never said who runs it');
  const p = await x.get(id);
  assert.deepEqual([p.state, p.runBy, p.jobId, x.broadcasts.length], ['pending_approval', RUN_BY, null, 0]);
});

test('nobody can say who owns it: it isn\'t bought', async (t) => {
  const x = hostedIn(await createDoorScene(t, { rules: [once] }));
  x.host({ recoveryauthority: OTHER });
  await x.open();
  const p = await x.does('POST /v1/harness/purchases', x.wish('a'));
  assert.deepEqual([p.state, p.reason, p.cause, x.broadcasts.length], ['refused', 'seller_unavailable', 'PAY_NOBODY', 0]);
});

test('somebody runs it between the look at its price and the order: nothing is ordered on the offer of before', async (t) => {
  const x = await createDoorScene(t, { rules: [once] });
  x.delivers = null;
  await x.open();
  let isNew = true;
  x.front = async ({ at }) => { // the first thing that the order asks, after the price was looked at
    if (isNew && at === `GET /v1/agents/${x.SELLER}`) { isNew = false; hostedIn(x); }
  };
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
  await x.until(async () => (await x.get(id)).runBy, () => 'it never said who runs it');
  const p = await x.get(id);
  assert.deepEqual([p.runBy, x.hits.filter((at) => at === 'POST /v1/jobs').length <= 1], [RUN_BY, true]);
  assert.equal(x.broadcasts.some((raw) => pays(raw, x.SELLER)), false);
});
