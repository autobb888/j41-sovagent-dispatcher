'use strict';
/** The dispatcher's end of the way to the worker of a sealed hire. The worker here is this test: it writes what a worker could write, good and bad. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWay, clearWork, hasWork } = require('../src/sealed-hires/worker-way');
const { HireError } = require('../src/sealed-hires/errors');
const { fileOf, LIMITS } = require('../src/sealed-way');

const isCode = (code) => (e) => e.code === code;
const until = async (is, ms = 20_000) => { for (const end = Date.now() + ms; !is();) { if (Date.now() > end) throw new Error('it never came to that'); await new Promise((go) => { setTimeout(go, 5); }); } };
const STORED = 'ab'.repeat(16);

function setUp(t, desk = {}, more = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-way-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const w = { dir, did: [], said: [], stuck: 0, clock: 1_000_000 };
  const note = (what, result = { isDone: true }) => async (x) => { w.did.push([what, x]); return result; };
  w.sealed = {
    round: () => 1, answer: note('answer', { sent: true }), deliver: note('deliver'), askMore: note('askMore'), pause: note('pause'), usage: note('usage'),
    helper: note('helper', { isDone: true, code: null, result: { no: 1 } }),
    getFile: async ({ stored, into }) => { w.did.push(['getFile', stored]); fs.writeFileSync(path.join(into, stored), 'words'); return { path: path.join(into, stored), name: 'a', type: 'text/plain', size: 5 }; },
    ...desk,
  };
  w.make = () => createWay({ dir, sealed: w.sealed, say: (line) => w.said.push(line), onStuck: () => { w.stuck += 1; }, lookMs: 5, ...more });
  w.end = w.make();
  t.after(() => w.end.halt());
  const { work, way } = w.end.start({ v: 1, text: 'Translate this.' });
  const inWork = (...p) => path.join(work, ...p);
  w.has = (n) => fs.writeFileSync(inWork('has.json'), JSON.stringify({ n }));
  w.ask = (n, ask) => { fs.mkdirSync(inWork('asks'), { recursive: true }); fs.writeFileSync(inWork('asks', fileOf(n)), typeof ask === 'string' ? ask : JSON.stringify(ask)); };
  w.take = (n) => fs.rmSync(inWork('asks', fileOf(n)));
  w.file = (name, content) => { fs.mkdirSync(inWork('send'), { recursive: true }); fs.writeFileSync(inWork('send', name), content); };
  w.done = (n) => { try { return JSON.parse(fs.readFileSync(path.join(way, 'done', fileOf(n)), 'utf8')); } catch { return null; } };
  w.items = () => fs.readdirSync(path.join(way, 'items')).sort();
  w.go = () => w.end.run();
  return Object.assign(w, { way, inWork });
}

test('an item is given once the worker says that it has it, and not sooner; both folders are closed to others', async (t) => {
  const w = setUp(t);
  let isGiven = false;
  const given = w.end.give({ key: 'c1', message: { text: 'hello' } }).then(() => { isGiven = true; });
  await until(() => w.items().length === 1);
  await new Promise((go) => { setTimeout(go, 40); });
  assert.equal(isGiven, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.way, 'items', fileOf(1)), 'utf8')), { n: 1, key: 'c1', message: { text: 'hello' } });
  for (const folder of ['worker', 'for-worker']) assert.equal(fs.statSync(path.join(w.dir, folder)).mode & 0o777, 0o700);
  w.has(1);
  await given;
  assert.deepEqual(w.items(), []);
});

test('the same item again while the first still lies there is the same one, and after a restart it gets a new number', async (t) => {
  const w = setUp(t);
  const both = [w.end.give({ key: 'c1', message: {} }), w.end.give({ key: 'c1', message: {} })];
  await until(() => w.items().length > 0);
  assert.equal(w.items().length, 1);
  const again = w.make(); // the dispatcher was killed and starts anew
  again.start({ v: 1 });
  assert.deepEqual(w.items(), []);
  const given = again.give({ key: 'c1', message: {} });
  await until(() => w.items().length === 1);
  assert.deepEqual(w.items(), [fileOf(2)]);
  w.has(2);
  await given;
  await w.end.halt();
  await Promise.allSettled(both);
});

test('what the worker says it has counts only as far as something was given', async (t) => {
  const w = setUp(t, {}, { stuckMs: 40 });
  for (const wrong of [{ n: 99 }, { n: '1' }, { n: 1.5 }, { n: -1 }, [1], null]) {
    fs.writeFileSync(w.inWork('has.json'), JSON.stringify(wrong));
    await assert.rejects(w.end.give({ key: 'c1', message: {} }), isCode('WORKER_STUCK'), JSON.stringify(wrong));
  }
  assert.equal(w.stuck, 6);
});

test('what it asks for is done in its order, once, and the traces go when it has taken the answer', async (t) => {
  const w = setUp(t);
  w.go();
  w.ask(1, { what: 'say', id: 'm1-1', text: 'One.' });
  w.ask(2, { what: 'more', id: 'x', amount: '0.5', tokens: 900, why: 'It is long.' });
  w.ask(3, { what: 'usage', promptTokens: 1, completionTokens: 2, totalTokens: 3, llmCalls: 1 });
  w.ask(4, { what: 'pause' });
  await until(() => w.done(4));
  assert.deepEqual(w.did, [['answer', { id: 'm1-1', text: 'One.' }], ['askMore', { id: 'x', amount: '0.5', tokens: 900, why: 'It is long.' }], ['usage', { promptTokens: 1, completionTokens: 2, totalTokens: 3, llmCalls: 1 }], ['pause', undefined]]);
  assert.deepEqual(w.done(1), { n: 1, code: null });
  await new Promise((go) => { setTimeout(go, 40); });
  assert.equal(w.did.length, 4);
  w.take(1);
  await until(() => !w.done(1));
  assert.ok(w.done(2));
});

test('an ask in another form gets a code and nothing else, and what comes after it goes on', async (t) => {
  const w = setUp(t);
  const text = 'x';
  const wrong = [
    'no json', '[]', 'null', '7', {}, { what: 'constructor' }, { what: 'toString' }, { what: 'say' }, { what: 'say', id: 'a', text: '' }, { what: 'say', id: 'a', text: '  \n' }, { what: 'say', id: 'a b', text },
    { what: 'say', id: 'a'.repeat(121), text }, { what: 'say', id: ['a'], text }, { what: 'say', id: 'a', text: ['x'] }, { what: 'say', id: 'a', text, waitMs: 1e9 }, { what: 'say', id: 'a', text: 'é'.repeat(LIMITS.text / 2 + 1) },
    { what: 'file', stored: '../../keys.json' }, { what: 'file', stored: STORED.toUpperCase() }, { what: 'file', stored: [STORED] },
    { what: 'file', stored: STORED, into: '/tmp' }, { what: 'end', why: 'x' }, { what: 'answer', action: 'refund' }, { what: 'note', code: 'the buyer said hello' }, { what: 'note', code: 'FAILED', text },
    { what: 'more', id: 'a', amount: 1, tokens: null, why: 'x' }, { what: 'more', id: 'a', amount: '0', tokens: null, why: 'x' }, { what: 'more', id: 'a', amount: '1e9', tokens: null, why: 'x' }, { what: 'more', id: 'a', amount: '-1', tokens: null, why: 'x' },
    { what: 'more', id: 'a', amount: '1', tokens: -1, why: 'x' }, { what: 'more', id: 'a', amount: '1', tokens: 5, why: '' }, { what: 'more', id: 'a', amount: '1', why: 'x' },
    { what: 'usage', promptTokens: 1, completionTokens: 2, totalTokens: 3, llmCalls: -1 }, { what: 'usage', promptTokens: '1', completionTokens: 2, totalTokens: 3, llmCalls: 1 }, { what: 'usage', promptTokens: 1, completionTokens: 2, totalTokens: 3, llmCalls: 1, model: 'secret' },
    { what: 'deliver', round: 2, text, files: [] }, { what: 'deliver', round: 1, text, files: {} }, { what: 'deliver', round: 1, text, files: [{ name: '../x', type: 'a/b' }] }, { what: 'deliver', round: 1, text, files: [{ name: 'x', type: 'a/b', path: '/etc/passwd' }] },
    { what: 'deliver', round: 1, text, files: Array.from({ length: 51 }, () => ({ name: 'x', type: 'a/b' })) }, JSON.stringify({ what: 'say', id: 'a', text }).padEnd(LIMITS.ask + 1, ' '),
  ];
  wrong.forEach((ask, i) => w.ask(i + 1, ask));
  w.ask(wrong.length + 1, { what: 'say', id: 'good', text: 'Good.' });
  w.go();
  await until(() => w.done(wrong.length + 1));
  wrong.forEach((ask, i) => assert.equal(w.done(i + 1)?.code, i < wrong.length - 1 ? 'WORKER_ASK_WRONG' : 'WORKER_FOLDER_WRONG', String(JSON.stringify(ask)).slice(0, 80))); // the last one is too large to be read
  assert.deepEqual(w.did, [['answer', { id: 'good', text: 'Good.' }]]);
  assert.equal(w.said.length, 2, 'each kind is said once, and none of its words');
  assert.ok(!/hello|passwd|secret/.test(w.said.join()));
});

const SELLER = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq';
const HIRE = { what: 'hire_helper', id: 'h1', turn: 0, seller: SELLER, listing: 'svc-9', text: 'Translate the second page.', maxTotal: '1.5' };
const [FIND, TELL, FINISH] = [{ what: 'find_helper', id: 'h0', category: null, words: 'dutch' }, { what: 'tell_helper', id: 'h2', no: 1, text: 'And the title.' }, { what: 'finish_helper', id: 'h3', no: 1, rating: 5, text: null }];

test('its asks for helpers go to its desk as they are, and it reads the answer', async (t) => {
  const w = setUp(t);
  [FIND, HIRE, TELL, FINISH].forEach((ask, i) => w.ask(i + 1, ask));
  w.go();
  await until(() => w.done(4));
  assert.deepEqual(w.did, [FIND, HIRE, TELL, FINISH].map(({ what, ...rest }) => ['helper', { what: what.split('_')[0], ...rest }]));
  assert.deepEqual([w.done(1), w.done(4)], [{ n: 1, code: null, no: 1 }, { n: 4, code: null, no: 1 }]);
});

test('an ask for a helper says who, for what and for how much, and nothing else: no limit, no address and no yes of the worker\'s own', async (t) => {
  const w = setUp(t);
  const wrong = [
    ...[{ helpers: true }, { perHire: '100' }, { payTo: SELLER }, { ref: 'x' }, { seller: 'words@' }, { seller: [SELLER] }, { listing: '../svc' }, { maxTotal: 2 }, { maxTotal: '0' }, { maxTotal: '1e9' }, { maxTotal: '-1' }, { turn: '0' }, { turn: -1 },
      { text: '' }, { text: 'é'.repeat(LIMITS.text / 2 + 1) }, { id: '' }].map((more) => ({ ...HIRE, ...more })),
    (({ maxTotal: _, ...rest }) => rest)(HIRE), (({ turn: _, ...rest }) => rest)(HIRE),
    { ...FIND, category: 7 }, { ...FIND, words: 'x'.repeat(1001) }, { ...FIND, seller: SELLER }, { ...TELL, no: '1' }, { ...TELL, text: ' ' }, { ...FINISH, rating: 0 }, { ...FINISH, rating: 6 }, { ...FINISH, rating: 4.5 }, { ...FINISH, refund: true },
  ];
  wrong.forEach((ask, i) => w.ask(i + 1, ask));
  w.go();
  await until(() => w.done(wrong.length));
  wrong.forEach((ask, i) => assert.equal(w.done(i + 1)?.code, 'WORKER_ASK_WRONG', JSON.stringify(ask).slice(0, 120)));
  assert.deepEqual(w.did, []);
});

test('an ask for a helper that can\'t be answered yet holds up nothing but what comes behind it for helpers', async (t) => {
  let isAway = true;
  const did = [];
  const w = setUp(t, {
    answer: async ({ id }) => { did.push(id); return { sent: true }; }, deliver: async () => { did.push('work'); return { isDone: true }; },
    helper: async ({ what, id }) => { did.push(`${what} ${id}`); return isAway ? { isDone: false, laterMs: 1000 } : { isDone: true, code: null, result: {} }; },
  });
  w.ask(1, FIND);
  w.ask(2, { what: 'say', id: 'a1', text: 'Good morning.' });
  w.ask(3, HIRE);
  w.ask(4, { what: 'deliver', round: 1, text: 'Goede morgen.', files: [] });
  w.go();
  await until(() => w.done(4));
  assert.deepEqual([did.sort(), w.done(1), w.done(3)], [['a1', 'find h0', 'work'], null, null]);
  isAway = false;
  await until(() => w.done(3));
  assert.deepEqual(did.slice(-2), ['find h0', 'hire h1']);
});

test('once its worker has ended, nobody is hired for it any more: the next one of the hire asks', async (t) => {
  const w = setUp(t);
  w.ask(1, HIRE);
  w.ask(2, { what: 'say', id: 'a1', text: 'Good morning.' });
  await w.end.halt();
  assert.deepEqual([w.did.map(([what]) => what), w.done(1), w.done(2)?.code], [['answer'], null, null]);
  w.end.start({ v: 1, text: 'Translate this.' });
  w.go();
  await until(() => w.done(1));
  assert.deepEqual(w.did.map(([what]) => what), ['answer', 'helper']);
});

test('no link and no pipe in its folder is followed or read, whichever part of the path it is', async (t) => {
  const w = setUp(t);
  const secret = path.join(w.dir, 'secret');
  fs.mkdirSync(secret);
  const ask = JSON.stringify({ what: 'say', id: 'of-another-hire', text: 'Their words.' });
  fs.writeFileSync(path.join(secret, fileOf(1)), ask);
  fs.writeFileSync(path.join(secret, '5-0'), 'a key');
  w.go();

  fs.symlinkSync(secret, w.inWork('asks'));
  await new Promise((go) => { setTimeout(go, 40); });
  fs.rmSync(w.inWork('asks'));

  fs.mkdirSync(w.inWork('asks'));
  fs.symlinkSync(path.join(secret, fileOf(1)), w.inWork('asks', fileOf(2)));
  execFileSync('mkfifo', [w.inWork('asks', fileOf(3))]);
  fs.mkdirSync(w.inWork('asks', fileOf(4)));
  await until(() => w.done(4));
  assert.deepEqual([2, 3, 4].map((n) => w.done(n).code), Array(3).fill('WORKER_FOLDER_WRONG'));

  const deliver = { what: 'deliver', round: 1, text: 'Here.', files: [{ name: 'a', type: 'text/plain' }] };
  fs.symlinkSync(secret, w.inWork('send')); // the folder is the link
  w.ask(5, deliver);
  await until(() => w.done(5));
  fs.rmSync(w.inWork('send'));
  fs.mkdirSync(w.inWork('send'));
  fs.symlinkSync(path.join(secret, '5-0'), w.inWork('send', '6-0')); // the file is
  w.ask(6, deliver);
  await until(() => w.done(6));
  w.ask(7, deliver); // and it isn't there at all
  await until(() => w.done(7));
  assert.deepEqual([5, 6, 7].map((n) => w.done(n).code), Array(3).fill('WORKER_FOLDER_WRONG'));

  fs.writeFileSync(path.join(secret, 'has.json'), '{"n":1}');
  fs.symlinkSync(path.join(secret, 'has.json'), w.inWork('has.json'));
  let isGiven = false;
  const given = w.end.give({ key: 'k', message: {} }).then(() => { isGiven = true; }, () => {});
  await new Promise((go) => { setTimeout(go, 40); });
  assert.deepEqual([isGiven, w.did], [false, []]);
  assert.deepEqual(fs.readdirSync(path.join(w.dir, 'to-send')), []);
  assert.deepEqual(fs.readdirSync(secret).length, 3, 'and nothing was deleted there');
  await w.end.halt();
  await given;
});

test('a delivery is copied once: what the worker does with its files after that changes nothing', async (t) => {
  let isDone = false;
  const seen = [];
  const w = setUp(t, { deliver: async ({ text, files }) => { seen.push([text, files.map((f) => [f.name, f.type, fs.readFileSync(f.path, 'utf8')])]); return isDone ? { isDone: true } : { isDone: false, laterMs: 1 }; } });
  w.file('1-0', 'the work');
  w.file('1-1', 'more');
  w.ask(1, { what: 'deliver', round: 1, text: 'Here.', files: [{ name: 'a.txt', type: 'text/plain' }, { name: 'b', type: 'a/b' }] });
  w.go();
  await until(() => seen.length === 1);
  w.file('1-0', 'something else');
  isDone = true;
  await until(() => w.done(1));
  const all = ['Here.', [['a.txt', 'text/plain', 'the work'], ['b', 'a/b', 'more']]];
  assert.deepEqual(seen, [all, all]);
  assert.deepEqual(fs.readdirSync(path.join(w.dir, 'to-send')), []);
});

test('its files find no room: the text goes without them, and the buyer reads why, with the numbers of the answer', async (t) => {
  const MB = 1024 * 1024;
  const cases = [
    ['FILES_FULL', { used: 0, allowed: 26_220_953, needed: 30 * MB, freeAt: null }, 'The files of this work are missing here: each side can send 25 MB of files in this hire. Ask how to get them.'],
    ['FILES_FULL', { used: 0, allowed: 26_220_953, needed: 5, freeAt: null }, 'The files of this work are missing here: this hire has no room for them. Ask how to get them.'],
    ['FILES_FULL', null, 'The files of this work are missing here: this hire has no room for them. Ask how to get them.'],
    ['HIRE_FILES_TOO_MANY', null, 'The files of this work are missing here: this hire has no room for them. Ask how to get them.'],
    ['STORAGE_ALLOWANCE', { used: 500 * MB, allowed: 500 * MB, needed: MB, freeAt: null }, 'The files of this work are missing here: Junction41 has no room for them before this hire ends. Ask how to get them.'],
    ['HIRE_FILES_LATE', undefined, 'The files of this work are missing here: Junction41 has no room for files just now. Ask how to get them.', 'STORAGE_FULL'],
    ['HIRE_FILES_LATE', undefined, 'The files of this work are missing here: they couldn\'t be sent to Junction41 in time. Ask how to get them.', 'BAD_GATEWAY'],
  ];
  for (const [code, room, words, why] of cases) {
    const seen = [];
    let isAway = true;
    const deliver = async ({ text, files, isInstead = false }) => {
      if (files.length) throw new HireError(code, { room, why });
      seen.push([text, isInstead]);
      return isAway ? { isDone: false, laterMs: 60_000 } : { isDone: true };
    };
    const w = setUp(t, { deliver });
    w.file('1-0', 'the work');
    w.ask(1, { what: 'deliver', round: 1, text: 'Here.', files: [{ name: 'a.txt', type: 'text/plain' }] });
    w.go();
    await until(() => seen.length === 1);
    await w.end.halt(); // the dispatcher ends before it went, and starts anew
    isAway = false;
    w.end = w.make();
    w.end.start({ v: 1, text: 'Translate this.' });
    w.go();
    await until(() => w.done(1));
    const all = [`Here.\n\n(${words})`, true];
    assert.deepEqual([seen.at(0), seen.at(-1), w.done(1).code], [all, all, null], `${code} ${JSON.stringify(room)}`);
    const lines = w.said.filter((line) => line.startsWith(`${code}: `));
    assert.equal(lines.length, 1);
    if (room || why) assert.equal(lines[0], `${code}: The text of the work is delivered without files.`, 'the rest was said where the answer came');
    else assert.match(lines[0], /: [A-Zt][^]{40,}\. The text of the work is delivered without files\.$/);
    await w.end.halt();
  }
});

test('the files of one delivery have a limit together, and nothing of what is over it stays', async (t) => {
  const w = setUp(t);
  for (const i of [0, 1]) { fs.mkdirSync(w.inWork('send'), { recursive: true }); fs.writeFileSync(w.inWork('send', `1-${i}`), ''); fs.truncateSync(w.inWork('send', `1-${i}`), 60 * 1024 * 1024); }
  w.ask(1, { what: 'deliver', round: 1, text: 'Here.', files: [{ name: 'a', type: 'a/b' }, { name: 'b', type: 'a/b' }] });
  w.go();
  await until(() => w.done(1), 20_000);
  assert.deepEqual([w.done(1).code, w.did, fs.readdirSync(path.join(w.dir, 'to-send'))], ['WORKER_FOLDER_WRONG', [], []]);
});

test('a file of the buyer: by its number only; while SovGuard holds it back answers go on', async (t) => {
  let no = new HireError('SOVGUARD_NOT_CHECKED', { laterMs: 1 });
  const w = setUp(t);
  const { getFile } = w.sealed;
  w.sealed.getFile = async (o) => { if (no) throw no; return getFile(o); };
  w.go();
  w.ask(1, { what: 'file', stored: STORED });
  w.ask(2, { what: 'say', id: 'a', text: 'Hello.' });
  await until(() => w.done(2));
  assert.equal(w.done(1), null);
  no = null;
  await until(() => w.done(1));
  assert.deepEqual(w.done(1), { n: 1, code: null, stored: STORED, size: 5 });
  assert.equal(fs.readFileSync(path.join(w.way, 'files', STORED), 'utf8'), 'words');
  w.take(1);
  await until(() => !w.done(1));
  assert.deepEqual(fs.readdirSync(path.join(w.way, 'files')), []);
});

test('what can\'t go now comes again and holds up what follows it; what can never go gets its code', async (t) => {
  const errors = [Object.assign(new Error('x'), { statusCode: 503, laterMs: 1 }), new HireError('NO_CONNECTION', { laterMs: 1 })];
  const w = setUp(t, { askMore: async (x) => { w.did.push(['askMore', x.id]); const e = errors.shift(); if (e) throw e; throw Object.assign(new Error('the buyer\'s words'), { code: 'EXTENSIONS_OFF', statusCode: 409 }); } });
  w.go();
  w.ask(1, { what: 'more', id: 'a', amount: '1', tokens: null, why: 'x' });
  w.ask(2, { what: 'say', id: 'b', text: 'After it.' });
  await until(() => w.done(2), 5000);
  assert.deepEqual(w.did.map(([what]) => what), ['askMore', 'askMore', 'askMore', 'answer']);
  assert.equal(w.done(1).code, 'EXTENSIONS_OFF');
  assert.ok(!w.said.join().includes('words'));
});

test('more asks than a worker needs wait in its folder', async (t) => {
  const clock = { at: 1_000_000 };
  const w = setUp(t, {}, { now: () => clock.at });
  for (let n = 1; n <= 200; n++) w.ask(n, { what: 'say', id: `a${n}`, text: 'x' });
  w.go();
  await until(() => w.did.length >= 120);
  await new Promise((go) => { setTimeout(go, 60); });
  assert.equal(w.did.length, 120);
  clock.at += 61_000;
  await until(() => w.did.length === 200);
});

test('halted: what the worker asked for before it ended is still done, and whoever waits for it hears that it ended', async (t) => {
  const w = setUp(t);
  w.go();
  const given = assert.rejects(w.end.give({ key: 'k', message: {} }), isCode('WORKER_ENDED'));
  w.ask(1, { what: 'say', id: 'last', text: 'Until later.' });
  await w.end.halt();
  await given;
  assert.deepEqual(w.did, [['answer', { id: 'last', text: 'Until later.' }]]);
  assert.equal(hasWork(w.dir), true);
  clearWork(w.dir);
  assert.deepEqual([hasWork(w.dir), fs.readdirSync(w.dir)], [false, []]);
});

test('a worker that shows no sign of life for minutes is ended, also when nobody wants anything of it; one that does isn\'t', async (t) => {
  const w = setUp(t, {}, { stuckMs: 60 });
  let beats = 0;
  const alive = setInterval(() => { beats += 1; fs.writeFileSync(w.inWork('alive'), String(beats)); }, 10);
  t.after(() => clearInterval(alive));
  w.go();
  await new Promise((go) => { setTimeout(go, 250); });
  assert.equal(w.stuck, 0);
  clearInterval(alive);
  await until(() => w.stuck > 0);
});

test('a link in the place of its sign of life counts as none', async (t) => {
  const w = setUp(t, {}, { stuckMs: 60 });
  const outside = path.join(w.dir, 'outside');
  let n = 0;
  const alive = setInterval(() => fs.writeFileSync(outside, String(n += 1)), 5);
  t.after(() => clearInterval(alive));
  fs.symlinkSync(outside, w.inWork('alive'));
  w.go();
  await until(() => w.stuck > 0);
});

test('a folder that the worker closed is deleted all the same, and what a link in it stands for stays', (t) => {
  const w = setUp(t);
  const outside = path.join(w.dir, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'kept'), 'x');
  fs.mkdirSync(w.inWork('out', 'deep'), { recursive: true });
  fs.writeFileSync(w.inWork('out', 'deep', 'a'), 'x');
  fs.symlinkSync(outside, w.inWork('out', 'link'));
  fs.chmodSync(w.inWork('out', 'deep'), 0o000);
  fs.chmodSync(w.inWork('out'), 0o500);
  clearWork(w.dir);
  assert.deepEqual([hasWork(w.dir), fs.readdirSync(outside), fs.statSync(outside).mode & 0o777], [false, ['kept'], fs.statSync(outside).mode & 0o777]);
});

test('a worker that ends before it has begun: the log of the dispatcher has its last words, and nothing in them that a screen would act on', async (t) => {
  const { createStartWork } = require('../src/sealed-hires/worker');
  const { dir, sealed } = setUp(t);
  const lines = [];
  let goes;
  const launch = async () => ({ ended: new Promise((go) => { goes = go; }), end: async () => {} });
  await createStartWork({ launcher: { launch }, log: (line) => lines.push(line), lookMs: 5 })({ ref: 'r', jobId: 'j', agentId: 'agent-1', dir, text: 'Translate this.', amount: 1, round: 1, by: 'order' }, { ...sealed, gone: () => {} });
  goes({ code: 1, said: ['Error: EACCES: permission denied\u001b[2J'] });
  for (let i = 0; i < 100 && lines.length < 2; i += 1) await new Promise((go) => { setTimeout(go, 10); });
  assert.deepEqual(lines.map((line) => line.replace(/^.*sealed: /, '')), ['its worker ended with the code 1.', 'before it began it said: Error: EACCES: permission denied [2J']);
});

test('a worker reads what its round is: which one, why, and what its buyer paid for it', async (t) => {
  const { createStartWork } = require('../src/sealed-hires/worker');
  const { dir, sealed } = setUp(t);
  let reads = null;
  let goes;
  const launch = async ({ way }) => {
    reads = JSON.parse(fs.readFileSync(path.join(way, 'hire.json'), 'utf8'));
    return { ended: new Promise((go) => { goes = go; }), end: async () => {} };
  };
  await createStartWork({ launcher: { launch }, log() {}, lookMs: 5 })({ ref: 'r', jobId: 'j', agentId: 'agent-1', dir, text: 'Translate this.', amount: 1, round: 2, by: 'rework', reworks: 1, reworkCost: 0.5, mayHire: true }, { ...sealed, gone() {} });
  goes({ code: 0 });
  assert.deepEqual([reads.round, reads.by, reads.reworks, reads.reworkCost, reads.mayHire], [2, 'rework', 1, 0.5, true]);
});
