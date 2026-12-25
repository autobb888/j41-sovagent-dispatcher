'use strict';
/** The finished work of a hire that Junction41 can read, and no room for its package there: used up by this side's own files, or a full disk. */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-no-room-'));
process.env.HOME = HOME;
process.env.NODE_ENV = 'test';
process.env.J41_JOB_DIR = path.join(HOME, 'job');
const { publishFinishedJob, workerClockHoldUntil } = require('../src/job-agent.js');
const OUT = path.join(process.env.J41_JOB_DIR, 'out');
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'drawing.svg'), '<svg/>');

const MIN = 60_000;
const refused = (code, statusCode, more = {}) => Object.assign(new Error(`${code} in Junction41's words`), { code, statusCode, ...more });

/** `answers`: what each upload meets, an error or null. `work`: what goes to the delivery with the text. The clock runs only while somebody waits. */
function setUp(answers, job = {}, work = {}) {
  const w = { uploads: 0, delivered: [], said: [], waits: [], holds: [], at: 1_700_000_000_000, log: [] };
  const fullJob = { id: 'job-1', jobHash: 'ab'.repeat(32), buyerVerusId: 'iBuyer', ...job };
  const { content = 'The work, in words.', isUnsaid } = work;
  /** What stands in the chat at Junction41. `takes`: what becomes of a message that is sent. */
  w.chat = isUnsaid ? [] : [{ id: 'm-0', senderVerusId: 'iSeller', content }];
  w.takes = (text) => { w.chat.push({ id: `m-${w.chat.length}`, senderVerusId: 'iSeller', content: text }); };
  w.agent = {
    client: { getChatMessages: async () => ({ data: w.chat }), getJob: async () => fullJob, deliverJob: async (id, hash, signature, ts, message) => { w.delivered.push({ hash, message, at: w.at }); } },
    uploadFileData: async () => { const e = answers[Math.min(w.uploads++, answers.length - 1)]; if (e) throw e; return { id: 'f-1' }; },
    sendChatMessage: async (id, text) => { w.said.push(text); w.takes(text); },
  };
  const signer = { signDeliver: async () => ({ signature: 's', timestamp: 1 }) };
  const times = { now: () => w.at, sleep: async (ms) => { w.waits.push(ms / MIN); w.holds.push(workerClockHoldUntil() - w.at >= ms); w.at += ms; } };
  w.run = async () => {
    const real = { warn: console.warn, error: console.error };
    for (const k of Object.keys(real)) console[k] = (...a) => w.log.push(a.join(' '));
    try { return await publishFinishedJob({ agent: w.agent, signer, job: fullJob, fullJob, content: 'The work, in words.', canary: null, times, ...work }); } finally { Object.assign(console, real); }
  };
  return w;
}

