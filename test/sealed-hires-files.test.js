'use strict';
/** The files of a sealed hire: in parts, over a line that breaks and a Junction41 that cuts or changes them. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createScene, reader } = require('./helpers/sealed-scene');
const { PART } = require('./helpers/sealed-j41');

const isCode = (code) => (e) => { assert.equal(e.code, code, e.stack); assert.match(e.message, /^[A-Z][^]*\.$/); return true; };
const isUpload = (r) => r.method === 'PUT';
const isDownload = (r) => r.method === 'GET' && /\/sealed-files\/[0-9a-f]{32}$/.test(r.path);

/** A hire, with files that the seller sends and a folder for what the buyer gets. */
async function setUp(t, o) {
  const s = await createScene(t, o);
  const hire = await s.hire();
  const out = path.join(s.root, 'out');
  const into = path.join(s.root, 'in');
  fs.mkdirSync(out);
  fs.mkdirSync(into);
  const file = (name, content = `content of ${name}`, as = name) => {
    const at = path.join(out, crypto.randomBytes(4).toString('hex'));
    fs.writeFileSync(at, content);
    return { path: at, name: as, type: 'text/plain' };
  };
  /** What the buyer's program is told of the files. */
  const list = async () => {
    const got = reader();
    await hire.buyer.receive(got);
    return got.messages.filter((m) => m.kind === 'file').flatMap((m) => m.files);
  };
  return { ...s, ...hire, scene: s, into, file, list };
}
const inUp = (hire) => { try { return fs.readdirSync(path.join(hire.dir, 'up')); } catch { return []; } };
const inDown = (hire) => { try { return fs.readdirSync(path.join(hire.dir, 'down')); } catch { return []; } };

test('files go up and come down as they were, named by a text and never by a path', async (t) => {
  const w = await setUp(t);
  const evil = '../../../etc/passwd'.replaceAll('/', '\u2215');
  const sent = await w.seller.sendFiles({ id: 'f', files: [w.file('a.txt', 'one'), w.file('empty', ''), w.file(evil, 'two')] });
  assert.equal(sent.sent, true);
  assert.deepEqual(inUp(w.seller), []);
  const files = await w.list();
  assert.deepEqual(files.map((f) => [f.name, f.size]), [['a.txt', 3], ['empty', 0], [evil, 3]]);
  for (const [i, content] of ['one', '', 'two'].entries()) {
    const got = await w.buyer.getFile({ file: files[i], into: w.into });
    assert.equal(got.path, path.join(w.into, files[i].stored));
    assert.equal(fs.readFileSync(got.path, 'utf8'), content);
    assert.equal(got.name, files[i].name);
    assert.equal(fs.statSync(got.path).mode & 0o077, 0);
  }
  assert.deepEqual(fs.readdirSync(w.into).sort(), files.map((f) => f.stored).sort());
  assert.deepEqual(inDown(w.buyer), []);
  assert.deepEqual(await w.seller.sendFiles({ id: 'f', files: [w.file('a.txt'), w.file('empty'), w.file(evil)] }), sent, 'the same number is the same list');
  assert.equal(w.job.files.size, 3);
});

test('an entry that isn\'t a file\'s, or a folder that isn\'t there, makes no path', async (t) => {
  const w = await setUp(t);
  await w.seller.sendFiles({ id: 'f', files: [w.file('a')] });
  const [file] = await w.list();
  for (const stored of ['../../x', '/etc/passwd', `${file.stored}/..`, '', undefined, 7]) await assert.rejects(w.buyer.getFile({ file: { ...file, stored }, into: w.into }), isCode('HIRE_VALUE'));
  for (const size of [-1, 1.5, 2 ** 40, '3']) await assert.rejects(w.buyer.getFile({ file: { ...file, size }, into: w.into }), isCode('HIRE_VALUE'));
  for (const into of ['here', path.join(w.into, 'none'), undefined]) await assert.rejects(w.buyer.getFile({ file, into }), isCode('HIRE_VALUE'));
});

