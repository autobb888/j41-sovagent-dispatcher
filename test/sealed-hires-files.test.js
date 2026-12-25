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

const MB = 1024 * 1024;
const HOUR = 3600_000;
/** Junction41's answer to a file that it has no room for. */
const noRoom = (code, more, status = 409) => ({ method, path: p, stage }) => stage === 'before' && method === 'POST' && p.endsWith('/sealed-files') && { status, code, more };
const said = (w, code) => w.scene.lines.filter((line) => line.includes(` ${code}`));

test('no room for this person\'s files: they wait, and the numbers of the answer are said once', async (t) => {
  const w = await setUp(t);
  const soon = new Date(Date.now() + 2 * HOUR).toISOString();
  w.j41.lie.answer = noRoom('STORAGE_ALLOWANCE', { usedBytes: 499.6 * MB, allowedBytes: 524_419_072, neededBytes: 2.5 * MB, nextFreeAt: soon });
  const o = { id: 'f', files: [w.file('a'), w.file('b')] };
  for (let i = 0; i < 3; i++) {
    const { sent, why, laterMs, isRefused } = await w.seller.sendFiles({ ...o, by: Date.now() + 5 * HOUR });
    assert.deepEqual([sent, why, laterMs, isRefused], [false, 'STORAGE_ALLOWANCE', null, false]);
    assert.equal((await w.seller.push()).code, 'STORAGE_ALLOWANCE');
  }
  assert.equal(said(w, 'STORAGE_ALLOWANCE').length, 1);
  assert.match(said(w, 'STORAGE_ALLOWANCE')[0], new RegExp(`Your files in hires like this one take up 500 MB at Junction41 of the 500 MB that they may have, and this one needs 2\\.5 MB\\. The next of them is deleted there by ${soon.slice(0, 16).replace('T', ' ')} UTC`));
  w.j41.lie.answer = null;
  assert.equal((await w.seller.sendFiles(o)).sent, true);
  assert.deepEqual((await w.list()).map((f) => f.name), ['a', 'b']);
});

test('no room comes free in time: files that have a time by which they have to be there are given up, and all others wait', async (t) => {
  const w = await setUp(t);
  const at = (ms) => new Date(Date.now() + ms).toISOString();
  const numbers = { usedBytes: 500 * MB, allowedBytes: 500 * MB, neededBytes: MB };
  const cases = [
    ['it never does', { ...numbers, nextFreeAt: null }, Date.now() + 5 * HOUR, true],
    ['also where the end isn\'t known', { ...numbers, nextFreeAt: null }, Infinity, true],
    ['after the end', { ...numbers, nextFreeAt: at(6 * HOUR) }, Date.now() + 5 * HOUR, true],
    ['so shortly before the end that nobody tries again in time', { ...numbers, nextFreeAt: at(5 * HOUR - 60_000) }, Date.now() + 5 * HOUR, true],
    ['it should be free already, and the end is near', { ...numbers, nextFreeAt: at(-HOUR) }, Date.now() + 60_000, true],
    ['an answer without numbers', {}, Date.now() + 5 * HOUR, true],
    ['an answer with a time that is none', { ...numbers, nextFreeAt: 'soon' }, Date.now() + 5 * HOUR, true],
    ['before the end', { ...numbers, nextFreeAt: at(4 * HOUR) }, Date.now() + 5 * HOUR, false],
    ['the end isn\'t known', { ...numbers, nextFreeAt: at(100 * HOUR) }, Infinity, false],
    ['they have no such time', { ...numbers, nextFreeAt: null }, undefined, false],
  ];
  for (const [i, [what, more, by, isGivenUp]] of cases.entries()) {
    w.j41.lie.answer = noRoom('STORAGE_ALLOWANCE', more);
    const send = () => w.seller.sendFiles({ id: `f${i}`, files: [w.file('a')], by });
    if (isGivenUp) await assert.rejects(send(), isCode('STORAGE_ALLOWANCE'), what);
    else assert.equal((await send()).why, 'STORAGE_ALLOWANCE', what);
    assert.equal(inUp(w.seller).filter((n) => n.endsWith('.json')).length, i < 8 ? Number(!isGivenUp) : i - 6, what);
  }
});

