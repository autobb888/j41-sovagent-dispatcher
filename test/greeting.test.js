'use strict';
// A worker first says one short line, then it does the work, once. So the greeting doesn't get the task: a model or an agent that had it did all of it there, and again for the first message.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { shortGreeting, MOST } = require('../src/executors/greeting');

const TASK = 'write a haiku about the first snow';
const JOB = { id: 'job-1', description: TASK, buyer: 'iBuyer', amount: 5, currency: 'VRSCTEST' };
const seen = [];
let answer = 'Hello, I am your writer.';
const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const c of req) raw += c;
  const body = raw ? JSON.parse(raw) : null;
  if (body) seen.push({ url: req.url, body, text: raw });
  const out = req.url === '/.well-known/agent.json' ? { name: 'stand-in' }
    : req.url === '/threads' ? { thread_id: 'thread-1' }
      : /runs\/wait$/.test(req.url) ? { messages: [{ type: 'ai', content: answer }] }
        : req.url.endsWith('/chat/completions') ? { choices: [{ message: { role: 'assistant', content: answer } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
          : body?.jsonrpc ? { jsonrpc: '2.0', id: body.id, result: { id: 'task-1', sessionId: 'sess-1', tools: [], history: [{ role: 'agent', parts: [{ type: 'text', text: answer }] }] } }
            : { sessionId: 'their-session', message: answer, output: answer };
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(out));
});

const KINDS = ['local-llm', 'a2a', 'langgraph', 'langserve', 'mcp', 'webhook'];
const make = {};
let said;
const agent = { iAddress: 'iSeller', identityName: 'seller@', sendChatMessage: async (_id, text) => { said.push(text); } };
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  Object.assign(process.env, { J41_EXECUTOR_URL: url, J41_MCP_URL: url, J41_LLM_PROVIDER: '', J41_LLM_API_KEY: 'none', J41_LLM_BASE_URL: url, J41_LLM_MODEL: 'none', J41_JOB_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'greeting-')) });
  for (const kind of KINDS) make[kind] = Object.values(require(`../src/executors/${kind}.js`)).find((v) => typeof v === 'function' && v.prototype?.handleMessage);
});
test.after(() => { server.closeAllConnections?.(); server.close(); fs.rmSync(process.env.J41_JOB_DIR, { recursive: true, force: true }); });
test.beforeEach(() => { seen.length = 0; said = []; answer = 'Hello, I am your writer.'; });

for (const kind of KINDS) {
  test(`${kind}: one short greeting, and the task comes once, with the first message`, async () => {
    const worker = new make[kind]();
    await worker.init(JOB, agent, 'You write haiku.');
    assert.equal(said.length, 1);
    assert.ok(said[0].length <= MOST, said[0]);
    const isTold = kind === 'webhook'; // a seller's own backend gets the whole job with job_started: that is its interface
    assert.equal(seen.some((x) => x.text.includes(TASK)), isTold, 'the greeting doesn\'t get the task');
    assert.ok(!seen.some((x) => /begin work/.test(x.text)));
    assert.equal(worker.conversationLog.at(-1).greeting, true, 'a greeting is no answer to the order');
    seen.length = 0;
    answer = 'Snow on the river';
    assert.equal(await worker.handleMessage(TASK, { senderVerusId: 'iBuyer', jobId: JOB.id }), 'Snow on the river');
    assert.ok(seen.at(-1).text.includes(TASK));
    assert.ok(!seen.at(-1).text.includes('"greeting"'), 'our own mark goes to nobody: some models refuse a field that they don\'t know');
  });
}

for (const kind of ['local-llm', 'a2a', 'langgraph', 'langserve']) {
  test(`${kind}: what comes back is no greeting but pages of work: the buyer gets a short line instead`, async () => {
    answer = 'Here is your haiku. '.repeat(60);
    await new make[kind]().init(JOB, agent, 'You write haiku.');
    assert.equal(said.length, 1);
    assert.match(said[0], /^Hello! /);
    assert.ok(said[0].length <= MOST);
  });
}

test('what counts as a greeting', () => {
  assert.equal(shortGreeting('  Hello.  '), 'Hello.');
  for (const no of ['', null, undefined, 'x'.repeat(MOST + 1), 'I experienced a temporary issue. Please try again.']) assert.equal(shortGreeting(no), null, String(no).slice(0, 20));
});
