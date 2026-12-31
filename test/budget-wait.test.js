'use strict';
/**
 * 2.40.1, finding 2: a hire whose token budget ran out was delivered in the same second as it asked for more. The README
 * says that it waits for the buyer. Through the real worker loop (processJob), on mock timers.
 */
process.env.NODE_ENV = 'test';
process.env.J41_SCAN_BUYER_CHAT = '0';
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.J41_JOB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-wait-'));
const test = require('node:test');
const assert = require('node:assert/strict');
const { Executor } = require('../src/executors/base.js');
const jobAgent = require('../src/job-agent.js');

const MIN = 60_000;
const T0 = Date.parse('2026-12-23T10:00:00.000Z');
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const iso = (ms) => new Date(ms).toISOString();

/** A model that costs `perAnswer` tokens for each answer. */
class CountedExecutor extends Executor {
  constructor(perAnswer) { super(); this.perAnswer = perAnswer; this.conversationLog = []; this.calls = []; }

  async init() { this.conversationLog.push({ role: 'assistant', content: 'Hello, I am labour-1.', greeting: true }); }

  async handleMessage(message) {
    this.calls.push(message);
    const reply = `answer ${this.calls.length} to: ${message}`;
    this._trackUsage({ prompt_tokens: this.perAnswer - 100, completion_tokens: 100, total_tokens: this.perAnswer });
    this.conversationLog.push({ role: 'user', content: message }, { role: 'assistant', content: reply });
    return reply;
  }

  async finalize() { this.finalized = (this.finalized || 0) + 1; return { content: this.conversationLog.map((m) => `${m.role}: ${m.content}`).join('\n\n') }; }
}

/** `list`: what Junction41 answers for the extensions of this job, changed by the test. */
function world({ perAnswer = 30_000, rate = '1', minutes = 60, status = 'in_progress', requestMore } = {}) {
  process.env.J41_LLM_MODEL = 'nvidia/nemotron-3-ultra-550b-a55b';
  if (rate) { process.env.J41_VRSC_USD_RATE = rate; process.env.J41_VRSC_USD_RATE_AT = String(T0); } else delete process.env.J41_VRSC_USD_RATE;
  process.env.J41_VRSC_RATE_MAX_AGE_MS = String(24 * 60 * MIN);
  fs.rmSync(process.env.J41_JOB_DIR, { recursive: true, force: true });
  fs.mkdirSync(process.env.J41_JOB_DIR, { recursive: true });
  const w = { chat: [], asked: [], list: [], onMessage: null, reads: 0 };
  const executor = new CountedExecutor(perAnswer);
  const session = { minutes, endsAt: iso(T0 + minutes * MIN) };
  const agent = {
    iAddress: 'iSeller', identityName: 'seller@',
    listFiles: async () => ({ data: [] }),
    sendChatMessage: async (_id, text) => { w.chat.push(text); },
    onChatMessage: (fn) => { w.onMessage = fn; },
    authenticate: async () => {}, connectChat: async () => {}, joinJobChat: () => {},
    client: {
      getChatMessages: async () => ({ data: [] }),
      getWorkspaceStatus: async () => { throw new Error('none'); },
      pauseJob: async () => { w.paused = true; },
      getJob: async () => ({ status, session }),
      getExtensions: async () => { w.reads += 1; return w.list; },
    },
    requestMore: requestMore || (async (_job, { what, amount, reason: said, estimatedTokens: tokens }) => {
      assert.equal(what, 'time');
      w.why = said;
      w.asked.push({ amount, tokens });
      const row = { id: `ext-${w.asked.length}`, requester: 'iSeller', status: 'pending', kind: 'extension', amount, createdAt: iso(Date.now()) };
      w.list = [...w.list, row];
      return row;
    }),
  };
  const job = {
    id: 'job-budget-1', description: 'Which apple for a pie?', buyer: 'iBuyer', buyerVerusId: 'iBuyer', amount: '0.05', currency: 'VRSCTEST',
    status: 'in_progress', sellerVerusId: 'iSeller', deliveryHash: null, lifecycle: { idleAutoPause: false }, session,
  };
  return Object.assign(w, { executor, agent, job });
}

async function run(t, w) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  let end;
  const r = { done: false };
  r.p = jobAgent.processJob(w.job, w.agent, 'soul', w.executor, (resolve) => { end = resolve; }, { sessionProbeMs: 0 })
    .then((out) => { r.done = true; return out; });
  await flush();
  r.end = (why) => end(why);
  r.advance = async (ms, step = 5_000) => {
    for (let left = ms; left > 0; left -= step) { t.mock.timers.tick(Math.min(step, left)); await flush(); }
  };
  let n = 0;
  r.says = async (content) => { w.onMessage('job-budget-1', { id: `m${++n}`, jobId: 'job-budget-1', senderVerusId: 'iBuyer', content, createdAt: iso(Date.now()) }); await flush(); };
  r.answered = () => w.chat.filter((c) => /^answer /.test(c)).length;
  return r;
}

