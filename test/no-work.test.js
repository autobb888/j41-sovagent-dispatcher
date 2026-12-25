'use strict';
/**
 * Where the model or the seller's backend never answered, nothing is delivered: no greeting, no transcript, no line of our own.
 * A hire whose sovagent had no model was delivered with "Thanks for your message. I'm processing your request…" as the paid work.
 */
process.env.NODE_ENV = 'test';
process.env.J41_SCAN_BUYER_CHAT = '0';
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
process.env.J41_JOB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'no-work-'));
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { isAnswer, GOT_IT, NO_WORK } = require('../src/model-outage');
const { AnswerJournal, FIRST_WORK } = require('../src/answer-journal');
const { hasWork, tellNoWork } = require('../src/no-work');

const DIR = process.env.J41_JOB_DIR;
const T0 = Date.parse('2026-12-23T10:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => { setImmediate(r); }); };

test('what is an answer, and what isn\'t', () => {
  for (const text of ['Snow on the river', 'ok', '42', '雨が川に降る', 'Дождь над рекой', 'नदी पर बारिश']) assert.equal(isAnswer(text), true, text);
  for (const text of [
    '', '  ', null, undefined, {}, '...', 'I could not generate a response.', 'I experienced a temporary issue. Please try again.',
    'I received your message and am processing it.', 'I received your message — one moment while I finish my current thought.',
    'I reached the maximum number of tool-calling rounds. Please try rephrasing your request.',
  ]) assert.equal(isAnswer(text), false, String(text));
});

// ── the executors, against a backend that takes everything and says nothing ──

const seen = [];
let says = {}; // what the backend answers to a message, by the kind of server
let atTheEnd = {}; // and at the end of the hire
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : null;
    seen.push({ url: req.url, body, headers: req.headers });
    let out = {};
    if (req.url === '/threads') out = { thread_id: 'thread-1' };
    else if (/\/state$/.test(req.url)) out = { values: { messages: atTheEnd.messages || [] } };
    else if (/runs\/wait$/.test(req.url)) out = { messages: says.messages || [] };
    else if (/invoke$/.test(req.url)) out = { output: says.output ?? '' };
    else if (body?.method === 'tools/list') out = { jsonrpc: '2.0', id: body.id, result: { tools: [] } };
    else if (/chat\/completions$/.test(req.url)) out = { choices: says.choices || [] };
    else if (body?.method === 'tasks/get') out = { jsonrpc: '2.0', id: body.id, result: { id: 'task-1', artifacts: atTheEnd.artifacts || [] } };
    else if (body?.jsonrpc) out = { jsonrpc: '2.0', id: body.id, result: { id: 'task-1', sessionId: 's-1', history: [], ...says.task } };
    else if (body?.event === 'job_complete') out = atTheEnd.webhook || {};
    else if (body?.event === 'job_started') out = { sessionId: 's-1', message: 'Hello from the backend' };
    else if (body?.event === 'message') out = says.webhook || {};
    if (out === 500) res.statusCode = 500;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(out));
  });
});
const KINDS = ['webhook', 'a2a', 'langgraph', 'langserve', 'mcp', 'local-llm'];
const make = {};
test.before(async () => {
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const url = `http://127.0.0.1:${server.address().port}`;
  Object.assign(process.env, { J41_EXECUTOR_URL: url, J41_MCP_URL: url, J41_LLM_PROVIDER: 'custom', J41_LLM_BASE_URL: `${url}/v1`, J41_LLM_MODEL: 'home' });
  for (const kind of KINDS) make[kind] = Object.values(require(`../src/executors/${kind}.js`)).find((v) => typeof v === 'function' && v.prototype.handleMessage);
});
test.after(() => { server.closeAllConnections(); server.close(); });
test.beforeEach(() => {
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
  seen.length = 0;
  says = {};
  atTheEnd = {};
});

/** One worker with a real executor, from the greeting to the end of the hire. */
async function hire(executor, { end = 'session-ended', later = [], chat = [], more = {} } = {}) {
  const jobAgent = require('../src/job-agent.js');
  const posted = [];
  let onMessage;
  let stop;
  const session = { minutes: 60, endsAt: iso(Date.now() + 60 * 60_000) };
  const agent = {
    iAddress: 'iSeller', identityName: 'seller@', listFiles: async () => ({ data: [] }),
    sendChatMessage: async (_id, text) => { posted.push(text); },
    onChatMessage: (fn) => { onMessage = fn; },
    authenticate: async () => {}, connectChat: async () => {}, joinJobChat: () => {},
    client: {
      getChatMessages: async () => ({ data: chat }), getWorkspaceStatus: async () => { throw new Error('none'); }, pauseJob: async () => {},
      getJob: async () => ({ status: 'in_progress', session }), getExtensions: async () => [],
    },
  };
  const job = {
    id: 'job-a-1', description: 'a haiku about rain', buyer: 'iBuyer', buyerVerusId: 'iBuyer', amount: '5', currency: 'VRSCTEST', createdAt: iso(T0),
    status: 'in_progress', sellerVerusId: 'iSeller', deliveryHash: null, lifecycle: { idleAutoPause: false }, session, resume: null, ...more,
  };
  const done = jobAgent.processJob(job, agent, 'soul', executor, (resolve) => { stop = resolve; }, { sessionProbeMs: 0 });
  const until = async (is) => { for (let i = 0; i < 400 && !is(); i++) await new Promise((r) => { setTimeout(r, 10); }); };
  await until(() => onMessage);
  for (const [i, content] of later.entries()) {
    const before = posted.length;
    onMessage('job-a-1', { id: `m${i}`, jobId: 'job-a-1', senderVerusId: 'iBuyer', content, createdAt: iso(Date.now()) });
    await until(() => posted.length > before);
  }
  await flush();
  stop(end);
  return { ...(await done), posted };
}

