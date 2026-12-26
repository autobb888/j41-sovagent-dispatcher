'use strict';
/** The folder of the seller's texts: what is found for a question, and what never comes out of it. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'site-knowledge-'));
os.homedir = () => HOME;
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const { createKnowledge, tokensOf } = require('../src/site/knowledge');
const NUMBERS = require('../src/site/page/numbers');

const HOUR = 3600_000;

/** A folder with these files; its knowledge, its clock and what it logs. */
function folderOf(t, files, { pages = 'https://shop.example/help/', ...o } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-texts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  };
  for (const [name, text] of Object.entries(files)) put(name, text);
  const at = { now: Date.parse('2026-12-26T12:00:00Z') };
  const said = [];
  return { dir, put, at, said, texts: createKnowledge(dir, { pages, now: () => at.now, log: (line) => said.push(line), ...o }) };
}

const SHOP = {
  'index.md': '# Apples by post\n\nWe send apples in a box.\n',
  'how-to/send back.md': '# Sending back\n\nWrite to us first.\n\n## Refunds\n\nA refund takes five days.\n\n## Bruised apples\n\nSend a picture of the bruise.\n',
  'storage.txt': 'Apples keep for six weeks in a cool cellar.\n',
};

test('the part that fits comes first, with its heading and the address of its page', async (t) => {
  const { texts } = folderOf(t, SHOP);
  const [first] = await texts.search('How long do refunds take?');
  assert.deepEqual(first, { title: 'Sending back: Refunds', url: 'https://shop.example/help/how-to/send%20back', text: '## Refunds\n\nA refund takes five days.' });
  assert.equal((await texts.search('Do you send apples in a box?'))[0].url, 'https://shop.example/help/');
  const [cellar] = await texts.search('cellar');
  assert.deepEqual([cellar.title, cellar.url], ['storage', 'https://shop.example/help/storage']);
});

test('nothing fits: nothing comes', async (t) => {
  const { texts } = folderOf(t, SHOP);
  assert.deepEqual(await texts.search('What is the capital of Peru?'), []);
  assert.deepEqual(await texts.search('??'), []);
  assert.deepEqual(await texts.search(''), []);
});

test('a short question after another one is searched with that one', async (t) => {
  const { texts } = folderOf(t, SHOP);
  assert.equal((await texts.search('And how many days?', 'Can I have a refund?'))[0].title, 'Sending back: Refunds');
});

test('words of other languages are found, also of those that write without spaces', async (t) => {
  const { texts } = folderOf(t, { 'de.md': '# Rückgabe\n\nDie Rückzahlung dauert fünf Tage.\n', 'ja.md': '# 返金\n\n返金には五日かかります。\n' });
  assert.match((await texts.search('Wie lange dauern RÜCKZAHLUNGEN?'))[0].text, /fünf Tage/);
  assert.match((await texts.search('返金はいつですか'))[0].text, /五日/);
});

test('at most six parts and 6,000 tokens go along, however much fits', async (t) => {
  const long = Array.from({ length: 80 }, (_, i) => `## Part ${i}\n\n${`apple ${i} pie `.repeat(400)}\n`).join('\n');
  const { texts } = folderOf(t, { 'long.md': long, 'one-line.txt': 'apple '.repeat(50_000) });
  assert.equal((await texts.search('apple')).length, 6);
  const { texts: japanese } = folderOf(t, { 'ja.txt': '返金には五日かかります。'.repeat(3000) }); // more bytes, and tokens, for each letter
  const found = await japanese.search('返金');
  assert.equal(found.length, 2);
  assert.ok(found.reduce((n, f) => n + tokensOf(f.text), 0) <= NUMBERS.partsTokens);
});

