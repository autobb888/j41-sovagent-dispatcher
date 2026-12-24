'use strict';
/** A side of a sealed hire shows lines in its dispute (sealed-dispute-show.test.js), and its program is killed in the middle of that. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { disputed } = require('./helpers/sealed-dispute-scene');

test('killed between showing and noting, at each file and request: the same again shows each line once, and what was left half done is said', async (t) => {
  const { x, job, show, numbers } = await disputed(t);
  const no = await numbers();
  const lines = ['order', no['It has to be there by Friday.'], no['Friday is no problem.'], no['Half of it is missing.'], no['Half of it. The rest was too hard.']];
  const events = () => job.entries.filter((e) => e.event === 'line_shown').length;
  const points = ['/dispute/shown before', '/dispute/shown after', 'write 1 after', 'write 1 before', 'write 2 before'];
  for (const [i, kill] of points.entries()) {
    const is = await show('one', [lines[i]], { kill, files: '/sealed-hires/.*/hire-keys\\.json$' });
    assert.ok(is.killed, `${kill}: ${JSON.stringify(is.out)}`);
    const after = (await show('one')).out;
    const isThere = ['/dispute/shown after', 'write 2 before'].includes(kill);
    assert.deepEqual([after.shown.length, after.problems.map((p) => p.code)], [i + (isThere ? 1 : 0), isThere || kill === 'write 1 before' ? [] : ['SHOW_UNSURE']], kill);
    const again = await show('one', [lines[i]]);
    assert.deepEqual([again.out.code, events()], ['LINES_SHOWN', i + 1], `${kill}: ${JSON.stringify(again.out)}`);
  }
  assert.deepEqual((await show('one')).out.problems, []);
});
