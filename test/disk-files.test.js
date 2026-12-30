'use strict';
/** src/disk-files.js where its users don't show it: the folders, and how a name is cut. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { endOfName, makeFolder } = require('../src/disk-files');

test('makeFolder: with those above it, only for its owner; a file in its place, and a place where nothing can be made, end with an error', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const deep = path.join(root, 'a/b/c');
  makeFolder(deep);
  makeFolder(deep);
  for (const folder of [deep, path.dirname(deep), path.join(root, 'a')]) assert.equal(fs.statSync(folder).mode & 0o777, 0o700);
  const file = path.join(root, 'file');
  fs.writeFileSync(file, '');
  assert.throws(() => makeFolder(file), { code: 'EEXIST', path: file });
  assert.throws(() => makeFolder(path.join(file, 'below')), { code: 'ENOTDIR' });
  assert.throws(() => makeFolder('/proc/nope/data'), { syscall: 'mkdir' }); // Node's `recursive` never returns here
});

test('endOfName: a long name keeps its end, and no letter is cut in two', () => {
  assert.equal(endOfName('brief.txt', 9), 'brief.txt');
  assert.equal(endOfName('my-brief.txt', 9), 'brief.txt');
  assert.equal(endOfName('😀😀.txt', 11), '😀.txt');
});
