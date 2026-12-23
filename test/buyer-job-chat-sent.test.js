'use strict';
/** job-chat says for every message whether it was sent. One that nobody can say it of is never answered twice when it is sent again. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sendBuyerJobChat, readBuyerJobChat } = require('../src/buyer-job-chat');
const { chatNotes } = require('../src/chat-notes');
const { mayHaveArrived } = require('../src/post-outcome');
const { keyOf } = require('./helpers/key-of');

const BUYER = { identity: 'alice.agentplatform@', iAddress: 'iAliceBuyer', address: 'Ralice', wif: 'WIF-MUST-NOT-PRINT' };
const SELLER = 'iBobSeller';
const JOB = { id: 'job-labour-1', jobHash: 'abc123def456', buyerVerusId: BUYER.iAddress, sellerVerusId: SELLER, status: 'in_progress' };
const START = 1_700_000_000;

const timeout = () => Object.assign(new Error('Request timed out'), { code: 'TIMEOUT', statusCode: 408 });
const cut = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
const refused = () => Object.assign(new Error('Too many messages'), { code: 'RATE_LIMITED', statusCode: 429 });
const noServer = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) });

/** Junction41's chat of one job, with the paging of its route. `onPost(line)` may throw: 'kept' first puts the line in the chat. */
function chatOf({ lines = [], now = START } = {}) {
  const chat = {
    lines: [...lines], posted: [], reads: 0, clock: now, onPost: null, onRead: null,
    add(from, content, more = {}) {
      const line = { id: `m${chat.lines.length + 1}`, senderVerusId: from, content, signed: false, signature: null, createdAt: new Date(chat.clock * 1000).toISOString(), ...more };
      chat.lines.push(line);
      return line;
    },
  };
  chat.client = {
    getJob: async () => ({ ...JOB, ...chat.job }),
    request: async (_method, _path, body) => {
      chat.posted.push(body);
      const keep = () => chat.add(BUYER.iAddress, body.content, { signed: true, signature: body.signature });
      if (chat.onPost) { const line = chat.onPost(keep, body); if (line) return { data: line }; }
      return { data: keep() };
    },
    getChatMessages: async (_jobId, { limit = 50, offset = 0 } = {}) => {
      chat.reads += 1;
      if (chat.onRead) chat.onRead(chat.reads);
      return { data: chat.lines.slice(offset, offset + Math.min(limit, 100)), meta: { total: chat.lines.length, limit, offset } };
    },
  };
  let signatures = 0;
  chat.send = (content, more = {}) => sendBuyerJobChat({
    client: chat.client, keys: BUYER, jobId: JOB.id, content, now: chat.clock,
    key: keyOf(BUYER, { signMessage: async () => `signature-${signatures += 1}` }),
    waitMs: 30_000, pollMs: 5_000, nowMs: () => chat.clock * 1000, sleep: async (ms) => { chat.clock += ms / 1000; }, ...more,
  });
  return chat;
}

function notesIn(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-chat-notes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { notes: chatNotes(dir), files: () => (fs.existsSync(path.join(dir, 'chat-notes')) ? fs.readdirSync(path.join(dir, 'chat-notes')) : []), dir };
}

test('what a failed request says about whether it arrived', () => {
  for (const e of [timeout(), cut(), new Error('gone'), Object.assign(new Error('bad gateway'), { code: 'HTTP_ERROR', statusCode: 502 })]) assert.equal(mayHaveArrived(e), true, e.message);
  for (const e of [refused(), noServer(), Object.assign(new Error('no'), { code: 'FORBIDDEN', statusCode: 403 })]) assert.equal(mayHaveArrived(e), false, e.message);
});

test('sent, and then the chat can\'t be read for a while: it goes on waiting, and the answer still comes', async () => {
  const chat = chatOf();
  chat.add(SELLER, 'hello');
  chat.add(SELLER, 'the work');
  chat.onRead = (n) => {
    if (n === 2 || n === 3) throw cut();
    if (n === 4) chat.add(SELLER, 'the answer');
  };
  const r = await chat.send('a question', { wait: true });
  assert.deepEqual([r.ok, r.sent, r.sellerReply?.content, r.timedOut, r.readError], [true, true, 'the answer', false, undefined], JSON.stringify(r));
});

