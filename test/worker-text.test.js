'use strict';
/** The sovagent works with the text that the buyer signed: its lines stay lines. The worker's log says only how long it is. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buyersText, letters } = require('../src/job-agent.js');

test('the text of a hire and of a message keeps its line breaks, tabs, spaces and letters', () => {
  const text = 'Translate these:\n\n1. "one" | two\r\n2.\tdrei é 剧情 👩‍👧\n \n    ';
  assert.equal(buyersText(text), text);
});

test('control characters that no text needs are taken out, and a very long text ends at 10,000', () => {
  assert.equal(buyersText('a\u0000b\u001b[31mc\u007f\u0008\u000b\u000c'), 'ab[31mc');
  assert.equal(buyersText('x'.repeat(10001)).length, 10000);
  assert.equal(buyersText(undefined), '');
});

test('a log says how long a text is, and nothing of what is in it', () => {
  assert.deepEqual([letters('done\n✅'), letters(''), letters(undefined)], ['6 letters', '0 letters', '0 letters']);
});
