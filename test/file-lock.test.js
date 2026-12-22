'use strict';
/** src/file-lock.js: what a full disk leaves, and a lock whose owner's number belongs to another process. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { acquireFileLock, releaseFileLock } = require('../src/file-lock');

function folderOf(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const QUICK = { timeoutMs: 100, staleMs: 50 };

test('a disk that fills up while the lock is made: it throws, and nothing of it stays', async (t) => {
  const dir = folderOf(t);
  const { writeFileSync } = fs;
  t.mock.method(fs, 'writeFileSync', (file, text, options) => {
    writeFileSync(file, '', options);
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', syscall: 'write' });
  });
  await assert.rejects(acquireFileLock(path.join(dir, 'a.lock'), QUICK), { code: 'ENOSPC' });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a lock whose number is in use is taken over only when the caller knows that its owner is gone', async (t) => {
  const lock = path.join(folderOf(t), 'a.lock');
  const theirs = `${process.ppid}:1:theirs`;
  const asked = [];
  const isLeftover = (answer) => (raw) => { asked.push(raw); return answer; };
  for (const gate of [null, theirs]) {
    fs.writeFileSync(lock, theirs);
    if (gate) fs.writeFileSync(`${lock}.steal`, gate);
    assert.equal(await acquireFileLock(lock, QUICK), null);
    assert.equal(await acquireFileLock(lock, { ...QUICK, isLeftover: isLeftover(false) }), null);
    assert.equal(fs.readFileSync(lock, 'utf8'), theirs);
    const mine = await acquireFileLock(lock, { ...QUICK, isLeftover: isLeftover(true) });
    assert.equal(fs.readFileSync(lock, 'utf8'), mine);
    assert.deepEqual([...new Set(asked)], [theirs]);
    releaseFileLock(lock, mine);
    assert.deepEqual(fs.readdirSync(path.dirname(lock)), gate ? ['a.lock.steal'] : [], 'nobody takes the gate of another away: the next one goes past it');
  }
});
