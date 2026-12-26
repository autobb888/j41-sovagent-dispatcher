'use strict';
// What the files of finished sales say about what may be deleted: the files themselves, and the editions that were sold.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { KEPT_MS, reviewSales, deletePastSales, isSale, isSaleOf, salesOf } = require('../src/dataset-sale-files');

const DAY = 24 * 3600 * 1000;
const NOW = Date.parse('2026-12-17T12:00:00Z');
const now = new Date(NOW);

/** An agent's folder of sales, and what puts something into it that is so many days old. */
function setUp(t) {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sale-files-'));
  const dir = path.join(agentDir, 'datasets', 'sales');
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => {
    for (const name of fs.readdirSync(dir)) if (!fs.lstatSync(path.join(dir, name)).isSymbolicLink()) fs.chmodSync(path.join(dir, name), 0o700);
    fs.rmSync(agentDir, { recursive: true, force: true });
  });
  const aged = (name, days) => fs.lutimesSync(path.join(dir, name), now, new Date(NOW - days * DAY));
  const put = (name, days, text = '') => { fs.writeFileSync(path.join(dir, name), text); aged(name, days); };
  return {
    agentDir, dir, put,
    names: () => fs.readdirSync(dir).sort(),
    folder: (name, days) => { fs.mkdirSync(path.join(dir, name)); aged(name, days); },
    link: (name, to, days) => { fs.symlinkSync(to, path.join(dir, name)); aged(name, days); },
    /** A sale's file. `days` ago it came to this step. */
    sale: (step, days, more = {}) => {
      const jobId = crypto.randomUUID();
      const state = { v: 1, jobId, agentId: 'agent-1', step, since: new Date(NOW - days * DAY).toISOString(), at: new Date(NOW - days * DAY).toISOString(), dataset: 'apples', edition: 1, ...more };
      put(`${jobId}.json`, days, JSON.stringify(state));
      return jobId;
    },
  };
}
/** The number of a hire: of the form of before, or of a whole order. */
const hash = (bytes = 16) => crypto.randomBytes(bytes).toString('hex');
const ids = (past) => past.map(({ jobId }) => jobId).sort();

test('a sale is kept until nobody can ask for its data once more: an hour to pay, a day for a late payment, 7 days to complain, the check, and a day to deliver', () => {
  assert.ok(KEPT_MS >= 9 * DAY + 12 * 3600 * 1000 && KEPT_MS < 11 * DAY);
});

test('an edition is needed as long as a sale of it is open or may come back', (t) => {
  for (const [step, days, isNeeded, isPast] of [
    ['offered', 0, true, false], ['checked', 0, true, false], ['sealed', 0.5, true, false], ['uploaded', 0.5, true, false], ['uploaded', 100, true, false],
    ['posted', 0, true, false], ['posted', 7, true, false], ['posted', 9.5, true, false], ['posted', 11, false, true],
    ['declining', 0, false, false], ['declining', 100, false, false],
    ['declined', 0, false, false], ['declined', 9.5, false, false], ['declined', 11, false, true], ['over', 9.5, false, false], ['over', 11, false, true],
  ]) {
    const { agentDir, sale } = setUp(t);
    const jobId = sale(step, days);
    const { needed, past } = reviewSales(agentDir, now);
    assert.deepEqual([needed, ids(past)], [isNeeded ? [{ datasetId: 'apples', number: 1 }] : [], isPast ? [jobId] : []], `${step} ${days}`);
  }
});

test('a sale that the buyer complains about now is kept, however old it is, and so is its edition', (t) => {
  const { agentDir, dir, sale, names } = setUp(t);
  const [old, disputed, damaged] = [sale('posted', 30), sale('posted', 30), sale('posted', 30)];
  fs.writeFileSync(path.join(dir, `${damaged}.json`), '{');
  fs.utimesSync(path.join(dir, `${damaged}.json`), now, new Date(NOW - 30 * DAY));
  const keep = [disputed, damaged];
  assert.deepEqual([reviewSales(agentDir, now, keep).needed.length, ids(reviewSales(agentDir, now, keep).past)], [1, [old]]);
  assert.equal(deletePastSales(agentDir, now, keep), 1);
  assert.deepEqual(names(), [`${disputed}.json`, `${damaged}.json`].sort());
});

test('each edition is named once, and an agent without sales needs none', (t) => {
  const { agentDir, sale, dir } = setUp(t);
  for (const edition of [1, 2, 1]) sale('posted', 1, { edition });
  sale('posted', 1, { dataset: 'pears' });
  assert.deepEqual(reviewSales(agentDir, now).needed.map((e) => `${e.datasetId} ${e.number}`).sort(), ['apples 1', 'apples 2', 'pears 1']);
  fs.rmSync(dir, { recursive: true });
  assert.deepEqual(reviewSales(agentDir, now), { needed: [], past: [] });
  assert.equal(deletePastSales(agentDir, now), 0);
  fs.mkdirSync(dir);
});

test('a sale whose parts are still there isn\'t past, whatever its file says', (t) => {
  const { agentDir, sale, folder, names } = setUp(t);
  const jobId = sale('posted', 50);
  folder(jobId, 50);
  assert.deepEqual([reviewSales(agentDir, now).past, deletePastSales(agentDir, now)], [[], 0]);
  assert.deepEqual(names(), [jobId, `${jobId}.json`]);
});

