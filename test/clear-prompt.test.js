'use strict';
// Fix round 3 (minor): `pay|extend <buyer> <job> --clear-refused` asks at a terminal, and only a
// typed "yes" clears. A stdin that closes without an answer is a no: clearing lets a later run pay
// again. (Its own file: requiring cli.js needs NODE_ENV=test and a sandbox HOME first.)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-clear-prompt-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';

const { askTypedYes } = require('../src/cli.js');

function ask(feed) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const p = askTypedYes('  Type "yes" to clear it: ', { input, output });
  feed(input);
  return p;
}

test('minor (round 3): the clear prompt takes only a typed "yes"; a stdin closed without an answer is a no', async () => {
  assert.equal(await ask((i) => i.end()), false, 'closed without an answer');
  assert.equal(await ask((i) => i.end('y\n')), false);
  assert.equal(await ask((i) => i.end('YES please\n')), false);
  assert.equal(await ask((i) => i.end('  yes  \n')), true);
});