for (const kind of KINDS) {
  test(`${kind}: nothing came back, so there is nothing to deliver`, async () => {
    const out = await hire(new make[kind](), { later: kind === 'local-llm' || kind === 'mcp' ? [] : ['and?'] });
    assert.equal(out.content, '', 'no greeting, no transcript, no line of ours');
    assert.ok(out.posted.length > 0, 'it did greet');
  });
}

test('a backend that says nothing in the chat and hands in its work at the end: that is delivered', async () => {
  atTheEnd.webhook = { deliverable: 'Rain on the roof' };
  assert.equal((await hire(new make.webhook())).content, 'Rain on the roof');
  atTheEnd.artifacts = [{ parts: [{ type: 'text', text: 'Rain on the leaves' }] }];
  assert.equal((await hire(new make.a2a())).content, 'Rain on the leaves');
  atTheEnd.messages = [
    { type: 'human', content: require('../src/executors/greeting').ASK }, { type: 'ai', content: 'Hi, I am here.' },
    { type: 'human', content: 'a haiku about rain' }, { type: 'ai', content: 'Rain on the river' },
  ];
  assert.equal((await hire(new make.langgraph())).content, 'Rain on the river');
  atTheEnd.messages.length = 3;
  assert.equal((await hire(new make.langgraph())).content, '', 'its greeting is no work');
});

test('what a backend hands in at the end isn\'t taken either when it is no work', async () => {
  atTheEnd.webhook = { deliverable: '...', content: GOT_IT };
  const { content, posted } = await hire(new make.webhook());
  assert.equal(content, '');
  atTheEnd.webhook = { deliverable: ' ', content: 'Rain on the roof' };
  assert.equal((await hire(new make.webhook())).content, 'Rain on the roof');
  const [greeting] = (await hire(new make.a2a())).posted;
  assert.ok(greeting && posted.length > 0);
  atTheEnd.artifacts = [{ parts: [{ type: 'text', text: greeting }] }];
  assert.equal((await hire(new make.a2a())).content, '', 'the greeting among the artifacts');
});

test('the second worker of such a hire: what the first one said is no work either', async () => {
  const chat = ['Hello, I am a poet.', GOT_IT, NO_WORK].map((content, i) => ({ id: `c${i}`, senderVerusId: 'iSeller', content, createdAt: iso(T0 + i * 1000) }));
  const resume = { firstWorkDone: false, greeted: true, unanswered: [], settledIds: [], pollFromMs: T0 };
  const { content, posted } = await hire(new make['local-llm'](), { chat, more: { resume } });
  assert.deepEqual([content, posted.includes('Hello, I am a poet.')], ['', false]);
  // An older worker noted its line as the first work.
  assert.equal((await hire(new make['local-llm'](), { chat, more: { resume: { ...resume, firstWorkDone: true } } })).content, '');
});

test('files that were made are work, without a word too', () => {
  assert.deepEqual([hasWork('', DIR), hasWork(' ', DIR), hasWork('Rain', DIR)], [false, false, true]);
  fs.mkdirSync(path.join(DIR, 'out'));
  assert.equal(hasWork('', DIR), false);
  fs.writeFileSync(path.join(DIR, 'out', 'rain.txt'), 'Rain');
  assert.equal(hasWork('', DIR), true);
});

test('no work: the buyer is told once, and the next worker does the first work again', async () => {
  const journal = AnswerJournal.open(DIR);
  journal.answered(FIRST_WORK);
  const posted = [];
  const agent = { sendChatMessage: async (_id, text) => { posted.push(text); } };
  await tellNoWork({ agent, jobId: 'job-a-1', journal });
  const next = AnswerJournal.open(DIR);
  assert.equal(next.has(FIRST_WORK), false);
  assert.ok(FIRST_WORK in next.pending);
  await tellNoWork({ agent, jobId: 'job-a-1', journal: next });
  assert.deepEqual(posted, [NO_WORK]);
});

