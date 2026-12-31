'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { worstCaseOutputTokens, reservedInputTokens, boundForwardedOutput } = require('../src/proxy-handler');

// D4 (payment-gaming review 2026-12-04): the reservation must cover what the upstream may serve.
const cfg = { proxy: { estimated_input_tokens: 500, estimated_output_tokens: 2000 } };
const MOST = 100000; // tokens in one answer, as the listing says

test('max_completion_tokens is reserved, not just max_tokens', () => {
  assert.equal(worstCaseOutputTokens({ max_tokens: 32, max_completion_tokens: 90000 }, cfg, MOST), 90000);
  assert.equal(worstCaseOutputTokens({ max_completion_tokens: 500000 }, cfg, MOST), 100000);
  assert.equal(worstCaseOutputTokens({ max_completion_tokens: 500000 }, cfg), 500000, 'the listing names none, so there is none');
  assert.equal(worstCaseOutputTokens({}, cfg), 2000);
});

test('the forwarded body cannot ask the upstream for more than was reserved', () => {
  const body = { max_tokens: 32, max_completion_tokens: 500000 };
  boundForwardedOutput(body, MOST);
  assert.equal(body.max_tokens, 100000);
  assert.equal(body.max_completion_tokens, 100000);
  assert.equal(worstCaseOutputTokens(body, cfg, MOST), 100000);
  const free = { max_tokens: 500000 };
  boundForwardedOutput(free);
  assert.equal(free.max_tokens, 500000);
});

test('input reservation scales with the prompt (≥ 1 token per 3 bytes)', () => {
  assert.equal(reservedInputTokens('{"messages":[]}', cfg), 500);
  const huge = JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(300000) }] });
  assert.ok(reservedInputTokens(huge, cfg) >= 100000);
});

// D5: only metered completion endpoints are forwarded with the seller's key (the handler's
// refusal is driven in test/proxy-handler.test.js).
test('only completion paths are forwarded', () => {
  const { isMeteredUpstreamPath } = require('../src/proxy-handler');
  for (const ok of ['/v1/chat/completions', '/v1/completions', '/chat/completions', '/v1/chat/completions?x=1']) {
    assert.equal(isMeteredUpstreamPath(ok), true, ok);
  }
  for (const bad of ['/v1/files', '/v1/fine_tuning/jobs', '/v1/batches', '/v1/chat/completions/../../files', '/v1/embeddings', '/admin', '//evil.example/v1/chat/completions/x']) {
    assert.equal(isMeteredUpstreamPath(bad), false, bad);
  }
});

test('D9: three upstream timeouts in 10 min cool a buyer off that seller only', () => {
  const { noteUpstreamTimeout, timeoutCooldownMs } = require('../src/proxy-handler.js');
  const t0 = 1_000_000;
  assert.equal(timeoutCooldownMs('s1', 'b1', t0), 0);
  noteUpstreamTimeout('s1', 'b1', t0);
  noteUpstreamTimeout('s1', 'b1', t0 + 1000);
  assert.equal(timeoutCooldownMs('s1', 'b1', t0 + 2000), 0);
  noteUpstreamTimeout('s1', 'b1', t0 + 2000);
  assert.ok(timeoutCooldownMs('s1', 'b1', t0 + 3000) > 0);
  assert.equal(timeoutCooldownMs('s1', 'b2', t0 + 3000), 0);
  assert.equal(timeoutCooldownMs('s2', 'b1', t0 + 3000), 0);
  assert.equal(timeoutCooldownMs('s1', 'b1', t0 + 10 * 60 * 1000 + 1), 0); // window passed
});
