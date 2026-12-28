'use strict';
// A hire that goes on after a stop, with the seller's own backend behind it: the buyer is not greeted
// again, the backend is not told to begin again, and it still knows the conversation.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const BUYER = 'iBuyer';
const SELLER = 'iSeller';
const JOB = { id: 'job-1', description: 'write a haiku', buyer: BUYER, amount: 5, currency: 'VRSCTEST' };
const seen = [];
let agentSaid;
let history;
let threads = 0;
const agent = {
  iAddress: SELLER, identityName: 'seller@',
  sendChatMessage: (_id, text) => { agentSaid.push(text); },
  client: { getChatMessages: async () => ({ data: history, meta: { total: history.length } }) },
};

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : null;
    seen.push({ method: req.method, url: req.url, body });
    res.setHeader('content-type', 'application/json');
    let out = {};
    if (body && ['initialize', 'tools/list'].includes(body.method)) out = { jsonrpc: '2.0', id: body.id, result: { tools: [] } };
    else if (req.url === '/chat/completions') out = { choices: [{ message: { role: 'assistant', content: 'backend answer' } }] };
    else if (req.url === '/.well-known/agent.json') out = { name: 'stand-in' };
    else if (req.url === '/threads') out = { thread_id: `thread-${++threads}` };
    else if (/runs\/wait$/.test(req.url)) out = { messages: [{ type: 'ai', content: 'backend answer' }] };
    else if (body && body.jsonrpc) out = { jsonrpc: '2.0', id: body.id, result: { id: body.params.id || 'task-new', sessionId: body.params.sessionId || 'sess-new', history: [{ role: 'agent', parts: [{ type: 'text', text: 'backend answer' }] }] } };
    else out = { sessionId: 'their-session', message: 'backend answer', output: 'backend answer' };
    res.end(JSON.stringify(out));
  });
});

const KINDS = ['webhook', 'a2a', 'langgraph', 'langserve'];
const make = {};
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.J41_EXECUTOR_URL = `http://127.0.0.1:${server.address().port}`;
  Object.assign(process.env, { J41_MCP_URL: process.env.J41_EXECUTOR_URL, J41_LLM_PROVIDER: 'openai', J41_LLM_API_KEY: 'none', J41_LLM_BASE_URL: process.env.J41_EXECUTOR_URL, J41_LLM_MODEL: 'none' });
  for (const kind of KINDS) make[kind] = Object.values(require(`../src/executors/${kind}.js`)).find((v) => typeof v === 'function' && v.prototype.handleMessage);
});
test.after(() => { server.closeAllConnections?.(); server.close(); });
test.beforeEach(() => {
  seen.length = 0;
  agentSaid = [];
  history = [
    { id: 'm1', senderVerusId: SELLER, content: 'hello buyer', createdAt: '2026-12-01T10:00:00Z' },
    { id: 'm2', senderVerusId: BUYER, content: 'the season is winter', createdAt: '2026-12-01T10:01:00Z' },
    { id: 'm3', senderVerusId: SELLER, content: 'snow on the river', createdAt: '2026-12-01T10:02:00Z' },
    { id: 'm4', senderVerusId: BUYER, content: 'shorter please', createdAt: '2026-12-01T10:03:00Z' },
  ];
  process.env.J41_JOB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-resume-'));
});

for (const kind of KINDS) {
  test(`${kind}: set aside and continued: not greeted again, not begun again, same session`, async () => {
    const first = new make[kind]();
    await first.init(JOB, agent, 'soul');
    assert.strictEqual(agentSaid.length, 1, 'the first start greets');
    await first.handleMessage('the season is winter', { senderVerusId: BUYER, jobId: JOB.id });
    const thread = first.threadId;
    seen.length = 0;
    await first.release();
    assert.deepStrictEqual(seen, [], 'a stop ends nothing on the backend');

    const next = new make[kind]();
    await next.init(JOB, agent, 'soul', { isReconnect: true, unansweredIds: ['m4'] });
    assert.strictEqual(agentSaid.length, 1, 'no second greeting');
    assert.ok(!JSON.stringify(seen).match(/job_started|begin work|greet the buyer/), JSON.stringify(seen));
    assert.strictEqual(await next.handleMessage('shorter please', { senderVerusId: BUYER, jobId: JOB.id }), 'backend answer');
    const sent = seen[seen.length - 1];
    const text = JSON.stringify(sent.body);
    assert.strictEqual(text.split('shorter please').length - 1, kind === 'webhook' ? 2 : 1, 'the open message goes once (a webhook also has it in its log)');
    if (kind === 'webhook') assert.strictEqual(sent.body.sessionId, 'their-session');
    if (kind === 'a2a') assert.deepStrictEqual([sent.body.params.id, sent.body.params.sessionId], ['task-new', 'sess-new']);
    if (kind === 'langgraph') assert.ok(sent.url.startsWith(`/threads/${thread}/`), sent.url);
    if (kind === 'webhook' || kind === 'langserve') assert.match(text, /snow on the river/);
    else assert.doesNotMatch(text, /snow on the river/, 'a backend that remembers is not told again');
  });
}