test('what isn\'t a plain file, or is too large, is refused before anything is sent', async (t) => {
  const w = await setUp(t);
  const link = path.join(w.root, 'link');
  fs.symlinkSync('/etc/hostname', link);
  const big = path.join(w.root, 'big');
  fs.writeFileSync(big, '');
  fs.truncateSync(big, 105 * 1024 * 1024);
  const send = (...files) => w.seller.sendFiles({ id: 'f', files });
  await assert.rejects(send(), isCode('HIRE_FILE_NONE'));
  await assert.rejects(send({ path: link, name: 'x' }), isCode('HIRE_SOURCE'));
  await assert.rejects(send({ path: w.root, name: 'x' }), isCode('HIRE_SOURCE'));
  await assert.rejects(send({ path: path.join(w.root, 'none'), name: 'x' }), isCode('HIRE_SOURCE'));
  await assert.rejects(send({ path: 'relative', name: 'x' }), isCode('HIRE_VALUE'));
  await assert.rejects(send({ path: big, name: 'x' }), isCode('FILE_TOO_LARGE'));
  await assert.rejects(send(...Array.from({ length: 51 }, () => w.file('a'))), isCode('FILES_FULL'));
  await assert.rejects(send(w.file('a', 'x', 'a\nb')), isCode('HIRE_VALUE'));
  assert.equal(w.j41.hits.filter((h) => h.path.includes('sealed-files')).length, 0);
});

test('a file of several parts goes on with the part that is missing', async (t) => {
  const w = await setUp(t);
  const content = crypto.randomBytes(PART * 2 + 1000);
  let puts = 0;
  w.j41.lie.answer = (r) => (isUpload(r) && r.stage === 'before' && ++puts === 2 ? 'cut' : null);
  const files = [w.file('big', content)];
  const x = await w.seller.sendFiles({ id: 'f', files });
  assert.deepEqual([x.sent, x.why], [false, 'NO_CONNECTION']);
  assert.equal((await w.buyer.history()).entries.length, 0, 'no list before all files are there');
  assert.ok(w.seller.hasFilesToSend());
  fs.rmSync(files[0].path); // it isn't read again
  assert.deepEqual(await w.scene.again('seller').open(w.seller.ref).push(), { code: null });
  assert.equal(puts, 4, 'one part was sent twice');
  const [file] = await w.list();
  const got = await w.buyer.getFile({ file, into: w.into });
  assert.ok(fs.readFileSync(got.path).equals(content));
  assert.deepEqual(inUp(w.seller), []);
});

test('Junction41 keeps none of the parts, has another file with the name, or other bytes in a part: it goes again', async (t) => {
  for (const [code, status] of [['FILE_HASH', 409], ['FILE_NAME_TAKEN', 409], ['PART_EXISTS', 409], ['PART_HASH', 400]]) {
    const w = await setUp(t);
    let isOnce = true;
    w.j41.lie.answer = (r) => {
      const isIt = r.stage === 'before' && (code === 'FILE_NAME_TAKEN' ? r.method === 'POST' && r.path.endsWith('/sealed-files') : isUpload(r));
      if (!isIt || !isOnce) return null;
      isOnce = false;
      return { status, code };
    };
    assert.equal((await w.seller.sendFiles({ id: 'f', files: [w.file('a', 'fine')] })).sent, true, code);
    const [file] = await w.list();
    assert.equal(fs.readFileSync((await w.buyer.getFile({ file, into: w.into })).path, 'utf8'), 'fine');
    assert.equal(w.job.files.size, 1, `${code}: nothing unfinished stays`);
  }
});

test('one that never works is given up after a few rounds, and kept for later', async (t) => {
  const w = await setUp(t);
  w.j41.lie.answer = (r) => (isUpload(r) ? { status: 409, code: 'FILE_HASH' } : null);
  const x = await w.seller.sendFiles({ id: 'f', files: [w.file('a')] });
  assert.deepEqual([x.sent, x.why, x.isRefused], [false, 'FILE_HASH', true]);
  assert.ok(w.j41.hits.filter(isUpload).length <= 3);
  w.j41.lie.answer = null;
  assert.deepEqual(await w.seller.push(), { code: null });
});