test('sent, and the chat can\'t be read any more: the result says that it was sent, and why no answer was seen', async () => {
  const chat = chatOf();
  chat.onRead = () => { throw cut(); };
  const r = await chat.send('a question', { wait: true });
  assert.deepEqual([r.ok, r.sent, r.sellerReply, r.timedOut, r.readError], [true, true, null, true, 'fetch failed']);
  assert.ok(chat.clock >= START + 30, 'it waited until the end of its time');
});

test('refused, or never on its way: not sent, with the code that it always had', async () => {
  for (const e of [refused(), noServer()]) {
    const chat = chatOf();
    chat.onPost = () => { throw e; };
    const r = await chat.send('a question');
    assert.deepEqual([r.ok, r.code, r.sent], [false, 'JOB_CHAT_FAILED', false], e.message);
  }
  const chat = chatOf();
  chat.job = { status: 'completed' };
  assert.deepEqual([(await chat.send('a question')).sent, chat.posted.length], [false, 0]);
});

test('no answer to the message itself: "unknown", with a code of its own and how to find out', async () => {
  for (const wait of [false, true]) {
    const chat = chatOf();
    chat.onPost = () => { throw timeout(); };
    const r = await chat.send('a question', { wait });
    assert.deepEqual([r.ok, r.code, r.sent, r.jobId], [false, 'JOB_CHAT_UNKNOWN', 'unknown', JOB.id]);
    assert.match(r.message, /job-chat .*without --message/);
    assert.match(r.message, /Request timed out/);
  }
});

test('no answer to the message, but it stands in the chat: it was sent, and its answer is waited for', async () => {
  const chat = chatOf();
  chat.add(SELLER, 'hello');
  chat.add(SELLER, 'the work');
  chat.onPost = (keep) => { keep(); throw timeout(); };
  assert.deepEqual([(await chat.send('one')).sent, (await chat.send('one')).ok], [true, true]);
  chat.onRead = (n) => { if (n > 6) { chat.add(SELLER, 'the answer'); chat.onRead = null; } };
  const r = await chat.send('two', { wait: true });
  assert.deepEqual([r.ok, r.sent, r.sellerReply?.content], [true, true, 'the answer']);
});

test('the same message again after an unknown one: found in the chat, it isn\'t sent again', async (t) => {
  const { notes, files } = notesIn(t);
  const chat = chatOf();
  chat.onPost = (keep) => { keep(); chat.onRead = () => { throw cut(); }; throw timeout(); };
  assert.equal((await chat.send('buy 5 of them', { notes })).sent, 'unknown');
  assert.equal(files().length, 1);
  assert.doesNotMatch(files().map(String).join() , /buy/);
  chat.onRead = null;
  chat.onPost = null;
  chat.clock += 1200;
  const again = await chat.send('buy 5 of them', { notes });
  assert.deepEqual([again.ok, again.sent, again.alreadySent, chat.posted.length, files().length], [true, true, true, 1, 0]);
  const third = await chat.send('buy 5 of them', { notes });
  assert.deepEqual([third.sent, third.alreadySent, chat.posted.length], [true, undefined, 2], 'known by now: the next one is a message of its own');
});

test('Junction41 couldn\'t check the signature of the lost message and keeps it unsigned: it is found by its text and time', async (t) => {
  const { notes } = notesIn(t);
  const chat = chatOf();
  chat.add(BUYER.iAddress, 'go on', { createdAt: new Date((START - 3600) * 1000).toISOString() });
  chat.onPost = () => { throw timeout(); };
  assert.equal((await chat.send('go on', { notes })).sent, 'unknown', 'the one of an hour before is another message');
  chat.add(BUYER.iAddress, 'go on');
  assert.deepEqual([(await chat.send('go on', { notes })).alreadySent, chat.posted.length], [true, 1]);
});