test('a file that can\'t be read, or says nothing, stops everything as long as its sale may count, and then nothing', (t) => {
  for (const [name, spoil, code] of [['no right', (file) => fs.chmodSync(file, 0), 'EACCES'], ['half written', (file) => fs.writeFileSync(file, '{"v":1,'), 'NOT_JSON']]) {
    for (const hasFolder of [false, true]) {
      const { agentDir, dir, sale, folder, names } = setUp(t);
      const old = sale('posted', 50);
      const jobId = sale('posted', 3);
      const file = path.join(dir, `${jobId}.json`);
      spoil(file);
      if (hasFolder) folder(jobId, 3);
      fs.utimesSync(file, now, new Date(NOW - 9.5 * DAY));
      for (const look of [reviewSales, deletePastSales]) assert.throws(() => look(agentDir, now), { code, path: file }, name);
      assert.ok(names().includes(`${old}.json`), 'nothing was deleted');
      fs.utimesSync(file, now, new Date(NOW - 11 * DAY));
      assert.deepEqual(ids(reviewSales(agentDir, now).past), (hasFolder ? [old] : [old, jobId]).sort(), name);
      assert.equal(deletePastSales(agentDir, now), hasFolder ? 1 : 2);
      assert.deepEqual(names(), hasFolder ? [jobId, `${jobId}.json`] : []);
    }
  }
});

test('the folder can\'t be read: nothing is known', (t) => {
  const { agentDir, dir, sale } = setUp(t);
  sale('posted', 50);
  fs.chmodSync(dir, 0);
  try {
    for (const look of [reviewSales, deletePastSales]) assert.throws(() => look(agentDir, now), { code: 'EACCES' });
  } finally {
    fs.chmodSync(dir, 0o700);
  }
});

const LEFT = ['lock', 'lock.tmp.123.4', 'lock.steal', 'lock.steal.123', 'lock.new.77.8', 'json.tmp'];

test('a sale that is past goes with its link, its lock and what a killed program left; nothing of the others goes', (t) => {
  const { agentDir, sale, link, put, names, folder } = setUp(t);
  const hashes = [hash(), hash(32), hash()];
  const [past, young, open] = [sale('posted', 11, { order: { jobHash: hashes[0] } }), sale('posted', 7, { order: { jobHash: hashes[1] } }), sale('offered', 0)];
  folder(open, 0);
  [past, young, open].forEach((jobId, i) => {
    link(hashes[i], `${jobId}.json`, 11);
    for (const rest of LEFT) put(`${jobId}.${rest}`, 11);
  });
  assert.equal(deletePastSales(agentDir, now), 1);
  const stays = (jobId, i) => [hashes[i], `${jobId}.json`, ...LEFT.map((rest) => `${jobId}.${rest}`)];
  assert.deepEqual(names(), [...stays(young, 1), ...stays(open, 2), open].sort());
});

test('a link goes with its file, also when the file doesn\'t say whose it is; one to another sale stays', (t) => {
  const { agentDir, sale, link, names } = setUp(t);
  const [first, second] = [hash(32), hash()];
  const past = sale('posted', 11);
  const young = sale('posted', 1);
  link(first, `${past}.json`, 1);
  const thief = sale('declined', 11, { order: { jobHash: second } });
  link(second, `${young}.json`, 11);
  assert.equal(deletePastSales(agentDir, now), 2);
  assert.deepEqual(names(), [`${young}.json`, second].sort(), thief);
});

test('what has no sale goes when it is old: a link or a lock may be there before the first note is', (t) => {
  const { agentDir, link, put, names } = setUp(t);
  const jobId = crypto.randomUUID();
  const links = [hash(), hash(32)];
  link(links[0], `${jobId}.json`, 9.5);
  link(links[1], `${crypto.randomUUID()}.json`, 11);
  put(`${jobId}.lock`, 9.5);
  put(`${crypto.randomUUID()}.lock`, 11);
  put('a note of the seller.txt', 100);
  assert.equal(deletePastSales(agentDir, now), 0);
  assert.deepEqual(names(), [links[0], `${jobId}.lock`, 'a note of the seller.txt'].sort());
});

test('a job is a sale here if its file or its folder is there', (t) => {
  const { agentDir, sale, folder } = setUp(t);
  const done = sale('posted', 1);
  const begun = crypto.randomUUID();
  folder(begun, 0);
  assert.deepEqual([done, begun, crypto.randomUUID(), '..', undefined, 7, `${done}.json`].map((id) => isSaleOf(agentDir, id)), [true, true, false, false, false, false, false]);
  assert.equal(salesOf(agentDir).length, 1);
  // Or if anything that was heard of it says so.
  const other = { id: crypto.randomUUID(), serviceType: 'dataset', datasetTerms: { v: 1 } };
  assert.equal(isSale(agentDir), false);
  for (const nothing of [[null], [undefined, other], [{ sale: null }], [{ sale: true }], [{ sealedSale: 'true' }], [{ sealedSale: false }, { datasetTerms: null }], [{ datasetTerms: { v: '2' } }]]) assert.equal(isSale(agentDir, ...nothing), false, JSON.stringify(nothing));
  for (const heard of [{ sale: {} }, { sealedSale: true }, { datasetTerms: { v: 2 } }, { id: done }, { id: begun }]) {
    assert.equal(isSale(agentDir, heard), true);
    assert.equal(isSale(agentDir, null, other, heard, other), true, JSON.stringify(heard));
  }
});
