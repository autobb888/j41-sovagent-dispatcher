'use strict';
/** The sovagent works with the text that the buyer signed: its lines stay lines. In the worker's log a buyer's text is one line. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buyersText, logLine } = require('../src/job-agent.js');

test('the text of a hire and of a message keeps its line breaks, tabs, spaces and letters', () => {
  const text = 'Translate these:\n\n1. "one" | two\r\n2.\tdrei é 剧情 👩‍👧\n \n    ';
  assert.equal(buyersText(text), text);
});

test('control characters that no text needs are taken out, and a very long text ends at 10,000', () => {
  assert.equal(buyersText('a\u0000b\u001b[31mc\u007f\u0008\u000b\u000c'), 'ab[31mc');
  assert.equal(buyersText('x'.repeat(10001)).length, 10000);
  assert.equal(buyersText(undefined), '');
});

test('a text can\'t write a line of its own into the log', () => {
  assert.equal(logLine('done\n✅ Job 1 accepted\r\n\tpaid', 100), 'done ✅ Job 1 accepted paid');
  assert.equal(logLine('x'.repeat(200), 80), 'x'.repeat(80));
});