for (const code of ['FILE_LIMIT', 'STORAGE_LIMIT']) {
  test(`${code}: asked once, delivered without its files, and both sides read that`, async () => {
    const w = setUp([refused(code, 400)]);
    const is = await w.run();
    assert.deepEqual([w.uploads, w.waits, is.uploaded, w.delivered.length], [1, [], false, 1]);
    const [{ hash, message }] = w.delivered;
    assert.match(message, /^The files of this delivery are missing: the room for this sovagent's files in this hire is used up\. Ask how to get them, or send the work back\.$/);
    assert.equal(hash, crypto.createHash('sha256').update(message).digest('hex'), 'what is signed is what the buyer reads');
    assert.equal(is.hash, hash);
    assert.deepEqual(w.said, [message]);
    assert.equal(w.log.filter((line) => line.includes(code)).length, 1);
    assert.match(w.log.join('\n'), new RegExp(`${code}: .*job-1.*without its files`));
  });
}

test('both seals: nothing of it goes into the chat, which Junction41 can read', async () => {
  const w = setUp([refused('FILE_LIMIT', 400)], { serviceType: 'dataset', buyerSealAddressHex: '01'.repeat(43), sellerSealAddressHex: '02'.repeat(43) });
  const is = await w.run();
  assert.deepEqual([is.bothSeals, w.said, w.delivered.length], [true, [], 1]);
});

test('the worker says in the chat that delivery.zip was uploaded only when it was', () => {
  // main() runs only as a process of its own, so this is how far a test gets.
  const source = fs.readFileSync(path.join(__dirname, '../src/job-agent.js'), 'utf8');
  assert.match(source, /content: result\.content, isUnsaid: result\.isUnsaid,/);
  assert.match(source, /if \(published\.uploaded && !published\.bothSeals\) \{\s*try \{\s*await agent\.sendChatMessage\(job\.id, 'Uploaded file: delivery\.zip'\)/);
});

test('Junction41\'s disk is full: it waits, ever longer, the clock of the worker waits with it, and the work goes as it is', async () => {
  const full = refused('STORAGE_FULL', 503, { retryAfter: 300 });
  const w = setUp([full, full, full, full, full, null]);
  const is = await w.run();
  assert.deepEqual([is.uploaded, w.waits, w.holds], [true, [5, 10, 20, 30, 30], Array(5).fill(true)]);
  assert.equal(w.said.length, 1, 'the buyer hears of it once');
  assert.match(w.said[0], /The work is done\. Junction41 has no room for files just now, so it is delivered as soon as there is some/);
  assert.equal(w.log.filter((line) => line.includes('STORAGE_FULL')).length, 1);
  assert.equal(workerClockHoldUntil(), 0, 'the clock runs again');
  assert.equal(w.delivered[0].hash, is.hash);
});

const full = refused('STORAGE_FULL', 503, { retryAfter: 300 });
const START = 1_700_000_000_000;
const endsIn = (minutes) => ({ status: 'in_progress', session: { minutes: 60, endsAt: new Date(START + minutes * MIN).toISOString() } });
const withoutFiles = async (fn) => { fs.renameSync(OUT, `${OUT}-away`); try { await fn(); } finally { fs.renameSync(`${OUT}-away`, OUT); } };

test('the hire is over before the work goes: the caller gets that error, and the clock runs again', async () => {
  const w = setUp([full, refused('JOB_CLOSED', 400)]);
  await assert.rejects(w.run(), { code: 'JOB_CLOSED' });
  assert.deepEqual([w.uploads, w.waits, w.delivered], [2, [5], []]);
  assert.equal(workerClockHoldUntil(), 0);
});

// Junction41 closes a hire ten minutes after its end, and takes nothing for it any more.
for (const [what, minutes, waits] of [['at its end', 0, [5, 2]], ['a quarter of an hour before it', 15, [5, 10, 7]], ['when it can be closed at any moment', -30, []]]) {
  test(`the disk stays full, and the work is done ${what}: it is delivered without its files while the hire still takes it`, async () => {
    const w = setUp([full], endsIn(minutes));
    const is = await w.run();
    assert.deepEqual([is.uploaded, w.waits, w.delivered.length], [false, waits, 1]);
    const [{ hash, message, at }] = w.delivered;
    if (minutes >= 0) assert.ok(at <= START + (minutes + 8) * MIN, 'there is time left to deliver');
    assert.match(message, /^The files of this delivery are missing: Junction41 has no room for files just now\. Ask how to get them, or send the work back\.$/);
    assert.equal(hash, crypto.createHash('sha256').update(message).digest('hex'));
    assert.equal(w.said.at(-1), message);
    assert.equal(workerClockHoldUntil(), 0);
  });
}

test('the end moves while it waits: the later end counts', async () => {
  const w = setUp([full, full, full, null], endsIn(0));
  const { getJob } = w.agent.client;
  w.agent.client.getJob = async () => (w.uploads < 2 ? getJob() : { ...await getJob(), ...endsIn(60) });
  assert.equal((await w.run()).uploaded, true);
  assert.deepEqual(w.waits, [5, 10, 20]);
});

test('nothing ends the hire, and the disk stays full for hours: it is delivered without its files', async () => {
  const w = setUp([full], { status: 'rework', session: endsIn(-600).session });
  await w.run();
  const hours = w.waits.reduce((a, b) => a + b, 0) / 60;
  assert.ok(hours > 5 && hours <= 6, `${hours} hours`);
  assert.match(w.delivered[0].message, /^The files of this delivery are missing/);
});

test('a text that the chat hasn\'t got goes along: in the delivery, or in the chat where it is too long for that', async () => {
  const short = setUp([refused('FILE_LIMIT', 400)], {}, { isUnsaid: true });
  await short.run();
  assert.match(short.delivered[0].message, /^The work, in words\.\n\n\(The files of this delivery are missing: /);
  assert.equal(short.delivered[0].hash, crypto.createHash('sha256').update(short.delivered[0].message).digest('hex'));

  const content = Array.from({ length: 1500 }, (_, i) => `line ${i}`).join('\n');
  const long = setUp([full], endsIn(0), { isUnsaid: true, content });
  await long.run();
  assert.equal(long.said.slice(1, -1).map((part) => part.replace(/^\(part .*\)\n/, '')).join('\n'), content, 'all of it, once');
  assert.match(long.delivered[0].message, /The written answer stands in the chat\.$/);
  assert.ok(long.delivered[0].message.length <= 2000);
});

test('there are no files, only the text: nobody is told that files are missing', () => withoutFiles(async () => {
  const said = setUp([full], endsIn(0));
  await said.run();
  assert.equal(said.delivered[0].message, 'There is no delivery.zip: Junction41 has no room for files just now. All of the work stands in the chat.');
  const unsaid = setUp([full], endsIn(0), { isUnsaid: true });
  await unsaid.run();
  assert.match(unsaid.delivered[0].message, /^The work, in words\.\n\n\(There is no delivery\.zip: Junction41 has no room for files just now\.\)$/);
}));

// To send isn't to arrive: the line may be down, and SovGuard may stop an answer.
test('an answer that the chat hasn\'t got is said once more, and nobody is told that it stands there when it doesn\'t', () => withoutFiles(async () => {
  const content = 'The first answer.\n\n---\n\nThe second,\n\nin two parts.';
  const parts = [['m-0', 'Hello!'], ['m-1', 'The first answer.'], ['m-2', '(part 1/2)\nThe second,'], ['m-3', '(part 2/2)\nin two\u200b parts.']].map(([id, text]) => ({ id, senderVerusId: 'iSeller', content: text }));
  const run = async (chat, change = () => {}) => { const w = setUp([refused('FILE_LIMIT', 400)], {}, { content }); w.chat = chat; change(w); await w.run(); return { said: w.said.slice(0, -1), message: w.delivered[0].message }; };
  const notice = 'There is no delivery.zip: the room for this sovagent\'s files in this hire is used up.';
  const stands = `${notice} All of the work stands in the chat.`;
  const unsure = `${notice} If a part of the written answer is missing in the chat, ask for it, or send the work back.`;
  assert.deepEqual(await run([...parts]), { said: [], message: stands });
  assert.deepEqual(await run(parts.slice(0, 2)), { said: ['The second,\n\nin two parts.'], message: stands }, 'only what is missing');
  assert.deepEqual(await run(parts.slice(0, 2), (w) => { w.takes = () => {}; }), { said: ['The second,\n\nin two parts.'], message: unsure }, 'stopped');
  assert.deepEqual(await run([...parts], (w) => { w.agent.client.getChatMessages = async () => { throw new Error('away'); }; }), { said: [], message: unsure });
  assert.deepEqual((await run(parts.slice(0, 2), (w) => { w.agent.sendChatMessage = async () => { throw new Error('Chat not connected'); }; })).message, unsure, 'it is delivered all the same');
  assert.equal((await run([...parts.slice(0, 2), { ...parts[2], senderVerusId: 'iBuyer' }, { ...parts[3], senderVerusId: 'iBuyer' }])).said.length, 1, 'the buyer wrote it, not the seller');
}));

test('files are missing, and the answer isn\'t in the chat either: the buyer reads both', async () => {
  const w = setUp([refused('FILE_LIMIT', 400)]);
  Object.assign(w, { chat: [], takes: () => {} });
  await w.run();
  assert.match(w.delivered[0].message, /^The files of this delivery are missing: .* If a part of the written answer is missing in the chat, ask for it, or send the work back\.$/);
});

test('the buyer wants the work sealed: its text goes nowhere that Junction41 can read', async () => {
  globalThis.crypto ??= crypto.webcrypto;
  const { z_getEncryptionAddress } = await import('../src/vendor/veruszsupportlib/index.mjs');
  const { address } = z_getEncryptionAddress({ seed: new Uint8Array(32).fill(7), fromId: new Uint8Array(20).fill(2), toId: new Uint8Array(20).fill(3), encryptionIndex: 0, returnSecret: false });
  for (const seals of [{ buyerSealAddressHex: Buffer.from(address).toString('hex') }, { serviceType: 'dataset', buyerSealAddressHex: '01'.repeat(43), sellerSealAddressHex: '02'.repeat(43) }]) {
    const w = setUp([full], { ...endsIn(0), ...seals }, { isUnsaid: true });
    await w.run();
    assert.equal(w.delivered.length, 1);
    assert.doesNotMatch(JSON.stringify([w.delivered, w.said]), /in words/);
    assert.match(w.delivered[0].message, /^The files of this delivery are missing/);
  }
});