test('a backend that says nothing in the chat is asked for its work after the quiet time, as before', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  const { Executor } = require('../src/executors/base.js');
  class Quiet extends Executor {
    async init() {}

    async handleMessage() { return GOT_IT; }

    async finalize() { return { content: 'Rain on the roof', isMade: true }; }
  }
  const jobAgent = require('../src/job-agent.js');
  let status = 'accepted';
  const agent = {
    iAddress: 'iSeller', identityName: 'seller@', listFiles: async () => ({ data: [] }), sendChatMessage: async () => {}, onChatMessage: () => {},
    client: { getChatMessages: async () => ({ data: [] }), getWorkspaceStatus: async () => { throw new Error('none'); }, pauseJob: async () => { status = 'paused'; }, getJob: async () => ({ status }), getExtensions: async () => [] },
  };
  const job = { id: 'job-a-1', description: 'a haiku', buyer: 'iBuyer', buyerVerusId: 'iBuyer', amount: '5', currency: 'VRSCTEST', createdAt: iso(T0), status, sellerVerusId: 'iSeller', deliveryHash: null, resume: null };
  let out = null;
  jobAgent.processJob(job, agent, 'soul', new Quiet(), () => {}, { sessionProbeMs: 0 }).then((is) => { out = is; });
  for (let i = 0; i < 30 && !out; i += 1) { await flush(); t.mock.timers.tick(10_000); }
  await flush();
  assert.deepEqual([out?.content, out?.isUnsaid], ['Rain on the roof', true], 'the chat hasn\'t got it');
});

test('answers were given and the backend is away at the end: they are delivered', async () => {
  says.webhook = { message: 'Rain on the roof' };
  atTheEnd.webhook = 500;
  assert.equal((await hire(new make.webhook())).content, 'Rain on the roof');
});

test('a model of one\'s own that needs no key works with MCP too, and what it couldn\'t answer doesn\'t stay in the conversation', async () => {
  const e = new make.mcp();
  await e.init({ id: 'j', description: 'x', buyer: 'b', amount: 1, currency: 'VRSCTEST' }, { sendChatMessage: async () => {} }, 'soul');
  says.choices = [{ message: { content: 'Rain on the roof' } }];
  assert.equal(await e.handleMessage('one', {}), 'Rain on the roof');
  const asked = seen.filter((s) => /chat\/completions$/.test(s.url));
  assert.ok(asked.length > 0 && asked.every((s) => !('authorization' in s.headers)));
  const before = e.conversationLog.length;
  says.choices = [];
  assert.equal(isAnswer(await e.handleMessage('two', {})), false);
  assert.equal(e.conversationLog.length, before);
});

test('a tool loop that comes to its limit is asked once more, for an answer in words', async () => {
  const { MCPExecutor } = require('../src/executors/mcp.js');
  for (const E of [MCPExecutor, make['local-llm']]) {
    const e = new E();
    await e.init({ id: 'j', description: 'x', buyer: 'b', amount: 1, currency: 'VRSCTEST' }, { sendChatMessage: async () => {} }, 'soul');
    e.setWorkspaceTools([{ type: 'function', function: { name: 'look', parameters: {} } }], async () => 'a file');
    const real = globalThis.fetch;
    let asked = 0;
    const answer = (body) => {
      asked += 1;
      return { choices: [{ message: body.tools ? { content: null, tool_calls: [{ id: `c${asked}`, type: 'function', function: { name: 'look', arguments: '{}' } }] } : { content: 'What I found: a file' } }] };
    };
    Object.defineProperty(says, 'choices', { configurable: true, get: () => answer(seen.at(-1).body).choices });
    assert.equal(await e.handleMessage('look around', {}), 'What I found: a file', E.name);
    assert.equal(asked, 11, 'ten rounds and the last one');
    globalThis.fetch = real;
  }
});

test('without a model a worker doesn\'t even begin', () => {
  for (const kind of ['local-llm', 'mcp']) {
    const code = `const E = Object.values(require('./src/executors/${kind}.js')).find((v) => typeof v === 'function' && v.prototype.handleMessage);
      new E().init({ id: 'j', description: 'x', amount: 1 }, { sendChatMessage: async () => { console.log('greeted'); } }, 'soul').then(() => console.log('began'), (e) => console.log('no: ' + e.message));`;
    const run = (env) => execFileSync(process.execPath, ['-e', code], { cwd: path.join(__dirname, '..'), encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test', J41_MCP_URL: process.env.J41_MCP_URL, ...env } });
    const home = { J41_LLM_BASE_URL: process.env.J41_LLM_BASE_URL, J41_LLM_MODEL: 'home' };
    for (const env of [{}, home, { J41_LLM_PROVIDER: 'openai' }, { J41_LLM_PROVIDER: 'custom' }]) {
      const out = run(env);
      assert.match(out, /no: .*no model/i, JSON.stringify(env));
      assert.doesNotMatch(out, /greeted|began/);
    }
  }
});
