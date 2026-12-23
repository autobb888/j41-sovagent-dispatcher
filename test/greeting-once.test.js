'use strict';
/** A worker that crashes: the next one greets nobody a second time, and the work is done once. Real dispatcher and workers. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createStandin, until } = require('./helpers/standin-j41');

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const WORK = 'Answer to: Write a haiku about rain';

test('one greeting and the work once, also when the worker dies right after either of them', async (t) => {
  const s = await createStandin({ agents: [{ id: 'agent-1' }, { id: 'agent-2' }] });
  t.after(() => s.close());
  const greetings = (id) => s.seller(id).filter((x) => /Introduce yourself/.test(x)).length;
  const works = (id) => s.seller(id).filter((x) => x === WORK).length;
  const dies = path.join(s.home, 'worker-dies-after');
  const d = await s.start();

  fs.writeFileSync(dies, 'Introduce yourself');
  s.addJob(A);
  await until('the work after a crash', () => works(A) > 0, 60000);
  assert.ok(!fs.existsSync(dies), 'it did crash');

  fs.writeFileSync(dies, WORK);
  s.addJob(B, { status: 'accepted', sellerVerusId: s.recs[1].iAddress }); // Junction41 may say `accepted` through a whole hire
  await until('the work', () => works(B) > 0, 60000);
  await until('its next worker', () => [...d.out.matchAll(/Retrying job/g)].length === 2, 30000);
  fs.writeFileSync(dies, 'Answer to: and one about snow');
  s.buyerSays(B, 'thanks');
  await until('an answer', () => s.seller(B).includes('Answer to: thanks'), 45000);
  s.buyerSays(B, 'and one about snow');
  await until('its third worker', () => [...d.out.matchAll(/Retrying job/g)].length === 3, 45000);
  s.buyerSays(B, 'goodbye');
  await until('the last answer', () => s.seller(B).includes('Answer to: goodbye'), 45000);
  for (const text of ['thanks', 'and one about snow', 'goodbye']) assert.equal(s.seller(B).filter((x) => x === `Answer to: ${text}`).length, 1, text);
  assert.deepEqual([greetings(A), works(A), greetings(B), works(B)], [1, 1, 1, 1]);
  assert.ok(!s.st.prompts.some((p) => /Introduce yourself/.test(p.asked) && JSON.stringify(p.messages).includes('haiku about rain')), 'the greeting doesn\'t get the task');
});
