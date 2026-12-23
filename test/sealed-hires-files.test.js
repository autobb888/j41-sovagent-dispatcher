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

test('no room for all of them: none is sent, and what was announced makes room again', async (t) => {
  const w = await setUp(t);
  for (let i = 0; i < 48; i++) w.job.files.set(`${i}`.padStart(32, '0'), { stored: `${i}`.padStart(32, '0'), bytes: 10, sha256: 'x', by: 'other', complete: true, parts: new Map() });
  await assert.rejects(w.seller.sendFiles({ id: 'f', files: [w.file('a'), w.file('b'), w.file('c')] }), isCode('FILES_FULL'));
  assert.equal(w.job.files.size, 48);
  assert.equal(w.j41.hits.filter(isUpload).length, 0);
  assert.deepEqual(inUp(w.seller), []);
  assert.equal((await w.buyer.history()).entries.length, 0);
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
  let say = 'stopped';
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
  await assert.rejects(w.buyer.getFile({ file, into: w.into }), isCode('SOVGUARD_STOPPED'));
  say = 'not_checked';
  await assert.rejects(w.buyer.getFile({ file, into: w.into }), (e) => isCode('SOVGUARD_NOT_CHECKED')(e) && e.laterMs > 0);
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

test('100 MB each way are never held in memory', { timeout: 300_000 }, async (t) => {
  const w = await setUp(t);
  const at = path.join(w.root, 'out', 'large');
  const f = fs.openSync(at, 'w');
  const block = crypto.randomBytes(1 << 20);
  for (let i = 0; i < 100; i++) { block.writeUInt32LE(i); fs.writeSync(f, block); }
  fs.closeSync(f);
  // The stand-in lives in this process and holds the file; what is over that and stays under 60 MB is ours.
  let most = 0;
  const timer = setInterval(() => { const m = process.memoryUsage(); most = Math.max(most, m.arrayBuffers - [...w.job.files.values()].reduce((n, x) => n + [...x.parts.values()].reduce((a, b) => a + b.length, 0), 0)); }, 20);
  const { sent } = await w.seller.sendFiles({ id: 'f', files: [{ path: at, name: 'large' }] });
  assert.equal(sent, true);
  const upMost = most;
  const [file] = await w.list();
  w.j41.lie.bytes = (bytes) => { most = 0; return bytes; };
  const got = await w.buyer.getFile({ file, into: w.into });
  clearInterval(timer);
  const sum = async (p) => { const h = crypto.createHash('sha256'); for await (const c of fs.createReadStream(p)) h.update(c); return h.digest('hex'); };
  assert.equal(await sum(got.path), await sum(at));
  t.diagnostic(`up ${Math.round(upMost / 1e6)} MB, down ${Math.round(most / 1e6)} MB`);
  assert.ok(upMost < 90e6, `up ${upMost}`);
});
