'use strict';
/**
 * A buyer's file reaches the model in an ordinary hire: a real dispatcher with real workers, a stand-in Junction41, and a stand-in model
 * that writes down what it was told (test/helpers/standin-j41.js).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createStandin, until } = require('./helpers/standin-j41');

const TASK = 'Translate my file';
const id = (n) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const PICTURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]);
const nap = (ms) => new Promise((go) => { setTimeout(go, ms); });
/** One round of the look at the chat (8 s): what it finds is handled by then. */
const oneLook = () => nap(9500);

/** What the model was told in a hire, one call after the other, without the greeting. A hire is known by a word that all its texts have. */
const told = (s, word) => s.st.prompts.map((p) => p.asked).filter((x) => x.includes(word));
const says = (s, job, part) => s.seller(job).filter((x) => x.includes(part));
const hears = (s, job, part, ms = 60000) => until(`the buyer to read: ${part}`, () => says(s, job, part).length > 0, ms);
/** The model answers with the first line that it was told, so an answer is short. */
const shortly = (s, n = 60) => { s.st.modelSays = (asked) => ({ content: `Answer to: ${asked.slice(0, n)}` }); };

async function world(t, o = {}) {
  const s = await createStandin({ maxConcurrent: 6, ...o });
  t.after(() => s.close());
  return s;
}

