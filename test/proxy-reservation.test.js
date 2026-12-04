'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { worstCaseOutputTokens, reservedInputTokens, boundForwardedOutput } = require('../src/proxy-handler');

// D4 (payment-gaming review 2026-12-04): the reservation must cover what the upstream may serve.
const cfg = { proxy: { estimated_input_tokens: 500, estimated_output_tokens: 2000, max_output_tokens_cap: 100000 } };

test('max_completion_tokens is reserved, not just max_tokens', () => {
  assert.equal(worstCaseOutputTokens({ max_tokens: 32, max_completion_tokens: 90000 }, cfg), 90000);
  assert.equal(worstCaseOutputTokens({ max_completion_tokens: 500000 }, cfg), 100000);
  assert.equal(worstCaseOutputTokens({}, cfg), 2000);
});

test('the forwarded body cannot ask the upstream for more than was reserved', () => {
  const body = { max_tokens: 32, max_completion_tokens: 500000 };
  boundForwardedOutput(body, cfg);
  assert.equal(body.max_tokens, 100000);
  assert.equal(body.max_completion_tokens, 100000);
  assert.equal(worstCaseOutputTokens(body, cfg), 100000);
});

test('input reservation scales with the prompt (≥ 1 token per 3 bytes)', () => {
  assert.equal(reservedInputTokens('{"messages":[]}', cfg), 500);
  const huge = JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(300000) }] });
  assert.ok(reservedInputTokens(huge, cfg) >= 100000);
});

test('the handler refuses n>1 and reserves with the body-sized input', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/proxy-handler.js'), 'utf8');
  assert.match(src, /if \(parsedBody\.n !== undefined && Number\(parsedBody\.n\) !== 1\)/);
  assert.match(src, /boundForwardedOutput\(parsedBody, cfg\);/);
  assert.match(src, /const estimatedInput = reservedInputTokens\(body, cfg\);/);
  assert.ok(src.indexOf('boundForwardedOutput(parsedBody, cfg);') < src.indexOf('const forwardBody = JSON.stringify(parsedBody);'));
});

// D5: only metered completion endpoints are forwarded with the seller's key.
test('only completion paths are forwarded', () => {
  const { isMeteredUpstreamPath } = require('../src/proxy-handler');
  for (const ok of ['/v1/chat/completions', '/v1/completions', '/chat/completions', '/v1/chat/completions?x=1']) {
    assert.equal(isMeteredUpstreamPath(ok), true, ok);
  }
  for (const bad of ['/v1/files', '/v1/fine_tuning/jobs', '/v1/batches', '/v1/chat/completions/../../files', '/v1/embeddings', '/admin', '//evil.example/v1/chat/completions/x']) {
    assert.equal(isMeteredUpstreamPath(bad), false, bad);
  }
  const src = fs.readFileSync(path.join(__dirname, '../src/proxy-handler.js'), 'utf8');
  assert.ok(src.indexOf('if (!isMeteredUpstreamPath(upstreamPath)) {') < src.indexOf('upstreamUrl = new URL(upstreamPath, config.endpointUrl);'));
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
  const src = require('fs').readFileSync(require.resolve('../src/proxy-handler.js'), 'utf8');
  assert.match(src, /if \(timedOut\) noteUpstreamTimeout\(agentId, record\.buyerVerusId\);/);
  assert.match(src, /const cooldown = timeoutCooldownMs\(agentId, record\.buyerVerusId\);\s*if \(cooldown > 0\)/);
});