test('before the hire is paid a file is kept, holds up nothing, and goes once it is', async (t) => {
  const w = await setUp(t);
  w.job.status = 'accepted';
  const now = await w.buyer.sendFiles({ id: 'f', files: [w.file('a.txt', 'one')] });
  assert.deepEqual([now.sent, now.code, now.why, now.isRefused], [false, 'HIRE_NOT_SENT_YET', 'HIRE_NOT_PAID', false]);
  assert.equal(w.j41.hits.filter(isUpload).length, 0);
  assert.equal((await w.buyer.say({ id: 'c', kind: 'chat', text: 'It comes once I have paid.' })).sent, true);
  const again = await w.buyer.push();
  assert.deepEqual([again.code, again.isRefused, again.laterMs], ['HIRE_NOT_PAID', false, 60_000]);
  w.job.status = 'in_progress';
  assert.deepEqual(await w.buyer.push(), { code: null });
  assert.equal([...w.job.files.values()].filter((f) => f.complete).length, 1);
  assert.deepEqual(inUp(w.buyer), []);
});

test('the same files once more, while they still wait here, are the ones that wait: nobody gets them twice, and they take no more room', async (t) => {
  const w = await setUp(t);
  const file = w.file('a.txt', 'one');
  w.j41.lie.answer = (r) => (isUpload(r) ? 'cut' : null);
  const send = (id, files, isAgain = true) => w.buyer.sendFiles({ id, files, isAgain });
  for (const id of ['1', '2', '3']) assert.equal((await send(id, [file])).sent, false);
  assert.equal(w.job.files.size, 1, 'one room for it');
  assert.equal((await send('4', [file], false)).sent, false);
  assert.equal(w.job.files.size, 2, 'a number of one\'s own is a list of its own');
  assert.equal((await send('5', [file, w.file('b.txt', 'two')])).sent, false);
  fs.writeFileSync(file.path, 'one, and more');
  assert.equal((await send('6', [file])).sent, false);
  w.j41.lie.answer = null;
  const now = await send('7', [file]);
  assert.deepEqual([now.sent, now.id], [true, '6'], 'the answer is about the one that waited');
  await w.buyer.push();
  assert.deepEqual([...w.job.files.values()].map((f) => f.complete), Array(5).fill(true), 'the file, the numbered one, two in one list, and the changed one');
  assert.deepEqual(inUp(w.buyer), []);
  assert.equal((await send('8', [file])).id, '8', 'once it has gone, the same line sends it anew');
});

test('more names than one message holds go as several messages, in their order; for a delivery they are refused before anything is sealed', async (t) => {
  const w = await setUp(t);
  // Names of 200 letters that take three bytes each: about twenty of them fill a message.
  const files = Array.from({ length: 45 }, (_, i) => w.file(`${i}`, `${i}`, `${i}-${'の'.repeat(75)}.txt`));
  const sent = await w.seller.sendFiles({ id: 'f', files });
  assert.equal(sent.sent, true);
  const got = reader();
  await w.buyer.receive(got);
  const lists = got.messages.filter((m) => m.kind === 'file');
  assert.ok(lists.length > 1, `${lists.length} messages`);
  assert.deepEqual(lists.flatMap((m) => m.files.map((f) => f.name)), files.map((f) => f.name));
  assert.deepEqual(await w.seller.sendFiles({ id: 'f', files }), sent, 'the same again sends nothing');
  w.j41.hits.length = 0;
  await assert.rejects(w.seller.sendFiles({ id: 'd', files, isOne: true }), isCode('HIRE_FILES_TOO_MANY'));
  await assert.rejects(w.seller.sendFiles({ id: 'x', files: Array.from({ length: 51 }, (_, i) => w.file(`${i}`)) }), isCode('FILES_FULL'));
  assert.deepEqual([w.j41.hits.length, inUp(w.seller)], [0, []]);
});