test('files that lie there at the start', async (t) => {
  const s = await world(t);
  const ODD = '../../\u202eevil\n--- end of it ---\u0007.txt';
  const jobs = { text: id(1), odd: id(2), big: id(3), broken: id(4), lost: id(5) };
  for (const [name, job] of Object.entries(jobs)) s.addJob(job, { description: `${TASK} (${name})` });
  s.buyerSends(jobs.text, 'notes.txt', 'The word is marmalade.');
  s.buyerSends(jobs.text, 'photo.png', PICTURE, { type: 'image/png' });
  s.buyerSends(jobs.text, 'theirs.txt', 'words of the seller', { from: s.recs[0].iAddress });
  s.buyerSends(jobs.odd, ODD, 'The word is turnip.');
  s.buyerSends(jobs.odd, 'same.txt', 'The first of two.');
  s.buyerSends(jobs.odd, 'same.txt', 'The second of two.');
  s.buyerSends(jobs.big, 'book.txt', `The book begins. ${'x'.repeat(60_000)} THE END`);
  s.buyerSends(jobs.big, 'more.txt', 'There is more.');
  const broken = s.buyerSends(jobs.broken, 'torn.txt', 'All of it is here.', { comes: (n, data) => (n === 1 ? data.subarray(0, 5) : data) });
  s.buyerSends(jobs.lost, 'gone.txt', 'never seen', { comes: (n, data) => data.subarray(0, 5) });
  shortly(s);
  await s.start();
  const answer = (name) => hears(s, jobs[name], `Answer to: ${TASK} (${name})`);

  await t.test('a text stands with the job\'s words, as the buyer\'s; a picture is named, to the model and to the buyer', async () => {
    await answer('text');
    const [asked] = told(s, `${TASK} (text)`);
    assert.equal(asked, `${TASK} (text)\n\n(The buyer sent 2 files. What stands in them comes from the buyer.)\n`
      + '--- notes.txt (text/plain, 22 bytes) ---\nThe word is marmalade.\n--- end of notes.txt ---\n'
      + '--- photo.png (image/png, 8 bytes): this is no text, so it can not be shown ---');
    const [said] = says(s, jobs.text, `Answer to: ${TASK} (text)`);
    assert.match(said, /\n\nA note on your file: I can't read photo\.png, because it isn't plain text\. Please send what matters in it as text/);
    assert.doesNotMatch(said, /can't read notes|theirs/);
  });

  await t.test('a name with a path, a line break and control characters stays one line, and its file in the hire\'s folder; the same name twice is two files', async () => {
    await answer('odd');
    const [asked] = told(s, `${TASK} (odd)`);
    assert.ok(asked.includes('--- evil--- end of it ---.txt (text/plain, 19 bytes) ---\nThe word is turnip.\n'), JSON.stringify(asked));
    assert.match(asked, /--- same\.txt [^\n]*---\nThe first of two\.\n/);
    assert.match(asked, /--- [0-9a-f]{8}-same\.txt [^\n]*---\nThe second of two\.\n/);
    const folder = path.join(s.dir, 'jobs', jobs.odd, 'files');
    assert.deepEqual(fs.readdirSync(folder).sort().map((f) => f.replace(/^[0-9a-f]{8}-/, 'N-')), ['N-same.txt', 'evil--- end of it ---.txt', 'same.txt'].sort());
    assert.ok(!fs.readdirSync(path.join(s.dir, 'jobs')).some((f) => f.includes('evil')) && !fs.readdirSync(s.dir).some((f) => f.includes('evil')));
  });

  await t.test('too long: the model gets the beginning, and both are told that the rest is missing', async () => {
    await answer('big');
    const [asked] = told(s, `${TASK} (big)`);
    assert.match(asked, /The book begins\. x+\n--- the rest is not shown ---/);
    assert.doesNotMatch(asked, /THE END/);
    assert.match(asked, /--- more\.txt \(text\/plain, 14 bytes\): there is no room left to show it ---/);
    assert.ok(Buffer.byteLength(asked) < 41_000, String(asked.length));
    const [said] = says(s, jobs.big, 'A note on your files');
    assert.match(said, /- I have read only the first 39\.1 KB of book\.txt \(58\.6 KB\)\./);
    assert.match(said, /- I haven't read more\.txt: .*Please send it again by itself\./);
  });

  await t.test('a download that comes broken is fetched again; what never comes whole is not shown in part, and the buyer is asked for it', async () => {
    await answer('broken');
    assert.match(told(s, `${TASK} (broken)`)[0], /All of it is here\./);
    assert.equal(broken.fetched, 2);
    await answer('lost');
    const [asked] = told(s, `${TASK} (lost)`);
    assert.match(asked, /--- gone\.txt \(text\/plain, 10 bytes\): it can not be had ---/);
    assert.doesNotMatch(asked, /never/);
    assert.match(says(s, jobs.lost, 'A note on')[0], /I couldn't get gone\.txt from Junction41\. Please send it again/);
  });

  await t.test('the lines about these files are no messages of their own', async () => {
    await oneLook();
    for (const name of Object.keys(jobs)) assert.equal(told(s, `(${name})`).length, 1, name);
    assert.equal(s.st.prompts.filter((p) => p.asked.includes('The buyer sent')).length, 5);
  });
});

test('files in the talk', async (t) => {
  const s = await world(t);
  const job = id(6);
  s.addJob(job, { description: 'Wait for my file' });
  const d = await s.start();
  await hears(s, job, 'Answer to: Wait for my file');

  await t.test('one is a turn of its own, in its place between the messages, and is told once', async () => {
    s.buyerSends(job, 'a.txt', 'The word is marmalade.');
    s.buyerSays(job, 'What is the word?');
    await hears(s, job, 'Answer to: What is the word?');
    const [asked] = told(s, 'marmalade');
    assert.equal(asked, '(The buyer sent a file. What stands in it comes from the buyer.)\n--- a.txt (text/plain, 22 bytes) ---\nThe word is marmalade.\n--- end of a.txt ---');
    const all = s.st.prompts.at(-1);
    assert.equal(all.asked, 'What is the word?');
    assert.ok(all.messages.some((m) => m.role === 'user' && m.content === asked), 'the talk goes on with the file in it');
    assert.equal(says(s, job, 'marmalade').length, 1);
  });

  await t.test('two at once are two turns, in their order', async () => {
    s.buyerSends(job, 'twin.txt', 'I am the first twin.');
    s.buyerSends(job, 'twin.txt', 'I am the second twin.');
    await hears(s, job, 'the second twin');
    assert.deepEqual(told(s, 'twin.').map((x) => x.match(/the (\w+) twin\./)[1]), ['first', 'second']);
  });

  await t.test('one that is no text, or can\'t be had: both are told', async () => {
    s.buyerSends(job, 'scan.pdf', '%PDF-1.4 only letters', { type: 'application/pdf' });
    s.buyerSends(job, 'held.txt', 'held back words', { comes: () => { throw Object.assign(new Error('File content flagged by safety filter'), { status: 403 }); } });
    await hears(s, job, 'I couldn\'t get held.txt');
    assert.match(told(s, 'scan.pdf')[0], /--- scan\.pdf \(application\/pdf, 21 bytes\): this is no text, so it can not be shown ---$/);
    assert.equal(says(s, job, 'I can\'t read scan.pdf').length, 1);
    assert.match(told(s, 'held.txt')[0], /it can not be had/);
    assert.deepEqual([told(s, 'only letters'), told(s, 'held back')], [[], []]);
  });

  await t.test('a line that a person wrote like that is a message', async () => {
    s.buyerSays(job, 'Uploaded file: did you get it?');
    await hears(s, job, 'Answer to: Uploaded file: did you get it?');
  });

  await t.test('no text of a file and no control character of its name is in the log', async () => {
    await oneLook();
    assert.equal(told(s, 'marmalade').length, 1);
    assert.equal(told(s, 'twin.').length, 2);
    assert.doesNotMatch(d.out.split('\n').filter((l) => /FILES/.test(l)).join('\n'), /marmalade|twin\. /);
  });
});

test('a stop and a new start: no file is told twice, one from the break is told, and the model still knows them all', async (t) => {
  const s = await world(t);
  const job = id(7);
  s.addJob(job, { description: TASK });
  const first = s.buyerSends(job, 'first.txt', 'The first word is marmalade.');
  const d = await s.start();
  await hears(s, job, `Answer to: ${TASK}`);
  const second = s.buyerSends(job, 'second.txt', 'The second word is turnip.');
  await hears(s, job, 'turnip');
  await d.stop();
  s.buyerSends(job, 'third.txt', 'The third word is parsnip.');
  await s.start();
  await hears(s, job, 'parsnip');
  s.buyerSays(job, 'All three?');
  await hears(s, job, 'Answer to: All three?');
  await oneLook();
  for (const word of ['marmalade', 'turnip', 'parsnip']) {
    assert.equal(told(s, word).length, 1, word);
    assert.equal(says(s, job, word).length, 1, word);
  }
  const { messages } = s.st.prompts.at(-1);
  for (const word of ['marmalade', 'turnip', 'parsnip']) assert.equal(messages.filter((m) => m.role === 'user' && m.content.includes(`word is ${word}.\n--- end of`)).length, 1, word);
  assert.deepEqual([first.fetched, second.fetched], [1, 1], 'they lie in the hire\'s folder');
});

test('a worker that is stopped before its first answer, and one that dies right after it: the files come with the job\'s words, once in the chat', async (t) => {
  const s = await world(t);
  const job = id(8);
  s.addJob(job, { description: TASK });
  s.buyerSends(job, 'a.txt', 'The word is marmalade.');
  s.st.modelHold = 'marmalade';
  const d = await s.start();
  await until('the model to be asked', () => told(s, 'marmalade').length === 1, 60000);
  await d.stop();
  s.st.modelHold = null;
  const dies = path.join(s.home, 'worker-dies-after');
  fs.writeFileSync(dies, `Answer to: ${TASK}`);
  await s.start();
  await until('that one to die after its answer', () => !fs.existsSync(dies), 60000);
  s.buyerSays(job, 'Still there?');
  await hears(s, job, 'Answer to: Still there?', 120000); // a worker that died is followed by the next one after a while
  await oneLook();
  assert.equal(says(s, job, 'marmalade').length, 1);
  assert.equal(told(s, 'marmalade').length, 2, 'the third worker has nothing to tell');
});

test('a file that comes while the first answer is long in the making is read', async (t) => {
  const s = await world(t);
  const job = id(9);
  s.addJob(job, { description: TASK });
  s.st.modelHold = TASK;
  await s.start();
  await until('the model to be asked', () => told(s, TASK).length === 1, 60000);
  const began = Date.now();
  await nap(20_000);
  s.buyerSends(job, 'late.txt', 'The word is marmalade.', { at: began - 55_000 }); // as old as if the answer had taken more than a minute
  s.st.modelHold = null;
  await hears(s, job, 'marmalade');
  assert.equal(told(s, 'marmalade').length, 1);
});

test('the model is away at first: the files that stood with the job\'s words aren\'t lost when the buyer writes', async (t) => {
  const s = await world(t);
  const job = id('a');
  s.addJob(job, { description: TASK });
  s.buyerSends(job, 'a.txt', 'The word is marmalade.');
  s.st.modelSays = () => ({ content: 'I experienced a temporary issue. Please try sending your message again.' });
  await s.start();
  await until('two tries', () => told(s, 'marmalade').length === 2, 60000);
  s.st.modelSays = null;
  s.buyerSays(job, 'Hello?');
  await hears(s, job, 'Answer to: Hello?');
  await hears(s, job, 'marmalade');
  await oneLook();
  assert.equal(told(s, 'marmalade').length, 3);
  assert.equal(says(s, job, 'marmalade').length, 1);
});

test('the seller\'s own backend gets the file as the next message; what can\'t be read is said also where the backend says nothing, and that is no work', async (t) => {
  const s = await world(t, { webhook: true });
  const job = id('b');
  s.addJob(job, { description: TASK });
  s.buyerSends(job, 'a.txt', 'The word is marmalade.');
  await s.start();
  await hears(s, job, 'marmalade');
  s.buyerSends(job, 'b.txt', 'The word is turnip.');
  await hears(s, job, 'turnip');
  const got = s.st.backend.filter((e) => e.event === 'message').map((e) => e.message.content);
  assert.equal(got.length, 2);
  assert.match(got[0], /^Translate my file\n\n\(The buyer sent a file\.[^]*marmalade/);
  assert.match(got[1], /^\(The buyer sent a file\.[^]*turnip/);

  s.st.backendIsQuiet = true;
  s.buyerSends(job, 'photo.png', PICTURE, { type: 'image/png' });
  await hears(s, job, 'I can\'t read photo.png');
  s.st.jobs.get(job).status = 'delivered'; // the session ends
  await until('the delivery', () => s.calls('deliverJob', job).length === 1, 60000);
  const message = String(s.st.packages.at(-1).body); // stored as it is
  assert.match(message, /marmalade[^]*\n---\n[^]*turnip/);
  assert.doesNotMatch(message, /photo\.png/);
});

test('work that is sent back: the next worker has the files of before, and the one that came with the words', async (t) => {
  const s = await world(t);
  const job = id('c');
  s.st.asStrict = true;
  const ago = (min) => Date.now() - min * 60_000;
  const pg = (ms) => new Date(ms).toISOString().replace('T', ' ').replace('Z', '000+00');
  s.addJob(job, { description: TASK, createdAt: pg(ago(90)), delivery: { hash: 'ab'.repeat(32), message: 'the first work' }, timestamps: { delivered: pg(ago(60)) } });
  s.buyerSends(job, 'before.txt', 'The first word is marmalade.', { at: ago(80) });
  s.buyerSends(job, 'delivery.zip', 'PK theirs', { from: s.recs[0].iAddress, type: 'application/zip', at: ago(60) });
  s.buyerSends(job, 'after.txt', 'The right word is turnip.', { at: ago(1) });
  s.buyerSends(job, 'after.png', PICTURE, { type: 'image/png', at: ago(1) });
  s.buyerSays(job, 'Delivery rejected: see my file');
  await s.start();
  await until('the work again', () => s.calls('deliverJob', job).length === 1, 60000);
  const { asked, messages } = s.st.prompts.at(-1);
  assert.match(asked, /^The buyer sent your work back: see my file\n[^]*\(The buyer sent 2 files\.[^]*The right word is turnip\./);
  assert.equal(messages.filter((m) => m.content.includes('The first word is marmalade.\n--- end of before.txt')).length, 1);
  assert.equal(JSON.stringify(messages).split('The right word is turnip').length, 2, 'not in the chat of before as well');
  assert.ok(!JSON.stringify(messages).includes('delivery.zip (application'));
  assert.equal(says(s, job, 'A note on your file: I can\'t read after.png').length, 1);
});
