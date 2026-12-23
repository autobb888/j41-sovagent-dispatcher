'use strict';
/**
 * A budget that is used up: what the local model executor returns then is a status line, never part of the work.
 * What the hire does with it (wait for the buyer, then deliver once) is in budget-wait.test.js.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('gate 1: budget exhaustion returns status string without pushing to conversationLog', async () => {
  // Set env before requiring local-llm.js so LLM_CONFIG.apiKey is truthy.
  // This causes handleMessage to enter the apiKey branch and exercise gate 1.
  process.env.J41_LLM_API_KEY = 'test-fake-key-budget-gate';
  // Disable buyer-chat scanning so the test doesn't need the SDK scanner
  process.env.J41_SCAN_BUYER_CHAT = '0';

  // Clear local-llm from the cache so it picks up our env override
  const cacheKey = require.resolve('../src/executors/local-llm.js');
  const savedModule = require.cache[cacheKey];
  delete require.cache[cacheKey];

  let LocalLLMExecutor;
  try {
    ({ LocalLLMExecutor } = require('../src/executors/local-llm.js'));
  } finally {
    // Restore cache state and env so nothing leaks into other tests
    delete require.cache[cacheKey];
    if (savedModule) require.cache[cacheKey] = savedModule;
    delete process.env.J41_LLM_API_KEY;
    delete process.env.J41_SCAN_BUYER_CHAT;
  }

  const ex = new LocalLLMExecutor();
  ex.setBudget(100);
  // Exhaust the budget directly (bypass _trackUsage to avoid warning callbacks)
  ex._tokenUsage = { totalTokens: 200, promptTokens: 100, completionTokens: 100, llmCalls: 1 };
  ex._exhaustedAt = Date.now();
  ex.job = { id: 'j1', description: 'test', buyer: 'buyer', amount: '1', currency: 'VRSC' };

  const response = await ex.handleMessage('hello', { jobId: 'j1', senderVerusId: 'buyer' });

  // Gate must return a non-empty status string
  assert.ok(typeof response === 'string' && response.length > 0,
    'handleMessage must return a status string when budget is exhausted');
  assert.ok(response.includes('token budget') || response.includes('budget'),
    'returned string should mention the token budget');

  // Critical: the canned response must NOT be in conversationLog — only the user message
  const assistantEntries = ex.conversationLog.filter(m => m.role === 'assistant');
  assert.equal(
    assistantEntries.length,
    0,
    'gate 1 must not push the canned budget line to conversationLog'
  );
  assert.equal(ex._budgetGateHit, true, 'and says that this is no answer');
  assert.equal(ex.conversationLog.length, 0, 'the message comes again once there is budget: not twice in the conversation');
});
