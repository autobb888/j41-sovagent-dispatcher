'use strict';
/**
 * A whole dispute about a sealed hire with the real commands of both sides, each in a process of its own: what one shows, the other reads and
 * checks itself; the answer, and the end. The lies of a Junction41: sealed-dispute-show.test.js.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { disputed } = require('./helpers/sealed-dispute-scene');

test('a whole dispute: each side shows its own and the other one\'s lines, the seller answers, and it ends', async (t) => {
  const { x, id, job, show, numbers } = await disputed(t);
  const no = await numbers();
  const mine = await show('one', ['order', no['Friday is no problem.'], no['Half of it is missing.']]);
  assert.deepEqual([mine.status, mine.out.code, mine.out.lines.map((l) => l.line)], [0, 'LINES_SHOWN', ['order', no['Friday is no problem.'], no['Half of it is missing.']]], JSON.stringify(mine.out));

  await x.program.poll();
  assert.equal(x.lines.filter((l) => l.includes('the buyer showed a line of this hire in its dispute')).length, 3, 'the seller\'s program says so, for each');
  const read = await show('shop');
  assert.deepEqual(read.out.shown.map((s) => [s.line, s.holds, s.by, s.shownBy, s.text]), [
    ['order', true, 'buyer', 'buyer', 'Translate this into Dutch.'], [no['Friday is no problem.'], true, 'seller', 'buyer', 'Friday is no problem.'], [no['Half of it is missing.'], true, 'buyer', 'buyer', 'Half of it is missing.'],
  ], JSON.stringify(read.out));
  assert.deepEqual([read.out.role, read.out.problems], ['seller', []]);

  const theirs = await show('shop', [no['It has to be there by Friday.'], no['Half of it. The rest was too hard.']]);
  assert.deepEqual([theirs.status, theirs.out.code], [0, 'LINES_SHOWN'], JSON.stringify(theirs.out));
  const files = await show('shop', [no.file]);
  assert.deepEqual([files.status, files.out.code], [1, 'LINE_IS_FILES']);
  assert.match(files.out.message, /Which file was sent can't be proven to Junction41/);
  const { shown, problems } = (await show('one')).out;
  assert.deepEqual([shown.map((s) => s.shownBy), problems], [['buyer', 'seller', 'buyer', 'seller', 'buyer'], []]);

  const answer = await x.run(['respond-dispute', id, '--agent', 'shop', '--action', 'rejected', '--message', 'It was agreed.', '--yes'], { typed: '' });
  assert.equal(job.status, 'resolved_rejected', `${answer.stdout}${answer.stderr}`);
  const late = await show('one', [no['Friday is no problem.'], no['Half of it. The rest was too hard.']]);
  assert.deepEqual([late.status, late.out.code], [1, 'NO_OPEN_DISPUTE']);
  assert.equal((await show('one')).out.shown.length, 5, 'what was shown stays');

  const seen = x.j41.seen.join('\n');
  for (const word of ['Friday is no problem', 'Half of it is missing', 'by Friday', 'too hard', 'Translate this']) assert.ok(seen.includes(word), word);
  for (const word of ['It was agreed', 'Marta', 'brief.txt']) assert.ok(!seen.includes(word), word);
});

test('a person is told who can read it from then on, and a no, or nobody there, shows nothing', async (t) => {
  const { x, job, show, numbers } = await disputed(t);
  const no = await numbers();
  const line = no['Friday is no problem.'];
  const declined = await show('one', [line], { typed: 'n\n' });
  assert.match(declined.stdout, /the seller: chat ──\n│ Friday is no problem\.[^]*Junction41 and the seller can read this line from then on, for good[^]*Nothing was shown\./);
  const nobody = await show('one', [line], { typed: '' });
  assert.equal(nobody.status, 1, nobody.stdout);
  assert.deepEqual([job.shown ?? [], x.j41.seen.join('\n').includes('Friday')], [[], false]);
  const done = await show('one', [line], { typed: 'y\n' });
  assert.deepEqual([done.status, job.shown.length], [0, 1], `${done.stdout}${done.stderr}`);
  assert.match((await show('shop', [], { typed: '' })).stdout, /Shown until now \(1\)[^]*you wrote: chat ──\n│ Friday is no problem\.\n {3}The proof holds, checked here[^]*Shown by the buyer on/);
});