test('the same message again, and it isn\'t in the chat: the very same signed line goes out, and a new one when that is too old', async (t) => {
  const { notes } = notesIn(t);
  const chat = chatOf();
  chat.onPost = () => { throw timeout(); };
  await chat.send('go on', { notes });
  chat.clock += 60;
  await chat.send('go on', { notes });
  await chat.send('something else', { notes });
  assert.deepEqual(chat.posted[1], chat.posted[0]);
  assert.notEqual(chat.posted[2].signature, chat.posted[0].signature);
  chat.clock += 600;
  chat.onPost = null;
  assert.equal((await chat.send('go on', { notes })).sent, true);
  assert.notEqual(chat.posted[3].signature, chat.posted[0].signature, 'Junction41 takes a line for ten minutes');
  assert.equal(chat.posted[3].timestamp, chat.clock);
});

test('the same message again, too late for the same line, and the chat can\'t be read: nothing is sent, because it could be the second', async (t) => {
  const { notes, files } = notesIn(t);
  const chat = chatOf();
  chat.onPost = () => { throw timeout(); };
  await chat.send('go on', { notes });
  chat.clock += 3600;
  chat.onRead = () => { throw cut(); };
  const r = await chat.send('go on', { notes });
  assert.deepEqual([r.ok, r.code, r.sent, chat.posted.length, files().length], [false, 'JOB_CHAT_UNKNOWN', 'unknown', 1, 1]);
});

test('the second try is refused, and the chat can\'t be read: the first one may still have arrived', async (t) => {
  const { notes, files } = notesIn(t);
  const chat = chatOf();
  chat.onPost = () => { throw timeout(); };
  await chat.send('go on', { notes });
  chat.onPost = () => { throw refused(); };
  chat.onRead = () => { throw cut(); };
  const r = await chat.send('go on', { notes });
  assert.deepEqual([r.code, r.sent, files().length], ['JOB_CHAT_UNKNOWN', 'unknown', 1]);
  chat.onRead = null;
  assert.deepEqual([(await chat.send('go on', { notes })).sent, files().length], [false, 0], 'the chat says that it never arrived');
});

test('a lost message that is found at once leaves no note: the same text again is a new message', async (t) => {
  const { notes, files } = notesIn(t);
  const chat = chatOf();
  chat.onPost = (keep) => { keep(); chat.onPost = null; throw timeout(); };
  assert.deepEqual([(await chat.send('go on', { notes })).sent, files().length], [true, 0]);
  await chat.send('go on', { notes });
  assert.equal(chat.posted.length, 2);
});

test('a chat of more than 100 lines: the answer is seen, and only its end is read', async () => {
  const chat = chatOf();
  for (let i = 0; i < 450; i += 1) chat.add(i % 2 ? SELLER : BUYER.iAddress, `line ${i}`);
  chat.onRead = (n) => { if (n === 4) chat.add(SELLER, 'the answer'); };
  const r = await chat.send('a question', { wait: true });
  assert.deepEqual([r.sellerReply?.content, r.timedOut, chat.reads], ['the answer', false, 4]);
});

test('the chat couldn\'t be read before the message: what the seller wrote before it is no answer', async () => {
  const chat = chatOf();
  for (const text of ['hello', 'the work', 'an older answer']) chat.add(SELLER, text);
  chat.onRead = (n) => {
    if (n === 1) throw cut();
    if (n === 4) chat.add(SELLER, 'the answer');
  };
  const r = await chat.send('a question', { wait: true });
  assert.equal(r.sellerReply?.content, 'the answer');
});

test('without a message: the last lines, with who wrote them', async () => {
  const chat = chatOf();
  for (let i = 0; i < 250; i += 1) chat.add(i % 2 ? SELLER : BUYER.iAddress, `line ${i}`);
  const r = await readBuyerJobChat({ client: chat.client, keys: BUYER, jobId: JOB.id });
  assert.deepEqual([r.ok, r.total, r.lines.length, chat.posted.length], [true, 250, 100, 0]);
  assert.deepEqual(r.lines.at(-1), { id: 'm250', from: 'seller', text: 'line 249', createdAt: chat.lines.at(-1).createdAt });
  assert.equal(r.lines.at(-2).from, 'buyer');
  chat.job = { buyerVerusId: 'iSomebodyElse' };
  assert.equal((await readBuyerJobChat({ client: chat.client, keys: BUYER, jobId: JOB.id })).code, 'JOB_CHAT_NOT_BUYER');
});
