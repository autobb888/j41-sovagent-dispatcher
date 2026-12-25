'use strict';
/**
 * 2.40.1, finding 4: a chat hire delivered its last answer only, whatever was said before. Decided: every answer in order, on
 * every way a hire can end, without the greeting and the status lines; one answer alone as it is. Also over a restart.
 */
process.env.NODE_ENV = 'test';
process.env.J41_SCAN_BUYER_CHAT = '0';
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.J41_JOB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-answers-'));
const test = require('node:test');
const assert = require('node:assert/strict');
const { Executor } = require('../src/executors/base.js');
const jobAgent = require('../src/job-agent.js');

const DIR = process.env.J41_JOB_DIR;
const MIN = 60_000;
const T0 = Date.parse('2026-12-23T10:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => { setImmediate(r); }); };
const BETWEEN = '\n\n---\n\n';

class Talker extends Executor {
  constructor(replies) { super(); this.replies = replies; this.conversationLog = []; }

  async init() { this.conversationLog.push({ role: 'assistant', content: 'Hello, I am labour-1.', greeting: true }); }

  async handleMessage(message) {
    const reply = this.replies[message] ?? `about ${message}`;
    this.conversationLog.push({ role: 'user', content: message }, { role: 'assistant', content: reply });
    return reply;
  }

  async finalize() { return { content: this.conversationLog.map((m) => `${m.role}: ${m.content}`).join('\n\n') }; }
}

const fresh = () => { fs.rmSync(DIR, { recursive: true, force: true }); fs.mkdirSync(DIR, { recursive: true }); };

/** One worker of a hire: `says` are the buyer's messages, `why` how it ends. Resolves to what is delivered. */
async function worker(t, { description = 'apples', says = [], why = 'session-ended', replies = {}, chat = [], resume = null, chatDown = false } = {}) {
  const posted = [];
  let onMessage;
  let end;
  const session = { minutes: 60, endsAt: iso(Date.now() + 60 * MIN) };
  const agent = {
    iAddress: 'iSeller', identityName: 'seller@',
    listFiles: async () => ({ data: [] }),
    sendChatMessage: async (_id, text) => { posted.push(text); },
    onChatMessage: (fn) => { onMessage = fn; },
    authenticate: async () => {}, connectChat: async () => {}, joinJobChat: () => {},
    client: {
      getChatMessages: async (_id, { since } = {}) => {
        if (chatDown) throw new Error('503');
        return { data: chat.filter((m) => !since || Date.parse(m.createdAt) > Date.parse(`${since.replace(' ', 'T').replace(/Z?$/, 'Z')}`)).slice(0, 100) };
      },
      getWorkspaceStatus: async () => { throw new Error('none'); },
      pauseJob: async () => {}, getJob: async () => ({ status: 'in_progress', session }), getExtensions: async () => [],
    },
  };
  const job = {
    id: 'job-a-1', description, buyer: 'iBuyer', buyerVerusId: 'iBuyer', amount: '5', currency: 'VRSCTEST', createdAt: iso(T0),
    status: 'in_progress', sellerVerusId: 'iSeller', deliveryHash: null, lifecycle: { idleAutoPause: false }, session, resume,
  };
  const p = jobAgent.processJob(job, agent, 'soul', new Talker(replies), (resolve) => { end = resolve; }, { sessionProbeMs: 0 });
  await flush();
  for (const [i, content] of says.entries()) {
    onMessage('job-a-1', { id: `${why}-${description}-m${i}`, jobId: 'job-a-1', senderVerusId: 'iBuyer', content, createdAt: iso(Date.now()) });
    await flush();
  }
  end(why);
  return { ...(await p), posted };
}

test('all answers in order, however the hire ends; not the greeting, not a status line', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  const replies = { 'are you there?': 'I received your message — one moment while I finish my current thought.', x: 'I could not generate a response.' };
  for (const why of ['session-ended', 'session-time-limit', 'budget-exhausted', 'buyer-end', 'dispatcher-shutdown']) {
    fresh();
    const out = await worker(t, { says: ['pears', 'are you there?', 'x', 'plums'], why, replies });
    assert.equal(out.content, ['about apples', 'about pears', 'about plums'].join(BETWEEN), why);
    assert.equal(out.isUnsaid, false, 'the chat has them');
  }
});

test('one answer alone is delivered as it is', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  fresh();
  assert.equal((await worker(t, {})).content, 'about apples');
});

const resumed = { firstWorkDone: true, greeted: true, unanswered: [], settledIds: [], pollFromMs: T0 };

test('a restart keeps the answers of the worker before', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  fresh();
  await worker(t, { says: ['pears'], why: 'set-aside' });
  assert.equal(fs.statSync(path.join(DIR, 'answers.jsonl')).mode & 0o777, 0o600);
  fs.appendFileSync(path.join(DIR, 'answers.jsonl'), '\n{"id":"torn'); // it died while it wrote
  const out = await worker(t, { says: ['plums'], resume: resumed, chatDown: true });
  assert.equal(out.content, ['about apples', 'about pears', 'about plums'].join(BETWEEN));
});

const line = (n, from, content, more = {}) => ({ id: `c${n}`, senderVerusId: from, content, createdAt: iso(T0 + n * 1000), ...more });

test('a hire that an older version began: its answers come from the chat', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  fresh();
  const chat = [
    line(1, 'iSeller', 'Hi, a greeting that the model wrote.'), line(2, 'iSeller', '(part 1/2)\nfirst half'), line(3, 'iSeller', '(part 2/2)\nsecond half'),
    line(4, 'iBuyer', 'and pears?'), line(5, 'iSeller', 'sealed', { contentEncoding: 'j41-seal-v1' }), line(6, 'iSeller', 'about pears'),
    line(7, 'iSeller', 'The seller is restarting their service. Your hire is not over: it goes on here'),
  ];
  const out = await worker(t, { says: ['plums'], resume: resumed, chat });
  assert.equal(out.content, ['first half\n\nsecond half', 'about pears', 'about plums'].join(BETWEEN));
});

test('a very long hire: the newest answers, and a line about the others', () => {
  fresh();
  const { DeliveryAnswers } = require('../src/delivery-answers.js');
  const book = DeliveryAnswers.open(DIR, { maxBytes: 40 });
  book.add('a', 'a'.repeat(10));
  book.add('b', 'b'.repeat(10));
  assert.match(book.text(), /^a{10}\n\n---\n\nb{10}$/);
  book.add('c', 'c'.repeat(10));
  assert.match(book.text(), /^\(.*1 earlier answer.*chat.*\)\n\n---\n\nb{10}\n\n---\n\nc{10}$/);
  book.add('b', 'again'); // answered once more after a stop in the middle
  assert.match(book.text(), /^a{10}\n\n---\n\nagain\n\n---\n\nc{10}$/);
  book.add('d', 'd'.repeat(100));
  assert.match(book.text(), /3 earlier answers.*\n\n---\n\nd{100}$/, 'the newest always goes along');
});