const reason = () => jobAgent.__sessionState().reason;

test('the budget runs out: the hire asks for more, waits ten minutes, and only then delivers, once', async (t) => {
  const w = world();
  const r = await run(t, w);
  await r.says('And which sugar?'); // 60,000 of 50,000 tokens
  assert.equal(r.answered(), 2, 'both were answered');
  assert.equal(w.asked.length, 1, 'more was asked for');
  assert.equal(r.done, false, 'not delivered in the same second');
  const [{ amount }] = w.asked;
  const asIs = 'Nothing in the listing promises a number of tokens. If you say no, or nothing within 10 minutes, you get the work as it is now.';
  assert.equal(w.why, `The seller's program asks for ${amount} VRSCTEST more to go on. ${asIs}`);
  assert.deepEqual(w.chat.filter((c) => c.includes(asIs)), [`I ask you for ${amount} VRSCTEST more to go on, and I pause here. Once it is approved and paid, I go on where we are. ${asIs} The pause costs nothing.`], 'the buyer is told once');
  await r.advance(9 * MIN);
  assert.equal(r.done, false, 'still waiting');
  await r.advance(1.5 * MIN);
  assert.equal(r.done, true);
  await r.p;
  assert.equal(reason(), 'budget-exhausted');
  assert.equal(w.executor.finalized, 1, 'delivered once');
  assert.equal(w.executor.calls.length, 2, 'the model was not called while waiting');
  assert.equal(w.asked.length, 1, 'and nothing was asked for twice');
  assert.ok(w.chat.includes('Nobody approved and paid more in time. You get the work as it is now.'));
  assert.doesNotMatch([w.why, ...w.chat].join('\n'), /budget|\d+ (more )?tokens/i, 'nobody told the buyer of a budget before they paid');
});

test('approved and paid: the hire goes on, and what the buyer wrote meanwhile is answered', async (t) => {
  const w = world();
  const r = await run(t, w);
  await r.says('And which sugar?');
  await r.says('Are you there?');
  assert.equal(r.answered(), 2, 'no answer without a budget');
  assert.equal(w.executor.calls.length, 2, 'and no cost');
  await r.advance(5 * MIN);
  w.list = [{ ...w.list[0], status: 'paid' }];
  w.executor.increaseBudget(50_000); // what `budget_increased` does
  await flush();
  assert.equal(r.answered(), 3);
  assert.match(w.chat.at(-1), /^answer 3 to: Are you there\?$/);
  await r.advance(20 * MIN);
  assert.equal(r.done, false, 'it runs to its end');
  r.end('end-session-request');
  await r.p;
});

test('approved but not paid yet: it waits for the payment, ten minutes from the approval', async (t) => {
  const w = world();
  const r = await run(t, w);
  await r.says('And which sugar?');
  await r.advance(8 * MIN);
  w.list = [{ ...w.list[0], status: 'approved' }];
  await r.advance(8 * MIN);
  assert.equal(r.done, false);
  await r.advance(3 * MIN);
  assert.equal(r.done, true);
});

test('paid, and still no room: the buyer is asked again and told so, and the time starts anew', async (t) => {
  const w = world({ perAnswer: 45_000 }); // asked at 45,000 of 50,000, before the next answer took it to 90,000
  const r = await run(t, w);
  await r.says('And which sugar?');
  await r.says('Are you there?');
  assert.deepEqual(w.asked.map((a) => a.tokens), [25_000]);
  await r.advance(8 * MIN);
  w.list = [{ ...w.list[0], status: 'approved' }];
  await r.advance(7 * MIN);
  w.list = [{ ...w.list[0], status: 'paid' }];
  w.executor.increaseBudget(25_000); // 75,000 of which 90,000 are used
  await flush();
  assert.equal(r.answered(), 2);
  await r.advance(9 * MIN);
  assert.equal(r.done, false, 'who has just paid is not cut off by the time before');
  assert.deepEqual(w.asked.map((a) => a.tokens), [25_000, 52_500], 'the second request covers what is over');
  assert.equal(w.chat.filter((c) => /more to go on, and I pause here/.test(c)).length, 2, 'and the buyer is told of it');
  w.executor.increaseBudget(52_500);
  await flush();
  assert.ok(w.chat.includes('answer 3 to: Are you there?'));
  r.end('end-session-request');
  await r.p;
});

