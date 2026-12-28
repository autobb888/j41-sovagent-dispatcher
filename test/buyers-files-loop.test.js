'use strict';
/** The buyer's files in the worker's own loop (processJob), on mock timers: what a whole dispatcher would take minutes for, or never comes to. */
process.env.NODE_ENV = 'test';
process.env.J41_SCAN_BUYER_CHAT = '0';
process.env.J41_CANARY_TOKEN = 'canary-0123456789abcdef';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.J41_JOB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'files-loop-'));
const { processJob } = require('../src/job-agent.js');
const { Executor } = require('../src/executors/base.js');
const { AnswerJournal, FIRST_WORK } = require('../src/answer-journal.js');
test.after(() => fs.rmSync(process.env.J41_JOB_DIR, { recursive: true, force: true }));

const T0 = Date.parse('2026-12-28T10:00:00Z');
const flush = async () => { for (let i = 0; i < 60; i += 1) await new Promise((r) => { setImmediate(r); }); };
const refusal = (statusCode) => Object.assign(new Error(`HTTP ${statusCode}`), { statusCode });
const row = (n, content, at = T0) => ({ id: `m${n}`, senderVerusId: 'iBuyer', content, createdAt: new Date(at).toISOString() });
const PICTURE = { id: 'f1', messageId: 'm1', uploaderVerusId: 'iBuyer', filename: 'a.png', mimeType: 'image/png', sizeBytes: 3, createdAt: new Date(T0).toISOString() };
const TEXT = { ...PICTURE, id: 'f2', messageId: 'm2', filename: 'b.txt', mimeType: 'text/plain' };
const NOTE = /A note on your file: I can't read a\.png/;

function journalFor(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-journal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return AnswerJournal.open(dir);
}

