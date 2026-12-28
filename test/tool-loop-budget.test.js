'use strict';
/**
 * 2.40.1: a sovagent that works with tools can use up its budget in the middle of an answer. The message is given again once
 * the buyer has paid for more, and the work goes on where it stopped: no tool runs twice, no call is paid for twice.
 * With the real executors, and a model that is a server on this computer.
 */
const http = require('node:http');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const PER_CALL = 40;
const seen = [];
/** What the model wants next, by how many tool results it has been shown. Changed by the test. */
let next;
const oneStepAtATime = (results) => (results < 4 ? [results + 1] : null);

const model = http.createServer((req, res) => {
  let text = '';
  req.on('data', (d) => { text += d; });
  req.on('end', () => {
    const body = JSON.parse(text);
    const results = body.messages.filter((m) => m.role === 'tool').length;
    seen.push({ results, hasTools: !!body.tools, asked: body.messages.filter((m) => m.role === 'user').map((m) => m.content) });
    const steps = body.tools ? next(results) : null;
    const message = steps
      ? { role: 'assistant', content: null, tool_calls: steps.map((n) => ({ id: `c${n}`, type: 'function', function: { name: 'workspace_step', arguments: JSON.stringify({ n }) } })) }
      : { role: 'assistant', content: `done after ${results} steps` };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message, finish_reason: 'stop' }], usage: { prompt_tokens: PER_CALL - 10, completion_tokens: 10, total_tokens: PER_CALL } }));
  });
});

const executors = {};
before(async () => {
  await new Promise((r) => { model.listen(0, '127.0.0.1', r); });
  Object.assign(process.env, {
    J41_LLM_API_KEY: 'test-key', J41_LLM_MODEL: 'test-model', J41_SCAN_BUYER_CHAT: '0',
    J41_LLM_BASE_URL: `http://127.0.0.1:${model.address().port}`,
  });
  executors['the local model'] = require('../src/executors/local-llm.js').LocalLLMExecutor;
  executors.mcp = require('../src/executors/mcp.js').MCPExecutor;
});
after(() => { model.closeAllConnections(); model.close(); });

const TOOLS = [{ type: 'function', function: { name: 'workspace_step', parameters: { type: 'object', properties: { n: { type: 'number' } } } } }];

function start(name, wants = oneStepAtATime) {
  next = wants;
  seen.length = 0;
  const ran = [];
  const ex = new executors[name]();
  ex.systemPrompt = 'You work in steps.';
  ex.setWorkspaceTools(TOOLS, async (_tool, { n }) => { ran.push(n); return `step ${n} done`; });
  ex.setBudget(100);
  return { ex, ran };
}

for (const name of ['the local model', 'mcp']) {
  test(`${name}: stopped by the budget in the middle, it goes on where it was`, async () => {
    const { ex, ran } = start(name);
    await ex.handleMessage('do all four');
    assert.equal(ex._budgetGateHit, true);
    assert.deepEqual(ran, [1, 2, 3]);

    ex.increaseBudget(300);
    assert.equal(await ex.handleMessage('do all four'), 'done after 4 steps');
    assert.equal(ex._budgetGateHit, false);
    assert.deepEqual(ran, [1, 2, 3, 4], 'no step twice');
    assert.equal(seen.length, 5, 'and no call to the model twice');
    assert.deepEqual(ex.conversationLog.map((m) => m.content), ['do all four', 'done after 4 steps']);

    await ex.handleMessage('and again');
    assert.deepEqual(seen.at(-1).asked, ['do all four', 'and again'], 'the next message starts a loop of its own');
  });

  test(`${name}: stopped twice, it goes on twice`, async () => {
    const { ex, ran } = start(name);
    await ex.handleMessage('do all four');
    ex.increaseBudget(40); // 140 of which 120 are used: one call
    await ex.handleMessage('do all four');
    assert.equal(ex._budgetGateHit, true);
    ex.increaseBudget(300);
    assert.equal(await ex.handleMessage('do all four'), 'done after 4 steps');
    assert.deepEqual(ran, [1, 2, 3, 4]);
  });

  test(`${name}: told to finish, it answers with what it has and takes no more tools; the next work has its tools again`, async () => {
    const { ex, ran } = start(name);
    ex.setBudget(100, 80, () => ex.finishNow()); // two calls, and it is at 80 of 100
    assert.equal(await ex.handleMessage('do all four'), 'done after 2 steps');
    assert.equal(ex._budgetGateHit, false);
    assert.deepEqual([ran, seen.map((s) => s.hasTools)], [[1, 2], [true, true, false]]);
    assert.match(seen[2].asked.at(-1), /nearly used up/);
    assert.deepEqual(ex.conversationLog.map((m) => m.content), ['do all four', 'done after 2 steps'], 'that line is no part of the conversation');
    ex.setBudget(1000, 80, () => ex.finishNow());
    await ex.handleMessage('and again');
    assert.equal(seen[3].hasTools, true);
  });

  test(`${name}: another message than the one that was stopped takes nothing over from it`, async () => {
    const { ex } = start(name);
    await ex.handleMessage('do all four');
    ex.increaseBudget(300);
    await ex.handleMessage('forget it, just say hello');
    assert.deepEqual(seen[3], { results: 0, hasTools: true, asked: ['forget it, just say hello'] });
  });
}

test('the local model: a stopped loop is not taken up later, when the tools were gone in between', async () => {
  const { ex } = start('the local model');
  await ex.handleMessage('yes');
  ex.increaseBudget(500);
  ex.clearWorkspaceTools();
  await ex.handleMessage('yes');
  assert.equal(ex._budgetGateHit, false, 'answered without tools');
  ex.setWorkspaceTools(TOOLS, async () => 'done');
  await ex.handleMessage('yes');
  assert.equal(seen[4].results, 0, 'from the beginning');
});

test('the local model: stopped at its limit of tool calls, it only sums up once there is more', async () => {
  const { ex, ran } = start('the local model', (results) => (results ? null : Array.from({ length: 16 }, (_, i) => i + 1)));
  ex.setBudget(PER_CALL);
  await ex.handleMessage('look at everything');
  assert.equal(ex._budgetGateHit, true);
  assert.equal(ran.length, 15);
  ex.increaseBudget(300);
  assert.equal(await ex.handleMessage('look at everything'), 'done after 16 steps');
  assert.equal(ran.length, 15);
  assert.deepEqual(seen.map((s) => s.hasTools), [true, false]);
});
