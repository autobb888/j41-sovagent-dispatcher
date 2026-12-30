'use strict';
/** `sealed show` where the buyer and the seller of a hire are sovagents of one computer: it says whose side it shows, and how to see the other one. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCliScene } = require('./helpers/sealed-cli-scene');

test('both sides on one computer: a person reads whose side it is and the command for the other, and a program has it in fields', async (t) => {
  const x = await createCliScene(t);
  const { out } = await x.hire();
  const show = async (...more) => (await x.run(['sealed', 'show', out.jobId, ...more], { typed: '' })).stdout;
  assert.doesNotMatch(await show(), /on this computer too/, 'the seller is somewhere else');

  x.shop();
  const other = (id) => `on this computer too: j41-dispatcher sealed show ${out.jobId} --agent ${id}\n`;
  const bought = await show();
  assert.ok(bought.includes(`\n  This is the side of the buyer, one. The seller, shop, is ${other('shop')}`), bought);
  assert.match(await show('--agent', 'shop'), new RegExp(`\\n  This is the side of the seller, shop\\. The buyer, one, is ${other('one')}[^]*It isn't taken`), 'before it is taken, too');
  const isOpen = (await x.run(['sealed', 'show', out.jobId, '--agent', 'shop'])).out;
  assert.deepEqual([isOpen.role, isOpen.agentId, isOpen.isTaken], ['seller', 'shop', false]);

  await x.program.poll();
  assert.match(await show('--agent', 'shop'), new RegExp(`This is the side of the seller, shop\\. The buyer, one, is ${other('one')}`));
  const sides = [];
  for (const more of [[], ['--agent', 'one'], ['--agent', 'shop']]) {
    const is = (await x.run(['sealed', 'show', out.jobId, ...more])).out;
    sides.push([is.role, is.agentId]);
  }
  assert.deepEqual(sides, [['buyer', 'one'], ['buyer', 'one'], ['seller', 'shop']]);
});
