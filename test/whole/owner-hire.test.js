'use strict';
// Run 8: an ordinary hire as the owner does it by hand. Paid, and the first message is answered; ten quiet minutes don't pause it;
// the seller's dispatcher is stopped, the buyer writes meanwhile, and after the start that message is answered once, in the same
// chat and without a new greeting; the buyer ends it, and it is delivered once. Nothing is refunded.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRig, canRun, HERE } = require('./rig');
const { step } = require('./scene');
const { standInModel, worker, hireOf } = require('./hires');

const MINUTE = 60_000;

test('an ordinary hire by hand: ten quiet minutes, a stop with a message in it, and the end', { skip: !canRun() && 'no built Junction41 (README.md)', timeout: 900_000 }, async (t) => {
  const rig = await createRig({ name: 'ownerhire' });
  t.after(() => rig.close());
  const model = await standInModel(t);
  await step('Junction41 starts', () => rig.j41.start());
  const seller = worker(rig, 'sam', HERE, model);
  const buyer = rig.createComputer('ben');
  await step('the seller is listed', () => seller.listed());
  await step('the seller\'s dispatcher starts', () => seller.start());

  const h = await step('hire and pay', () => hireOf(rig, { buyer, seller, text: 'A haiku about snow' }));
  await step('the job runs', () => h.untilStatus('in_progress'));
  await step('the first message is answered', () => h.ask('first question'));

  const before = await h.chat();
  await step('ten quiet minutes', async () => {
    await rig.passTime(10 * MINUTE + 5000);
    // Both sides look at a hire every 30 seconds at the most: two rounds of it, and the chain's clock.
    await new Promise((r) => { setTimeout(r, 75_000); });
  });
  assert.equal(await h.status(), 'in_progress', 'not paused');
  assert.deepEqual((await h.chat()).slice(before.length), [], 'nobody said anything');

  await step('the seller\'s dispatcher stops', () => seller.stop());
  assert.equal(await h.status(), 'in_progress', 'set aside, not ended');
  await step('the buyer writes meanwhile', () => h.write('second question'));
  const atStop = await h.chat();
  await new Promise((r) => { setTimeout(r, 5000); });
  await step('the seller\'s dispatcher starts', () => seller.start());
  await step('that message is answered', () => h.untilAnswered('second question'));
  await new Promise((r) => { setTimeout(r, 25_000); }); // two polls more, for a second answer
  const after = (await h.chat()).slice(atStop.length);
  assert.deepEqual(after.map((m) => [m.from, m.text]), [['seller', 'Answer to: second question']], 'answered once, and no new greeting');

  await step('the buyer ends the session', () => h.end());
  await step('delivered', () => h.untilStatus('delivered', 'completed'));
  await step('completed', () => h.complete());
  await step('delivered once, paid once, and nothing refunded', () => h.isDoneOnce({ paid: 1 }));
  console.log((await h.chat()).map((m) => `  ${m.from}: ${m.text.replaceAll('\n', ' ').slice(0, 160)}`).join('\n'));
});
