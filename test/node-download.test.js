'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fetchSmall, fetchLarge, sha256Of } = require('../src/node/download');
const { serve } = require('./helpers/node-server');

const bytes = crypto.randomBytes(100_000);
const SMALL = { segment: 10_000, connections: 3, waitMs: 1 };

async function place(t, file = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-dl-'));
  const s = await serve({ '/big': { bytes, ...file } });
  t.after(async () => { await s.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { s, to: path.join(dir, 'big'), dir };
}
const ranges = (s) => s.asked.filter(([m]) => m === 'GET').map(([, , r]) => r);

test('a large file comes in pieces and is whole', async (t) => {
  const { s, to, dir } = await place(t);
  const seen = [];
  await fetchLarge({ url: `${s.url}/big`, to, onProgress: (p) => seen.push(p), ...SMALL });
  assert.ok(fs.readFileSync(to).equals(bytes));
  assert.deepEqual(fs.readdirSync(dir), ['big'], 'nothing is left beside it');
  assert.equal(ranges(s).length, 10);
  assert.deepEqual(seen.at(-1), { done: 100_000, total: 100_000 });
  assert.equal(await sha256Of(to), crypto.createHash('sha256').update(bytes).digest('hex'));
});

test('a disk that takes only a part of what it is given: the rest is written too', async (t) => {
  const { s, to } = await place(t);
  const handle = await fs.promises.open(__filename, 'r');
  const its = Object.getPrototypeOf(handle);
  await handle.close();
  const { write } = its;
  t.mock.method(its, 'write', function part(d, from, length, at) { return write.call(this, d, from, Math.min(length, 700), at); });
  await fetchLarge({ url: `${s.url}/big`, to, ...SMALL });
  assert.ok(fs.readFileSync(to).equals(bytes));
});

test('cut off in the middle, it goes on where it stopped', async (t) => {
  const { s, to } = await place(t);
  const stop = new AbortController();
  await assert.rejects(fetchLarge({ url: `${s.url}/big`, to, signal: stop.signal, onProgress: ({ done }) => { if (done >= 50_000) stop.abort(); }, ...SMALL }), { code: 'NODE_DOWNLOAD' });
  assert.ok(!fs.existsSync(to), 'half a file never has the name of a whole one');
  const before = ranges(s).length;
  const seen = [];
  await fetchLarge({ url: `${s.url}/big`, to, onProgress: ({ done }) => seen.push(done), ...SMALL });
  assert.ok(fs.readFileSync(to).equals(bytes));
  assert.ok(seen[0] >= 50_000, 'what was there counts from the start');
  assert.ok(ranges(s).length - before <= 5, `asked ${ranges(s).length - before} pieces again`);
});

test('a connection that breaks is tried again; one that always breaks ends it, and says that nothing is lost', async (t) => {
  const { s, to } = await place(t, { breaks: 4 });
  await fetchLarge({ url: `${s.url}/big`, to, ...SMALL });
  assert.ok(fs.readFileSync(to).equals(bytes));
  fs.rmSync(to);
  s.files['/big'].breaks = 1e9;
  await assert.rejects(fetchLarge({ url: `${s.url}/big`, to, ...SMALL }), { code: 'NODE_DOWNLOAD', message: /goes on where it stopped/ });
});

test('another file at the same place since: what was fetched before isn\'t mixed with it', async (t) => {
  const { s, to } = await place(t);
  const stop = new AbortController();
  await assert.rejects(fetchLarge({ url: `${s.url}/big`, to, signal: stop.signal, onProgress: ({ done }) => { if (done >= 50_000) stop.abort(); }, ...SMALL }));
  const other = crypto.randomBytes(100_000);
  s.files['/big'] = { bytes: other, etag: '"2"' };
  await fetchLarge({ url: `${s.url}/big`, to, ...SMALL });
  assert.ok(fs.readFileSync(to).equals(other));
});

test('it is replaced while it comes: that ends it, with nothing kept', async (t) => {
  const { s, to } = await place(t);
  let isNew = false;
  const p = fetchLarge({ url: `${s.url}/big`, to, onProgress: ({ done }) => { if (!isNew && done >= 30_000) { isNew = true; s.files['/big'] = { bytes: crypto.randomBytes(100_000), etag: '"2"' }; } }, ...SMALL });
  await assert.rejects(p, { code: 'NODE_DOWNLOAD_CHANGED' });
  assert.ok(!fs.existsSync(to));
  await fetchLarge({ url: `${s.url}/big`, to, ...SMALL });
  assert.deepEqual(fs.readFileSync(to), s.files['/big'].bytes);
});

test('refused before a byte: a size that isn\'t the one expected, a server that sends no pieces, one that says no', async (t) => {
  const { s, to } = await place(t);
  await assert.rejects(fetchLarge({ url: `${s.url}/big`, to, bytes: 99, ...SMALL }), { code: 'NODE_DOWNLOAD' });
  await assert.rejects(fetchLarge({ url: `${s.url}/big`, to, maxBytes: 99_999, ...SMALL }), { code: 'NODE_DOWNLOAD' });
  assert.equal(ranges(s).length, 0);
  await assert.rejects(fetchLarge({ url: `${s.url}/none`, to, ...SMALL }), { code: 'NODE_DOWNLOAD' });
  s.files['/big'].noRanges = true;
  await assert.rejects(fetchLarge({ url: `${s.url}/big`, to, ...SMALL }), { code: 'NODE_DOWNLOAD_CHANGED' });
});

test('a small file is read in memory, up to its limit, and never longer than its time', async (t) => {
  const { s } = await place(t);
  assert.deepEqual(await fetchSmall(`${s.url}/big`, { maxBytes: 100_000 }), bytes);
  await assert.rejects(fetchSmall(`${s.url}/big`, { maxBytes: 99_999 }), { code: 'NODE_DOWNLOAD' });
  await assert.rejects(fetchSmall(`${s.url}/none`, { maxBytes: 10 }), { code: 'NODE_DOWNLOAD' });
  s.files['/big'].slowMs = 3000;
  await assert.rejects(fetchSmall(`${s.url}/big`, { maxBytes: 100_000, timeoutMs: 50 }), { code: 'NODE_DOWNLOAD' });
});
