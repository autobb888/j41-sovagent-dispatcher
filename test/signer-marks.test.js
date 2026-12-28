'use strict';
/** The mark beside each key (src/signer/marks.js): who signs with it, and whether a node may have it. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readMark, writeMark } = require('../src/signer/marks');

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, 'signing.json') };
}

test('no file means light, and nothing is written by looking', (t) => {
  const { dir, file } = folder(t);
  assert.deepEqual(readMark(dir), { state: 'light', isGiven: false });
  assert.deepEqual(readMark(path.join(dir, 'nobody')), { state: 'light', isGiven: false });
  assert.equal(fs.existsSync(file), false);
});

test('a mark is read as it was written, only for its owner, and a change names only what changes', (t) => {
  const { dir, file } = folder(t);
  assert.deepEqual(writeMark(dir, { state: 'moving' }), { state: 'moving', isGiven: false });
  assert.deepEqual(writeMark(dir, { isGiven: true }), { state: 'moving', isGiven: true });
  assert.deepEqual(writeMark(dir, { state: 'full' }), { state: 'full', isGiven: true });
  assert.deepEqual(readMark(dir), { state: 'full', isGiven: true });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['signing.json']);
  assert.deepEqual(writeMark(dir, { state: 'light', isGiven: false }), { state: 'light', isGiven: false });
});

test('one that can\'t be understood is broken, and the node may have the key', (t) => {
  const { dir, file } = folder(t);
  for (const text of ['', '{', 'null', '[]', '"full"', '{}', '{"state":"full"}', '{"state":"FULL","isGiven":true}', '{"state":"toString","isGiven":false}', '{"state":"light","isGiven":"no"}']) {
    fs.writeFileSync(file, text);
    assert.deepEqual(readMark(dir), { state: 'broken', isGiven: true }, text);
  }
  assert.throws(() => writeMark(dir, { isGiven: false }), /state/, 'who signs has to be said');
  assert.deepEqual(writeMark(dir, { state: 'moving' }), { state: 'moving', isGiven: true });
  assert.throws(() => writeMark(dir, { state: 'heavy' }), /state/);
  assert.deepEqual(readMark(dir), { state: 'moving', isGiven: true });
});

test('one that can\'t be read isn\'t light', (t) => {
  const { dir, file } = folder(t);
  fs.mkdirSync(file); // EISDIR, as good as a disk that fails
  assert.deepEqual(readMark(dir), { state: 'broken', isGiven: true });
});

test('it is on the disk when it returns, and a write that fails leaves the one before it', (t) => {
  const { dir } = folder(t);
  writeMark(dir, { state: 'moving' });
  const order = [];
  for (const name of ['fsyncSync', 'renameSync']) {
    const real = fs[name];
    t.mock.method(fs, name, (...a) => { order.push(name); return real(...a); });
  }
  writeMark(dir, { state: 'full' });
  assert.deepEqual(order, ['fsyncSync', 'renameSync', 'fsyncSync'], 'the file, its name, and the folder that has the name');
  t.mock.restoreAll();
  t.mock.method(fs, 'fsyncSync', () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); });
  assert.throws(() => writeMark(dir, { state: 'light' }), { code: 'ENOSPC' });
  t.mock.restoreAll();
  assert.deepEqual(readMark(dir), { state: 'full', isGiven: false });
  assert.deepEqual(fs.readdirSync(dir), ['signing.json']);
});