for (const kind of ['a2a', 'langgraph']) {
  test(`${kind}: the session is not known any more: a new one gets the conversation, once`, async () => {
    const next = new make[kind]();
    await next.init(JOB, agent, 'soul', { isReconnect: true, unansweredIds: ['m4'] });
    assert.deepStrictEqual(agentSaid, []);
    await next.handleMessage('shorter please', { senderVerusId: BUYER, jobId: JOB.id });
    const one = JSON.stringify(seen[seen.length - 1].body);
    for (const part of ['write a haiku', 'the season is winter', 'snow on the river', 'shorter please']) assert.ok(one.includes(part), part);
    await next.handleMessage('thanks', { senderVerusId: BUYER, jobId: JOB.id });
    assert.doesNotMatch(JSON.stringify(seen[seen.length - 1].body), /snow on the river/);
  });
}

test('webhook: the session is over (a pause ends it): the backend opens a new one and the buyer is not greeted', async () => {
  const first = new make.webhook();
  await first.init(JOB, agent, 'soul');
  await first.cleanup();
  agentSaid = [];
  seen.length = 0;
  const next = new make.webhook();
  await next.init(JOB, agent, 'soul', { isReconnect: true, unansweredIds: ['m4'] });
  assert.deepStrictEqual(agentSaid, []);
  assert.deepStrictEqual(seen.map((s) => [s.body.event, s.body.resumed]), [['job_started', true]]);
  assert.match(JSON.stringify(seen[0].body.conversationLog), /snow on the river/);
  await next.handleMessage('shorter please', { senderVerusId: BUYER, jobId: JOB.id });
  assert.strictEqual(seen[1].body.sessionId, 'their-session');
});

test('mcp: a continued hire reads the conversation, and the buyer is not asked to recap', async () => {
  const { MCPExecutor } = require('../src/executors/mcp.js');
  const next = new MCPExecutor();
  await next.init(JOB, agent, 'soul', { isReconnect: true, unansweredIds: ['m4'] });
  assert.deepStrictEqual(agentSaid, []);
  assert.deepStrictEqual(next.conversationLog.map((m) => m.content), ['hello buyer', 'the season is winter', 'snow on the river']);
});

for (const kind of [...KINDS, 'mcp', 'local-llm']) {
  test(`${kind}: what stands in a buyer's file goes out as the next message, whole; and the chat of before has it too`, async () => {
    const Kind = make[kind] ?? Object.values(require(`../src/executors/${kind}.js`)).find((v) => typeof v === 'function' && v.prototype?.handleMessage);
    const words = `(The buyer sent a file.)\n--- notes.txt ---\n${'marmalade '.repeat(3000)}END\n--- end of notes.txt ---`;
    const one = new Kind();
    await one.init(JOB, agent, 'soul');
    await one.handleMessage(words, { senderVerusId: BUYER, jobId: JOB.id });
    const sent = seen.at(-1).body;
    const next = { webhook: () => sent.message.content, langserve: () => sent.input.messages.at(-1).content, langgraph: () => sent.input.messages.at(-1).content, a2a: () => sent.params.message.parts[0].text }[kind]?.() ?? sent.messages.at(-1).content;
    assert.strictEqual(next, words);

    const later = new Kind();
    await later.init(JOB, agent, 'soul', { isReconnect: true, unansweredIds: ['m4'], withFiles: async (rows) => rows.map((m) => (m.id === 'm2' ? { ...m, content: words } : m)) });
    assert.deepStrictEqual(later.conversationLog.map((m) => m.content), ['hello buyer', words, 'snow on the river']);
  });
}