test('the numbers of a refusal come from the answer; without them, as from an older Junction41, none is said', async (t) => {
  const w = await setUp(t);
  const refused = async (more) => {
    w.j41.lie.answer = noRoom('FILES_FULL', more);
    let error = null;
    await w.seller.sendFiles({ id: `f${Math.random()}`, files: [w.file('a')] }).catch((e) => { error = e; });
    assert.equal(error?.code, 'FILES_FULL');
    assert.ok(said(w, 'FILES_FULL').at(-1).includes(error.message), 'the log has the same sentence');
    return error;
  };
  const small = await refused({ usedBytes: 20 * MB, allowedBytes: 26_220_953, neededBytes: 9 * MB });
  assert.match(small.message, /Your files in this hire take up 20 MB at Junction41 of the 25 MB that each side may have in it, and this one needs 9\.0 MB/);
  assert.deepEqual(small.room, { used: 20 * MB, allowed: 26_220_953, needed: 9 * MB, freeAt: null });
  for (const more of [{}, { usedBytes: '20', allowedBytes: 25, neededBytes: 9 }, { usedBytes: 20, allowedBytes: -1, neededBytes: 9 }]) {
    const old = await refused(more);
    assert.deepEqual([old.room, /\d+(\.\d)? MB/.test(old.message)], [null, false], old.message);
  }
  assert.match((await refused({ usedBytes: 5, allowedBytes: 26_220_953, neededBytes: 5 })).message, /at most 50 files/, 'it is the number of files then');
});

test('Junction41\'s disk is full: the files wait, and that is said once', async (t) => {
  const w = await setUp(t);
  w.j41.lie.answer = noRoom('STORAGE_FULL', {}, 503);
  const o = { id: 'f', files: [w.file('a')], by: Date.now() + HOUR };
  for (let i = 0; i < 2; i++) assert.equal((await w.seller.sendFiles(o)).why, 'STORAGE_FULL');
  assert.deepEqual(said(w, 'STORAGE_FULL').map((line) => /Junction41 has no room for files just now\. They wait here/.test(line)), [true]);
});

test('the files of a delivery wait no longer than the hire does: then they are given up, and the reason is said', async (t) => {
  const w = await setUp(t);
  const MIN = 60_000;
  const down = ({ stage }) => stage === 'before' && { status: 502, code: 'BAD_GATEWAY' };
  const isHere = Infinity; // nothing ends the hire
  const cases = [
    ['a full disk, long before the end', noRoom('STORAGE_FULL', {}, 503), { by: 36 * MIN }, null],
    ['a full disk, shortly before it', noRoom('STORAGE_FULL', {}, 503), { by: 34 * MIN }, 'STORAGE_FULL'],
    ['a full disk for hours, the end is far', noRoom('STORAGE_FULL', {}, 503), { by: 500 * MIN, since: -361 * MIN }, 'STORAGE_FULL'],
    ['a full disk, and no end', noRoom('STORAGE_FULL', {}, 503), { by: isHere, since: -359 * MIN }, null],
    ['a full disk for hours, and no end', noRoom('STORAGE_FULL', {}, 503), { by: isHere, since: -361 * MIN }, 'STORAGE_FULL'],
    ['an error at the end', noRoom('INTERNAL_ERROR', {}, 500), { by: 0 }, null],
    ['an error until after the end', noRoom('INTERNAL_ERROR', {}, 500), { by: -4 * MIN }, 'INTERNAL_ERROR'],
    ['a refusal that nobody here knows', noRoom('SOMETHING_NEW', {}, 400), { by: -4 * MIN }, 'SOMETHING_NEW'],
    ['Junction41 answers nothing at all, so the words couldn\'t go either', down, { by: -4 * MIN }, null],
    ['the hire isn\'t paid', noRoom('HIRE_NOT_PAID', {}), { by: -4 * MIN, since: -500 * MIN }, null],
    ['room for this person comes too late, and no end', noRoom('STORAGE_ALLOWANCE', { usedBytes: 9, allowedBytes: 9, neededBytes: 9, nextFreeAt: new Date(Date.now() + 100 * HOUR).toISOString() }), { by: isHere, since: 0 }, 'STORAGE_ALLOWANCE'],
    ['a list without such a time, of a buyer', noRoom('STORAGE_FULL', {}, 503), { since: -500 * MIN }, null],
  ];
  for (const [i, [what, answer, { by, since = 0 }, why]] of cases.entries()) {
    const id = `f${i}`;
    const files = [w.file('a')];
    const from = Date.now();
    const o = { id, files, ...(by === undefined ? {} : { by: from + by }), since: from + since };
    w.j41.lie.answer = answer;
    const before = inUp(w.seller).length;
    if (why === null) {
      assert.equal((await w.seller.sendFiles(o)).sent, false, what);
      w.j41.lie.answer = null;
      assert.equal((await w.seller.sendFiles(o)).sent, true, `${what}: they go once they can`);
    } else {
      const late = why === 'STORAGE_ALLOWANCE' ? [why, undefined] : ['HIRE_FILES_LATE', why];
      await assert.rejects(w.seller.sendFiles(o), (e) => { assert.deepEqual([e.code, e.why], late, what); return true; });
      assert.equal(said(w, late[0]).length > 0, true, what);
    }
    assert.equal(inUp(w.seller).length, before, `${what}: nothing of them is left here`);
  }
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