test('a line in a block of code is no heading', async (t) => {
  const { texts } = folderOf(t, { 'a.md': '# Setup\n\n```\n# not a heading\nrun it\n```\n\nThen cellar.\n' });
  assert.equal((await texts.search('cellar'))[0].title, 'Setup');
  assert.match((await texts.search('cellar'))[0].text, /# not a heading/);
});

test('only text and Markdown, nothing hidden, and no way out of the folder', async (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'site-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'secret.md'), 'zebra one');
  const { dir, texts } = folderOf(t, { 'keys.json': 'zebra two', '.env.txt': 'zebra three', '.git/notes.md': 'zebra four', 'node_modules/x/README.md': 'zebra five', 'ok.markdown': 'zebra six' });
  fs.symlinkSync(path.join(outside, 'secret.md'), path.join(dir, 'link.md'));
  fs.symlinkSync(outside, path.join(dir, 'linked'));
  assert.deepEqual((await texts.search('zebra')).map((f) => f.text), ['zebra six']);
});

test('without an address for the pages none is made up', async (t) => {
  const { texts, dir } = folderOf(t, SHOP, { pages: null });
  const found = await texts.search('refunds');
  assert.equal(found[0].url, null);
  assert.ok(!JSON.stringify(found).includes(dir));
});

test('a new, a changed and a deleted text are noticed within an hour, and not looked for at each question', async (t) => {
  const { dir, put, at, texts } = folderOf(t, SHOP);
  assert.equal((await texts.search('pears')).length, 0);
  put('pears.md', '# Pears\n\nPears from May on.\n');
  fs.rmSync(path.join(dir, 'storage.txt'));
  assert.equal((await texts.search('pears')).length, 0);
  at.now += HOUR;
  assert.equal((await texts.search('pears')).length, 1);
  assert.equal((await texts.search('cellar')).length, 0);
});

test('a folder that is gone gives nothing, and the seller reads it once', async (t) => {
  const { dir, at, said, texts } = folderOf(t, SHOP);
  fs.rmSync(dir, { recursive: true });
  for (let i = 0; i < 3; i++) { assert.deepEqual(await texts.search('refund'), []); at.now += HOUR; }
  assert.equal(said.length, 1);
  assert.match(said[0], /can't be read/);
});

test('a folder that becomes a link to the dispatcher\'s own later isn\'t read, and what was read before is gone', async (t) => {
  const { dir, at, said, texts } = folderOf(t, SHOP);
  assert.equal((await texts.search('refunds')).length, 1);
  const job = path.join(HOME, '.j41', 'dispatcher', 'jobs', 'job-1');
  fs.mkdirSync(job, { recursive: true });
  fs.writeFileSync(path.join(job, 'description.txt'), 'zebra refunds: the order of a buyer');
  fs.rmSync(dir, { recursive: true });
  fs.symlinkSync(path.dirname(job), dir);
  for (let i = 0; i < 2; i++) {
    at.now += HOUR;
    assert.deepEqual([await texts.search('zebra'), await texts.search('refunds')], [[], []]);
  }
  assert.equal(said.length, 1);
  assert.match(said[0], /the dispatcher's own/);
});

test('what is over 20 MB isn\'t read, and the seller reads that once', async (t) => {
  const { said, at, texts } = folderOf(t, { 'a.txt': 'plum '.repeat(100), 'b.txt': 'quince '.repeat(100) }, { mostBytes: 600 });
  assert.equal((await texts.search('plum')).length, 1);
  assert.equal((await texts.search('quince')).length, 0);
  at.now += HOUR;
  await texts.search('plum');
  assert.equal(said.length, 1);
  assert.match(said[0], /1 of 2 texts/);
});

test('reading a large folder leaves the dispatcher room for its other work', async (t) => {
  const { texts } = folderOf(t, { 'all.md': Array.from({ length: 8000 }, (_, n) => `## Part ${n}\n\n${`word${n * 7} apple pie and cellar number ${n} `.repeat(12)}\n`).join('\n') });
  let turns = 0;
  const timer = setInterval(() => { turns += 1; }, 1);
  await texts.search('apple');
  clearInterval(timer);
  assert.ok(turns >= 10, `others had ${turns} turns`);
});
