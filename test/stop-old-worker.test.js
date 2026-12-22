'use strict';
/** A worker image from before 2.38 does not know `set_aside`: it is stopped after the bound. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { createStandin, until } = require('./helpers/standin-j41');

const A = 'aaaaaaaa-1111-4111-8111-111111111111';

test('a worker that ignores set_aside is stopped, attests nothing, and its hire goes on', async (t) => {
  const s = await createStandin();
  t.after(() => s.close());
  fs.writeFileSync(path.join(s.home, 'old-worker'), '');
  s.addJob(A);
  const said = (text) => s.seller(A).filter((x) => x === `Answer to: ${text}`).length;
  const d = await s.start();
  await until('the first work', () => said('Write a haiku about rain'), 45000);
  s.buyerSays(A, 'one');
  await until('an answer', () => said('one'));

  assert.strictEqual((await d.stop()).code, 0);
  assert.match(d.out, /the worker did not leave in time/);
  assert.deepStrictEqual(s.workers(), []);
  assert.deepStrictEqual(s.calls('submitAttestation'), [], 'its folder stays, so nothing may say it is deleted');
  // It kept no journal either: the chat has to say what was answered.
  fs.rmSync(path.join(s.dir, 'jobs', A, 'answered.json'));
  fs.rmSync(path.join(s.home, 'old-worker'));
  s.buyerSays(A, 'in the break');
  await s.start();
  await until('an answer', () => said('in the break'), 45000);
  await new Promise((r) => setTimeout(r, 9000)); // one round of the message poll
  for (const text of ['one', 'in the break', 'Write a haiku about rain']) assert.strictEqual(said(text), 1, text);
  assert.deepStrictEqual(s.calls('deliverJob'), []);
  assert.deepStrictEqual(s.read('pending-refunds.json') || {}, {});
});