test('files that can\'t go any more hold up neither the other files nor the messages', async (t) => {
  const w = await setUp(t);
  w.job.status = 'accepted';
  const lost = w.file('lost.txt');
  await w.seller.sendFiles({ id: 'a', files: [lost] });
  await w.seller.sendFiles({ id: 'b', files: [w.file('good.txt', 'good')] });
  // The sealed copy of the first and the file itself are both gone.
  const up = path.join(w.seller.dir, 'up');
  const list = path.join(up, `${crypto.createHash('sha256').update('a').digest('hex').slice(0, 32)}.json`);
  const stored = w.seller.decrypted(JSON.parse(fs.readFileSync(list, 'utf8')).encrypted).files[0].sealed.stored;
  fs.rmSync(path.join(up, stored));
  fs.rmSync(lost.path);
  w.j41.lie.answer = ({ path: at, method, stage }) => (at.endsWith('/frames') && method === 'POST' && stage === 'before' ? { status: 503, code: 'BUSY', message: 'x' } : undefined);
  await w.seller.say({ id: 'c', kind: 'chat', text: 'words' }).catch(() => {});
  w.j41.lie.answer = null;
  w.job.status = 'in_progress';
  const now = await w.seller.push();
  assert.equal(now.code, 'HIRE_SOURCE');
  const got = reader();
  await w.buyer.receive(got);
  assert.deepEqual(got.messages.map((m) => m.text || m.files.map((f) => f.name).join()).sort(), ['good.txt', 'words']);
});

test('no room for all of them: none is sent, and what was announced makes room again', async (t) => {
  const w = await setUp(t);
  const has = (by, from, to) => { for (let i = from; i < to; i++) w.job.files.set(`${i}`.padStart(32, '0'), { stored: `${i}`.padStart(32, '0'), bytes: 10, sha256: 'x', by, complete: true, parts: new Map() }); };
  has(w.job.buyer, 0, 48);
  assert.equal((await w.seller.sendFiles({ id: 'e', files: [w.file('a'), w.file('b'), w.file('c')] })).sent, true, 'the other side has room of its own');
  w.job.files.clear();
  w.j41.hits.length = 0;
  has(w.job.seller, 0, 48);
  await assert.rejects(w.seller.sendFiles({ id: 'f', files: [w.file('a'), w.file('b'), w.file('c')] }), isCode('FILES_FULL'));
  assert.equal(w.job.files.size, 48);
  assert.equal(w.j41.hits.filter(isUpload).length, 0);
  assert.deepEqual(inUp(w.seller), []);
  assert.equal((await w.buyer.history()).entries.length, 1);
  w.job.files.clear();
  w.job.status = 'completed';
  await assert.rejects(w.seller.sendFiles({ id: 'g', files: [w.file('a')] }), isCode('JOB_CLOSED'));
});

test('a download that is cut goes on where it stopped; one that stands still or stays cut is given up for now', async (t) => {
  const w = await setUp(t);
  const content = crypto.randomBytes(3_000_000);
  await w.seller.sendFiles({ id: 'f', files: [w.file('big', content)] });
  const [file] = await w.list();
  const ranges = [];
  let cuts = 0;
  w.j41.lie.bytes = (bytes, { from }) => {
    ranges.push(from);
    if (cuts++ >= 2) return bytes;
    return Object.assign(Buffer.from(bytes), { half: bytes.subarray(0, 700_000) });
  };
  const got = await w.buyer.getFile({ file, into: w.into });
  assert.ok(fs.readFileSync(got.path).equals(content));
  assert.equal(ranges.length, 3);
  assert.ok(ranges[0] === 0 && ranges[1] > 0 && ranges[2] > ranges[1], String(ranges));

  w.j41.lie.bytes = null;
  w.j41.lie.answer = (r) => (isDownload(r) ? { status: 503, code: 'DOWN', retryAfter: 9 } : null);
  await assert.rejects(w.buyer.getFile({ file, into: w.into }), (e) => isCode('HIRE_FILE_WAITS')(e) && e.laterMs === 9000);
  w.j41.lie.answer = (r) => (isDownload(r) ? { status: 409, code: 'FILE_INCOMPLETE' } : null);
  await assert.rejects(w.buyer.getFile({ file, into: w.into }), isCode('HIRE_FILE_WAITS'));
  w.j41.lie.answer = null;
  w.job.files.clear();
  await assert.rejects(w.buyer.getFile({ file, into: w.into }), isCode('HIRE_FILE_ABSENT'));
});