test('refused: it delivers at once', async (t) => {
  const w = world();
  const r = await run(t, w);
  await r.says('And which sugar?');
  w.list = [{ ...w.list[0], status: 'rejected' }];
  await r.advance(30_000);
  assert.equal(r.done, true);
  assert.equal(reason(), 'budget-exhausted');
  assert.ok(w.chat.includes('You said no to paying more. You get the work as it is now.'));
});

test('an extension that was refused before this one does not count as the answer to this one', async (t) => {
  const w = world();
  w.list = [{ id: 'old', requester: 'iSeller', status: 'rejected', kind: 'extension', createdAt: iso(T0 - MIN) }];
  const r = await run(t, w);
  await r.says('And which sugar?');
  await r.advance(5 * MIN);
  assert.equal(r.done, false);
  r.end('end-session-request');
  await r.p;
});

test('the buyer ends the session, the paid time ends, the dispatcher stops: the wait is over at once', async (t) => {
  const w = world();
  const r = await run(t, w);
  await r.says('And which sugar?');
  await r.says('Hello?');
  r.end('end-session-request');
  await flush();
  assert.equal(r.done, true);
  assert.equal(reason(), 'end-session-request');
  t.mock.timers.reset();

  const w2 = world({ minutes: 5 });
  const r2 = await run(t, w2);
  await r2.says('And which sugar?');
  await r2.advance(5 * MIN + 5_000);
  assert.equal(r2.done, true);
  assert.equal(reason(), 'session-ended');
  t.mock.timers.reset();

  const w3 = world();
  const r3 = await run(t, w3);
  await r3.says('And which sugar?');
  await r3.says('Hello?');
  r3.end('set-aside');
  await flush();
  assert.deepEqual(await r3.p, { setAside: true }, 'the open message is no reason to stay');
});

test('nobody can be asked (no rate, or Junction41 refuses the request): it delivers at once, as before', async (t) => {
  const w = world({ rate: null });
  const r = await run(t, w);
  await r.says('And which sugar?');
  await r.advance(10_000);
  assert.equal(r.done, true);
  assert.equal(w.asked.length, 0);
  assert.ok(w.chat.includes('My program can\'t do more for this price. You get the work as it is now.'));
  t.mock.timers.reset();

  const w2 = world({ requestMore: async () => { throw Object.assign(new Error('Extension amount exceeds'), { statusCode: 400 }); } });
  const r2 = await run(t, w2);
  await r2.says('And which sugar?');
  await r2.advance(10_000);
  assert.equal(r2.done, true);
});

test('Junction41 does not answer the request: it is sent again, and the hire waits', async (t) => {
  let n = 0;
  const w = world({ requestMore: async () => { n += 1; throw Object.assign(new Error('fetch failed'), {}); } });
  const r = await run(t, w);
  await r.says('And which sugar?');
  await r.advance(3 * MIN);
  assert.equal(r.done, false);
  assert.ok(n >= 2, `asked again (${n})`);
  r.end('end-session-request');
  await r.p;
});

test('a greeting that takes the whole budget: the first work waits too, and is done once there is more', async (t) => {
  const w = world();
  w.executor.init = async function init() { this._trackUsage({ prompt_tokens: 1, completion_tokens: 1, total_tokens: 50_000 }); };
  const r = await run(t, w);
  assert.equal(w.executor.calls.length, 0, 'no work without a budget');
  assert.equal(w.asked.length, 1);
  assert.equal(r.done, false);
  w.executor.increaseBudget(90_000);
  await flush();
  assert.deepEqual(w.executor.calls, ['Which apple for a pie?']);
  assert.equal(r.answered(), 1);
  r.end('end-session-request');
  await r.p;
});

test('a hire that idles out is not closed while it waits for the buyer', async (t) => {
  const w = world();
  w.job.lifecycle = { idleTimeout: 8 };
  w.job.session = null;
  const r = await run(t, w);
  await r.says('And which sugar?');
  await r.advance(9 * MIN);
  assert.equal(r.done, false);
  assert.equal(w.paused, undefined);
  r.end('end-session-request');
  await r.p;
});

test('the request says what the hire paid for its tokens', async (t) => {
  const w = world();
  const r = await run(t, w);
  await r.says('And which sugar?');
  assert.deepEqual(w.asked, [{ amount: 0.035, tokens: 35_000 }], "half the budget again, and the 10,000 that the last answer went over");
  r.end('end-session-request');
  await r.p;
});