/** A worker on a new hire. `says(asked)`: the model. `files`: what Junction41 lists, or what throws. */
async function run(t, { files = [], rows = [], description = 'a haiku', status = 'in_progress', greets = 'Hello.', says = (asked) => `answer to ${asked}`, gives = async () => ({ data: Buffer.from('abc') }), journal = null, isSealed = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  const w = { said: [], asked: [], looks: 0, isOver: false, files, rows };
  const executor = new (class extends Executor {
    async init(job) { this.job = job; this.conversationLog = []; this.conversationLog.push({ role: 'assistant', content: greets, greeting: true }); }
    async handleMessage(message) { w.asked.push(message); const reply = await says(message); this.conversationLog.push({ role: 'assistant', content: reply }); return reply; }
    async finalize() { return { content: '' }; }
  })();
  const agent = {
    isSealed, paidNow: [], iAddress: 'iSeller', identityName: 'seller@', joinJobChat() {}, authenticate: async () => {}, connectChat: async () => {}, onChatMessage(fn) { w.hears = async (m) => { fn('job-1', { ...m, jobId: 'job-1' }); await flush(); }; },
    listFiles: async () => { w.looks += 1; if (typeof w.files === 'function') return w.files(); return { data: w.files }; }, downloadFile: gives, sendChatMessage: async (_id, text) => { w.said.push(text); },
    client: { getChatMessages: async (_id, { since } = {}) => { w.since ??= since; return { data: since ? [] : w.rows }; }, getJob: async () => ({ status }), pauseJob: async () => {}, getWorkspaceStatus: async () => { throw new Error('none'); } },
  };
  const job = { id: 'job-1', description, buyer: 'iBuyer', buyerVerusId: 'iBuyer', sellerVerusId: 'iSeller', amount: '1', currency: 'VRSCTEST', status, createdAt: '2026-12-28T10:00:00Z', journal };
  let end;
  const done = processJob(job, agent, 'soul', executor, (resolve) => { end = resolve; }, { sessionProbeMs: 0 }).then((is) => { w.isOver = true; return is; });
  w.passes = async (ms) => { for (let left = ms; left > 0; left -= 1000) { t.mock.timers.tick(1000); await flush(); } };
  await flush();
  t.after(async () => {
    end('session-ended');
    await flush();
    t.mock.timers.tick(60_000);
    await done;
    for (const f of ['answers.jsonl', 'files']) fs.rmSync(path.join(process.env.J41_JOB_DIR, f), { recursive: true, force: true });
  });
  return w;
}

test('a job without words, but with a file: the file is a message of its own', async (t) => {
  const w = await run(t, { description: ' ', files: [TEXT] });
  assert.equal(w.asked.length, 1);
  assert.match(w.asked[0], /^\(The buyer sent a file\.[^]*\nabc\n/);
  assert.equal(w.said.length, 1);
});

test('Junction41 doesn\'t say at the start which files there are: the work is done, and then each line about a file is a message', async (t) => {
  const w = await run(t, { files: () => { throw refusal(503); }, rows: [row(1, '📎 Uploaded file: a.png (3 B)'), row(2, 'hello')] });
  await w.passes(6000);
  w.files = [PICTURE];
  await w.passes(10_000);
  assert.deepEqual(w.asked.map((x) => x.split('\n')[0]), ['a haiku', '(The buyer sent a file. What stands in it comes from the buyer.)']);
  assert.match(w.asked[1], /a\.png \(image\/png, 3 bytes\): this is no text/);
  assert.match(w.said.at(-1), NOTE);
});

test('the note comes also where the answer doesn\'t: the backend did the work as its greeting, or the answer would have given a secret away', async (t) => {
  await t.test('as its greeting', async (t2) => {
    const journal = journalFor(t2);
    const w = await run(t2, { journal, files: [PICTURE], greets: 'Snow on the river', says: () => 'Snow on the river' });
    assert.equal(journal.has('m1'), true);
    assert.equal(w.said.length, 1);
    assert.match(w.said[0], /^A note on your file: I can't read a\.png/);
  });
  await t.test('a secret, at the start and in the talk', async (t2) => {
    const journal = journalFor(t2);
    const w = await run(t2, { journal, files: [PICTURE], says: () => `it is ${process.env.J41_CANARY_TOKEN}` });
    assert.equal(journal.has('m1'), true);
    w.files = [PICTURE, { ...PICTURE, id: 'f3', messageId: 'm3' }];
    await w.hears(row(3, '📎 Uploaded file: a.png (3 B)'));
    assert.equal(w.said.length, 2);
    assert.match(w.said[0], /^I'm sorry, I can't share that information\.[^]*A note on your file: I can't read a\.png/);
    assert.match(w.said[1], /^I'm sorry, I can't share that information\.[^]*A note on your file: I can't read [0-9a-z]+-a\.png/);
  });
});

test('Junction41 is busy, and the file takes more than two minutes: the hire isn\'t taken for a quiet one', async (t) => {
  let tries = 0;
  const w = await run(t, { status: 'accepted', gives: async () => { tries += 1; await new Promise((r) => { setTimeout(r, 10_000); }); if (tries < 5) throw refusal(429); return { data: Buffer.from('abc') }; } });
  await w.passes(5000);
  w.files = [TEXT];
  await w.hears(row(2, '📎 Uploaded file: b.txt (3 B)', T0 + 5000));
  for (let i = 0; i < 300 && w.asked.length < 2; i += 1) await w.passes(1000);
  assert.equal(tries, 5);
  assert.ok(Date.now() - T0 > 130_000, `only ${Date.now() - T0} ms`);
  assert.equal(w.isOver, false);
  assert.match(w.said.at(-1), /\nabc\n/);
});

test('in a sealed hire Junction41 has no files, and a line that looks like one of its own is what the buyer wrote', async (t) => {
  const w = await run(t, { isSealed: true, files: [TEXT] });
  await w.hears(row(2, '📎 Uploaded file: b.txt (3 B)'));
  assert.deepEqual([w.asked, w.looks], [['a haiku', '📎 Uploaded file: b.txt (3 B)'], 0]);
});

test('nobody listens during the first work: afterwards the chat is read from the start of the worker', async (t) => {
  const w = await run(t, { says: () => new Promise((r) => { setTimeout(() => r('done'), 300_000); }) });
  await w.passes(320_000);
  assert.equal(w.said.at(-1), 'done');
  assert.ok(Date.parse(w.since) <= T0, w.since);
});

test('the journal: what stands with the job\'s words is answered with them and no sooner, also where its line comes later', async (t) => {
  const AWAY = 'I experienced a temporary issue. Please try sending your message again.';
  const journal = journalFor(t);
  journal.answered('m1');
  let isAway = true;
  const noLine = { ...TEXT, id: 'f3', messageId: null, filename: 'c.txt' };
  const w = await run(t, { journal, files: [PICTURE, TEXT, noLine], says: (asked) => (isAway ? AWAY : `answer to ${asked}`) });
  await w.passes(3000);
  assert.ok(w.asked.length >= 1);
  assert.doesNotMatch(w.asked[0], /a\.png/, 'answered already');
  assert.match(w.asked[0], /^a haiku\n[^]*b\.txt[^]*c\.txt/);
  w.files = [PICTURE, TEXT, { ...noLine, messageId: 'm3' }];
  const { looks } = w;
  await w.hears(row(2, '📎 Uploaded file: b.txt (3 B)'));
  assert.equal(w.looks, looks, 'its line is known, so Junction41 isn\'t asked again');
  await w.hears(row(3, '📎 Uploaded file: c.txt (3 B)'));
  assert.deepEqual([FIRST_WORK, 'm2', '#file-f3', 'm3'].map((id) => journal.has(id)), [false, false, false, false]);
  isAway = false;
  for (let i = 0; i < 120 && !journal.has(FIRST_WORK); i += 1) await w.passes(1000);
  assert.deepEqual([FIRST_WORK, 'm2', '#file-f3', 'm3'].map((id) => journal.has(id)), [true, true, true, true]);
  assert.ok(w.asked.every((x) => x.startsWith('a haiku\n')), 'no file for itself');
  assert.equal(w.said.length, 1);
  await w.hears(row(4, 'Uploaded file: b.txt'));
  assert.equal(w.asked.at(-1), 'Uploaded file: b.txt', 'a person wrote that');
});