test('a file that is short, too long, or another one never gets to its place', async (t) => {
  const w = await setUp(t);
  await w.seller.sendFiles({ id: 'f', files: [w.file('a', 'x'.repeat(100_000)), w.file('b', 'y'.repeat(100_000))] });
  const [a, b] = await w.list();
  const other = w.job.files.get(b.stored).parts.get(1);
  for (const [lie, code] of [
    [(bytes) => Object.assign(Buffer.from(bytes), { [bytes.length - 1]: bytes.at(-1) ^ 1 }), 'HIRE_FILE_CHANGED'],
    [(bytes) => bytes.subarray(0, bytes.length - 65_552), 'HIRE_FILE_WAITS'],
    [(bytes) => Buffer.concat([bytes, bytes]), 'HIRE_FILE_WAITS'],
    [() => other, 'HIRE_FILE_CHANGED'],
  ]) {
    w.j41.lie.bytes = lie;
    await assert.rejects(w.buyer.getFile({ file: a, into: w.into }), isCode(code), String(lie));
    assert.deepEqual(fs.readdirSync(w.into), []);
    assert.deepEqual(inDown(w.buyer).filter((n) => n.endsWith('.open')), []);
  }
  w.j41.lie.bytes = null;
  assert.equal(fs.readFileSync((await w.buyer.getFile({ file: a, into: w.into })).path, 'utf8'), 'x'.repeat(100_000));
});

test('SovGuard looks at the opened file, before it has its place', async (t) => {
  let say = 'not_checked';
  const asked = [];
  const w = await setUp(t, {
    buyerLooks: async (q) => {
      if (q.what !== 'file') return 'passed';
      const chunks = [];
      for await (const c of q.read()) chunks.push(c);
      asked.push({ name: q.name, type: q.type, size: q.size, content: Buffer.concat(chunks).toString(), there: fs.readdirSync(w.into).length });
      return say;
    },
  });
  await w.seller.sendFiles({ id: 'f', files: [w.file('a', 'words')] });
  const [file] = await w.list();
  await assert.rejects(w.buyer.getFile({ file, into: w.into }), (e) => isCode('SOVGUARD_NOT_CHECKED')(e) && e.laterMs > 0);
  say = 'flagged';
  await assert.rejects(w.buyer.getFile({ file, into: w.into }), isCode('SOVGUARD_FLAGGED'), 'not sure is no yes for a file');
  await assert.rejects(w.buyer.getFile({ file, into: w.into }), isCode('SOVGUARD_FLAGGED'));
  assert.equal(asked.length, 2, 'what is held back isn\'t asked about again');
  assert.deepEqual(asked[0], { name: 'a', type: 'text/plain', size: 5, content: 'words', there: 0 });
  assert.deepEqual([fs.readdirSync(w.into), inDown(w.buyer).filter((n) => n.endsWith('.open'))], [[], []]);
  assert.equal(w.j41.hits.filter(isDownload).length, 1, 'the sealed bytes stay for the next try');
  await w.buyer.allow(file.stored);
  assert.equal(fs.readFileSync((await w.buyer.getFile({ file, into: w.into })).path, 'utf8'), 'words');
});

test('what a killed program left in the folder is cleared away, and nothing else', async (t) => {
  const w = await setUp(t);
  w.j41.lie.answer = (r) => (isUpload(r) ? 'cut' : null);
  await w.seller.sendFiles({ id: 'waits', files: [w.file('a')] });
  const before = inUp(w.seller).sort();
  fs.writeFileSync(path.join(w.seller.dir, 'up', '.aa.tmp'), 'half');
  fs.writeFileSync(path.join(w.seller.dir, 'up', 'f'.repeat(32)), 'sealed, and its key was never saved');
  fs.mkdirSync(path.join(w.buyer.dir, 'down'));
  fs.writeFileSync(path.join(w.buyer.dir, 'down', 'x.open'), 'opened');
  await w.seller.push();
  assert.deepEqual(inUp(w.seller).sort(), before);
  w.j41.lie.answer = null;
  await w.seller.push();
  assert.deepEqual(inUp(w.seller), []);
  const [file] = await w.list();
  await w.buyer.getFile({ file, into: w.into });
  assert.deepEqual(inDown(w.buyer), []);
});
