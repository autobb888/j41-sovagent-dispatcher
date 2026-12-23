'use strict';
/** A buyer who didn't hear whether a message arrived sends the same signed line again. The worker answers it once: real dispatcher and workers. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createStandin, until } = require('./helpers/standin-j41');
const { isNewMessage, namesOf } = require('../src/message-dedup');

const A = 'aaaaaaaa-1111-4111-8111-111111111111';

test('a message is known by its id, and by the signature that Junction41 checked', () => {
  const seen = new Set();
  const line = { id: 'm1', signed: true, signature: 'sig-1' };
  assert.deepEqual([line, line, { ...line, id: 'm2' }, { ...line, id: 'm3', signature: 'sig-2' }].map((m) => isNewMessage(seen, m)), [true, false, false, true]);
  assert.deepEqual([{ id: 'm4', signature: 'x' }, { id: 'm5', signature: 'x' }, { id: 'm6' }, { id: 'm7' }].map((m) => isNewMessage(seen, m)), [true, true, true, true], 'unsigned lines are each their own');
  assert.deepEqual(namesOf({ id: 'm1' }), ['m1']);
});

test('the same signed line twice in the chat is answered once: at once, through a stop, and after it', async (t) => {
  const s = await createStandin();
  t.after(() => s.close());
  s.addJob(A);
  const count = (text) => s.seller(A).filter((x) => x === `Answer to: ${text}`).length;
  const answered = (text) => until(`an answer to "${text}"`, () => count(text) > 0, 45000);
  const d = await s.start();
  await answered('Write a haiku about rain');
  s.buyerSays(A, 'at once', 'sig-1');
  s.buyerSays(A, 'at once', 'sig-1');
  s.buyerSays(A, 'the second comes after the stop', 'sig-2');
  await answered('the second comes after the stop');
  assert.equal((await d.stop()).code, 0);
  s.buyerSays(A, 'both in the break', 'sig-3');
  s.buyerSays(A, 'both in the break', 'sig-3');
  await s.start();
  await answered('both in the break');
  s.buyerSays(A, 'the second comes after the stop', 'sig-2');
  s.buyerSays(A, 'at once', 'sig-4');
  await until('the new line to be answered', () => count('at once') === 2, 45000);
  await new Promise((r) => setTimeout(r, 9000)); // one round of the message poll
  assert.deepEqual(['at once', 'the second comes after the stop', 'both in the break'].map(count), [2, 1, 1], 'a new signature is a new message');
  s.st.socketDown = true; // from here on the worker only sees what it asks for
  for (const text of ['by the poll', 'by the poll']) s.buyerSays(A, text, 'sig-5');
  s.buyerSays(A, 'and one behind it', 'sig-6');
  await answered('and one behind it');
  assert.equal(count('by the poll'), 1);
});
