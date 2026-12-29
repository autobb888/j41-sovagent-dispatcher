'use strict';
/** The question before a sealed hire, as a person sees it: only a yes orders anything. What is hired otherwise asks the same (dataset-hire-cli.test.js). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCliScene } = require('./helpers/sealed-cli-scene');

test('a sealed hire that nobody confirms: exit code 1, nothing ordered, and it names --yes; a no stays a no, and a yes orders one', async (t) => {
  const x = await createCliScene(t);
  const hire = (typed, ...more) => x.run(x.hireArgs(['--description', 'Translate this into Dutch.', ...more]), { typed });
  for (const more of [[], ['--pay']]) {
    const none = await hire('', ...more);
    assert.deepEqual([none.status, none.stderr.trim().split('\n').at(-1)], [1, '❌ Nobody answered, so nothing was ordered. Without a terminal, pass --yes.'], none.stdout);
    assert.match(none.stdout, /No server of Junction41 can read this hire\.[^]*\(y\/N\)/);
    for (const no of ['n\n', '\n']) { // also one that a program types, and Enter alone
      const said = await hire(no, ...more);
      assert.deepEqual([said.status, /Cancelled\./.test(said.stdout)], [0, true], said.stderr);
    }
  }
  assert.deepEqual([x.j41.jobs.size, x.ordered.length, x.broadcasts.length], [0, 0, 0]);
  const yes = await hire('y\n');
  assert.deepEqual([yes.status, x.j41.jobs.size, x.ordered.length, x.broadcasts.length], [0, 1, 0, 0], yes.stderr);
});
