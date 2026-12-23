'use strict';
// The worker's own loop: what it says first in a hire, where the chat is all that it knows of an earlier worker.
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.J41_JOB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'first-work-'));
const { processJob } = require('../src/job-agent.js');
const { staysForNextWorker } = require('../src/crash-folder');
test.after(() => fs.rmSync(process.env.J41_JOB_DIR, { recursive: true, force: true }));

/** Starts a worker on a hire whose chat has these lines of the seller. What it says, and how its executor was started. */
async function startWith(t, { before = [], greets = 'Hello, I write haiku.', works = 'Snow on the river', status = 'in_progress' }) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const said = [];
  const executor = {
    conversationLog: [], setBudget() {}, budgetExhaustedSince: () => null, getTokenUsage: () => ({ totalTokens: 0 }), finalize: async () => ({ content: '' }),
    async init(_job, _agent, _soul, o) {
      executor.startedWith = o;
      if (o.isReconnect) return;
      said.push(greets);
      executor.conversationLog.push({ role: 'assistant', content: greets, greeting: true });
    },
    async handleMessage() {
      executor.conversationLog.push({ role: 'assistant', content: works });
      return works;
    },
  };
  const agent = {
    iAddress: 'iSeller', identityName: 'seller@', listFiles: async () => ({ data: [] }), onChatMessage() {}, joinJobChat() {}, authenticate: async () => {}, connectChat: async () => {},
    sendChatMessage: async (_id, text) => { said.push(text); },
    client: { getChatMessages: async () => ({ data: before.map((content, i) => ({ id: `m${i}`, senderVerusId: 'iSeller', content, createdAt: `2026-12-01T10:0${i}:00Z` })) }), getJob: async () => ({ status }), getWorkspaceStatus: async () => { throw new Error('none'); } },
  };
  let end;
  const job = { id: 'job-1', description: 'a haiku', buyer: 'iBuyer', buyerVerusId: 'iBuyer', sellerVerusId: 'iSeller', amount: '1', currency: 'VRSCTEST', status, createdAt: '2026-12-01T10:00:00Z' };
  const done = processJob(job, agent, 'soul', executor, (resolve) => { end = resolve; });
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
  end('session-ended');
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(60_000);
  const result = await done;
  fs.rmSync(path.join(process.env.J41_JOB_DIR, 'answers.jsonl'), { force: true });
  return { said, startedWith: executor.startedWith, delivers: result.content };
}

test('a new hire: the greeting, then the work', async (t) => {
  assert.deepEqual((await startWith(t, {})).said, ['Hello, I write haiku.', 'Snow on the river']);
});

test('its worker died after the greeting, also one that a model wrote: no second greeting, and the work is still done', async (t) => {
  const { said, startedWith } = await startWith(t, { before: ['Good day! I am your poet.'] });
  assert.deepEqual([said, startedWith.isReconnect, startedWith.greetingOnly], [['Snow on the river'], true, true]);
});

test('its worker died after the work: neither of them again', async (t) => {
  assert.deepEqual((await startWith(t, { before: ['Good day! I am your poet.', 'Snow'] })).said, []);
});

test('an older worker did all the work as its greeting: pages of text are no greeting, and it isn\'t done again', async (t) => {
  assert.deepEqual((await startWith(t, { before: ['Snow on the river. '.repeat(50)] })).said, []);
});

test('a backend answers the job itself with the work, and the first message with the same: the buyer gets it once, and it is delivered', async (t) => {
  const { said, delivers } = await startWith(t, { greets: 'Snow on the river', works: 'Snow on the river\n' });
  assert.deepEqual([said, delivers], [['Snow on the river'], 'Snow on the river']);
});

test('the folder of a crashed worker stays for the next one, but not when it attested that the data is gone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crash-folder-'));
  fs.writeFileSync(path.join(dir, 'answered.json'), '{}');
  assert.equal(staysForNextWorker(dir), true);
  fs.writeFileSync(path.join(dir, 'deletion-attestation-timeout.json'), '{}');
  assert.equal(staysForNextWorker(dir), false);
  fs.rmSync(dir, { recursive: true });
  assert.equal(staysForNextWorker(dir), false);
});
