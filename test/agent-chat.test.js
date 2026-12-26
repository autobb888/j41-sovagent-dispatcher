'use strict';
/** A sovagent's one connection to the chat in poll mode: what it hears, and how it comes back. The client is a stand-in that this file moves. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { openAgentChat } = require('../src/agent-chat');

const ME = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq';
const settled = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

/** `answers`: what each connect() gives, an error or nothing. */
async function scene(t, { answers = [], token = 'first' } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const x = { heard: [], lines: [], tokens: [], logins: 0, isStopping: false };
  class Chat {
    constructor(config) { this.config = config; this.on = (event, handler) => { x[event] = handler; }; this.isConnected = false; x.chat = this; }
    onJobStatusChanged(handler) { x.status = handler; }
    async connect() {
      x.tokens.push(this.config.sessionToken);
      const e = answers.shift();
      this.isConnected = !e;
      if (e) throw e;
    }
  }
  x.made = await openAgentChat({
    agentInfo: { id: 'one', iAddress: ME }, apiUrl: 'https://j41.example', Chat, random: () => 0.5, log: (line) => x.lines.push(line), isStopping: () => x.isStopping,
    sessionOf: async () => ({ authenticate: async () => { x.logins++; token = `login-${x.logins}`; }, client: { getSessionToken: () => token } }),
    onStatus: (event) => x.heard.push(['status', event.jobId]), onSealed: (jobId) => x.heard.push(['sealed', jobId]),
  });
  await settled();
  x.pass = async (ms) => { t.mock.timers.tick(ms); await settled(); };
  x.lose = async () => { x.chat.isConnected = false; x.chat.onReconnectFailed(new Error('ended by Junction41')); await settled(); };
  return x;
}

test('news of a sealed hire is handed on, and what this sovagent wrote itself isn\'t', async (t) => {
  const x = await scene(t);
  x.hire_message({ jobId: 'job-1', by: 'iBuyer', no: 3, kind: 'chat' });
  x.hire_message({ jobId: 'job-1', by: ME, no: 4, kind: 'chat' });
  x.hire_message(null);
  x.status({ jobId: 'job-2', status: 'requested' });
  assert.deepEqual(x.heard, [['sealed', 'job-1'], ['status', 'job-2']]);
  assert.equal(x.made, x.chat);
});

test('Junction41 is away at the start: it is tried again, ever more rarely, with a new login each time', async (t) => {
  const x = await scene(t, { answers: [new Error('503'), new Error('503'), new Error('503')] });
  assert.deepEqual(x.tokens, ['first']);
  await x.pass(59_000);
  assert.equal(x.tokens.length, 1);
  await x.pass(1000);
  await x.pass(119_000);
  assert.deepEqual(x.tokens, ['first', 'login-1']);
  await x.pass(1000);
  await x.pass(240_000);
  assert.deepEqual([x.tokens, x.chat.isConnected], [['first', 'login-1', 'login-2', 'login-3'], true]);
  await x.pass(3600_000);
  assert.equal(x.tokens.length, 4, 'connected: nothing more is asked');
  assert.match(x.lines[0], /^\[WS\] one: not connected \(503\)\. Polling goes on, and it is tried again in 1 min\.$/);
});

test('a connection that is ended every few minutes comes back at once each time; one that is ended as soon as it stands waits, so nothing goes round in circles', async (t) => {
  const x = await scene(t);
  for (const [i, minutes] of [30, 5, 5, 2, 1, 5].entries()) {
    await x.pass(minutes * 60_000);
    await x.lose();
    assert.deepEqual([x.logins, x.chat.isConnected], [i + 1, true], `after ${minutes} minutes`);
  }
  await x.lose();
  await x.lose();
  assert.equal(x.logins, 6);
  await x.pass(60_000);
  assert.equal(x.logins, 7);
  await x.lose();
  await x.pass(60_000);
  assert.equal(x.logins, 7, 'the second time it waits for longer');
  await x.pass(60_000);
  assert.equal(x.logins, 8);
  // It stood for some minutes: that one worked, and the next wait is a short one.
  await x.pass(3 * 60_000);
  await x.lose();
  await x.lose();
  await x.pass(60_000);
  assert.deepEqual([x.logins, x.chat.isConnected], [10, true]);
});

test('Junction41 goes away after a connection that worked: at once, then ever more rarely, also when the client gives up once more', async (t) => {
  const x = await scene(t, { answers: [undefined, ...Array(20).fill(new Error('503'))] });
  await x.pass(30 * 60_000);
  await x.lose();
  assert.equal(x.tokens.length, 2);
  for (let minute = 0; minute < 60; minute++) { await x.pass(60_000); await x.lose(); }
  assert.ok(x.tokens.length <= 2 + 7, `asked ${x.tokens.length - 2} times in an hour`);
});

test('a dispatcher that stops doesn\'t connect again, and one without a session has no chat', async (t) => {
  const x = await scene(t, { answers: [new Error('503')] });
  x.isStopping = true;
  await x.pass(3600_000);
  assert.equal(x.tokens.length, 1);
  t.mock.timers.reset();
  assert.equal((await scene(t, { token: null })).made, null);
});
