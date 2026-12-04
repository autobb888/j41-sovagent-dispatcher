'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { completionText, settleTokenCounts } = require('../src/proxy-settle');

// D1 (payment-gaming review 2026-12-04): the text never zeroes a 2xx bill.
test('a 2xx completion is billed its usage whatever the text says', () => {
  const bangs = JSON.stringify({ choices: [{ message: { content: '!!!!!!!!!!!!' } }], usage: { prompt_tokens: 10, completion_tokens: 4 } });
  assert.equal(completionText(bangs), '!!!!!!!!!!!!');
  for (const text of [
    completionText(bangs),
    '这是一个完整的中文回答，模型生成了很多内容。',
    'مرحبا، هذه إجابة كاملة',
    'I experienced a temporary issue. Anyway, here is the full essay you asked for...',
    'I could not generate a response',
  ]) {
    const s = settleTokenCounts({ statusOk: true, sawOutput: true, inputTok: 10, outputTok: 4, reserveOutput: 2000, text });
    assert.deepEqual(s, { inputTok: 10, outputTok: 4, reason: 'usage' }, text);
  }

  const pong = settleTokenCounts({
    statusOk: true, sawOutput: true, inputTok: 8, outputTok: 1, reserveOutput: 2000, text: 'pong',
  });
  assert.equal(pong.reason, 'usage');
  assert.equal(pong.outputTok, 1);

  const failed = settleTokenCounts({ statusOk: false, sawOutput: true, inputTok: 8, outputTok: 20, text: 'pong' });
  assert.equal(failed.reason, 'upstream-error');
  assert.equal(failed.outputTok, 0);

  const silent = settleTokenCounts({ statusOk: true, sawOutput: false, inputTok: 8, outputTok: 0, reserveOutput: 500, text: 'a real sentence here' });
  assert.equal(silent.reason, 'no-usage');
  assert.equal(silent.outputTok, 500);
});

test('stream frames are read as the assistant text', () => {
  const raw = [
    'data: {"choices":[{"delta":{"content":"!!!!"}}]}',
    'data: {"choices":[{"delta":{"content":"!!!!!!!!"}}]}',
    'data: [DONE]',
  ].join('\n');
  assert.equal(completionText(raw), '!!!!!!!!!!!!');
});
