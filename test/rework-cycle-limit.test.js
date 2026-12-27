'use strict';
/**
 * The limit of a policy's reworks (`maxReworkCycles`), and what is counted for it: the reworks that were delivered (src/rework-cycles.js).
 *
 * The count is in a file, because a dispute outlives its worker: one inside the worker began at zero with every new one. And the dispatcher asks it
 * before it offers a rework that the worker would refuse, because the buyer would wait for a delivery that never comes.
 */
process.env.NODE_ENV = 'test';
const { after, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readReworks, offeredOf, deliveredOf, noteOffer } = require('../src/rework-cycles');

const JOB = '538c039b-6ee8-48a6-aeb5-21f3980727b0';
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-rework-')); // never the real one
const FILE = path.join(DIR, 'rework-cycles.json');
after(() => fs.rmSync(DIR, { recursive: true, force: true }));
beforeEach(() => fs.rmSync(FILE, { force: true }));

/** The hire as Junction41 shows it: when its work was last delivered. */
const at = (n) => ({ timestamps: { delivered: n === null ? null : `2026-12-0${n}T10:00:00.000Z` } });
const offered = () => offeredOf(readReworks(FILE), JOB);
const delivered = (job, id = JOB) => deliveredOf(readReworks(FILE), id, job);

test('a hire without a rework: none', () => {
  assert.deepEqual([readReworks(FILE), offered(), delivered(at(1))], [{}, 0, 0]);
});

test('one counts once it is delivered, however often it was offered', () => {
  assert.equal(noteOffer(FILE, JOB, at(1)), 1);
  assert.equal(delivered(at(1)), 0, 'offered, declined, not paid, or it never came');
  assert.equal(noteOffer(FILE, JOB, at(1)), 2);
  assert.equal(noteOffer(FILE, JOB, at(1)), 3);
  assert.deepEqual([offered(), delivered(at(1))], [3, 0]);
  assert.equal(delivered(at(2)), 1, 'the third one came');
  noteOffer(FILE, JOB, at(2));
  assert.deepEqual([offered(), delivered(at(2)), delivered(at(3))], [4, 1, 2]);
});

test('a dispute before anything was delivered: the first delivery after the offer is that rework', () => {
  noteOffer(FILE, JOB, at(null));
  assert.deepEqual([delivered(at(null)), delivered(at(1))], [0, 1]);
});

test('a hire that Junction41 couldn\'t be asked about is held against nobody, and what was counted stays', () => {
  noteOffer(FILE, JOB, at(1));
  noteOffer(FILE, JOB, at(2));
  assert.equal(delivered({ id: JOB }), 1);
  assert.equal(noteOffer(FILE, JOB, { id: JOB }), 3);
  assert.deepEqual([delivered({ id: JOB }), delivered(at(3))], [1, 1]);
});

test('each hire has its own', () => {
  noteOffer(FILE, JOB, at(1));
  assert.deepEqual([delivered(at(2)), delivered(at(2), 'another')], [1, 0]);
});

test('the number that a dispatcher kept until 2.42 keeps nobody out, and the payment of the rework under way stays under its number', () => {
  fs.writeFileSync(FILE, JSON.stringify({ [JOB]: 2, negative: -3, words: 'two' }));
  assert.deepEqual([offered(), delivered(at(1)), delivered(at(2))], [2, 0, 0]);
  assert.deepEqual(['negative', 'words'].map((id) => [offeredOf(readReworks(FILE), id), delivered(at(1), id)]), [[0, 0], [0, 0]]);
  assert.equal(noteOffer(FILE, JOB, at(2)), 3);
  assert.deepEqual([delivered(at(2)), delivered(at(3))], [0, 1]);
});

test('a damaged file reads as none, and the next offer makes a whole one', () => {
  for (const text of ['{ not json', 'null', '7']) {
    fs.writeFileSync(FILE, text);
    assert.deepEqual([readReworks(FILE), offered()], [{}, 0], text);
  }
  noteOffer(FILE, JOB, at(1));
  assert.deepEqual([offered(), fs.readdirSync(DIR)], [1, ['rework-cycles.json']]);
});

test('one that can\'t be written down is said, and fails no answer', (t) => {
  const said = [];
  t.mock.method(console, 'error', (line) => said.push(line));
  assert.equal(noteOffer(path.join(DIR, 'no-such-folder', 'x.json'), JOB, at(1)), null);
  assert.match(said.join(), /couldn't be noted/);
});
