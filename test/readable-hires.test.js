'use strict';
/** Since when no order is taken that Junction41 can read: noted when it was heard first, for good, and held against the time that the buyer signed. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createReadableHires, orderedAt } = require('../src/readable-hires');
const { newBuyer, newJob, signedJob } = require('./helpers/signed-hire');

const START = Date.parse('2027-01-10T12:00:00Z');
const MINUTE = 60_000;
const at = (ms) => ({ createdAt: new Date(ms).toISOString() });

function scene(t) {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'readable-')), 'dispatcher');
  t.after(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true }));
  const s = { dir, clock: START, isOver: false, asked: 0, file: path.join(dir, 'readable-hires.json') };
  s.version = async () => { s.asked += 1; if (s.isOver === 'away') throw new Error('away'); return s.isOver === null ? { features: [] } : { features: [], hires: { sealedOnly: s.isOver, readableUntil: null } }; };
  s.make = () => createReadableHires({ dir, now: () => s.clock });
  return s;
}

test('while Junction41 takes them, every one is taken here, and nothing is noted', async (t) => {
  const s = scene(t);
  for (const isOver of [false, null, 'away']) {
    s.isOver = isOver;
    const it = s.make();
    assert.equal(await it.endedAt(s.version), null);
    assert.equal(await it.isTooLate(at(START + MINUTE), s.version), false);
  }
  assert.equal(fs.existsSync(s.file), false);
});

test('once it says that every hire is sealed: one from before is taken, and none after', async (t) => {
  const s = scene(t);
  s.isOver = true;
  const it = s.make();
  assert.equal(await it.endedAt(s.version), START);
  s.clock += 60 * MINUTE;
  assert.equal(await it.isTooLate(at(START - MINUTE), s.version), false);
  assert.equal(await it.isTooLate(at(START), s.version), false);
  assert.equal(await it.isTooLate(at(START + 1), s.version), true);
  assert.equal(await it.isTooLate({}, s.version), true, 'nobody says when it was ordered');
});

test('the moment stays: after a restart, and whatever Junction41 says later', async (t) => {
  const s = scene(t);
  s.isOver = true;
  await s.make().endedAt(s.version);
  s.clock += 24 * 60 * MINUTE;
  for (const isOver of [false, null, 'away', true]) {
    s.isOver = isOver;
    assert.equal(await s.make().endedAt(s.version), START);
  }
  assert.equal(s.asked, 1);
});

test('a note that can\'t be read opens nothing again', async (t) => {
  const s = scene(t);
  s.isOver = true;
  await s.make().endedAt(s.version);
  for (const text of ['', '{', '{"v":1}', '{"v":1,"endedAt":"x"}']) {
    fs.writeFileSync(s.file, text);
    assert.equal(await s.make().isTooLate(at(START - MINUTE), s.version), true, text);
  }
});

test('it is asked once in five minutes, and at once again where it couldn\'t be asked', async (t) => {
  const s = scene(t);
  const it = s.make();
  await it.endedAt(s.version);
  await it.endedAt(s.version);
  assert.equal(s.asked, 1);
  s.clock += 5 * MINUTE;
  s.isOver = 'away';
  await it.endedAt(s.version);
  await it.endedAt(s.version);
  assert.equal(s.asked, 3);
  s.isOver = true;
  assert.equal(await it.endedAt(s.version), START + 5 * MINUTE);
});

test('the time is the one that the buyer signed, whatever Junction41 shows beside it', () => {
  assert.equal(orderedAt(at(START)), START);
  assert.equal(orderedAt({ timestamps: { created: '2027-01-10T12:00:00Z' }, createdAt: '2020-01-01T00:00:00Z' }), START);
  const buyer = newBuyer();
  const early = { timestamps: { created: '2020-01-01T00:00:00Z' }, createdAt: '2020-01-01T00:00:00Z' };
  assert.equal(orderedAt(newJob({ buyer, order: { ts: START / 1000 }, ...early })), START);
  assert.equal(orderedAt(signedJob({ buyer, order: { timestamp: START / 1000 }, ...early })), START);
  assert.ok(Number.isNaN(orderedAt({})));
});
