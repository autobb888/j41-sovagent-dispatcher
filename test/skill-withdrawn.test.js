'use strict';
/** The list of withdrawn skills: only one that Junction41 signed counts, and never an older one than was here before. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { askWithdrawn } = require('../src/skills/withdrawn');
const { NETWORK, skillWorld } = require('./helpers/skill-buyer');
const { testKey } = require('./helpers/real-identity');

const SHA = 'ab'.repeat(32);
const ask = (world, over = {}) => askWithdrawn({ dir: world.dir, client: world.client, checkIdentity: world.checkIdentity, chainTime: async () => Date.now() / 1000 - 60, network: NETWORK, ...over });
const DAY = 86400;
/** The list as Junction41 signed it so many days ago. */
const signedAgo = (world, days) => { world.signedAt = Math.floor(Date.now() / 1000 - days * DAY); world.sign(); };

test('a list with Junction41\'s signature counts, and its number is kept', async (t) => {
  const world = skillWorld(t);
  assert.deepEqual(await ask(world), { ok: true, no: 0, ts: (await ask(world)).ts, list: [] });
  world.withdraw(SHA);
  const { ok, no, list } = await ask(world);
  assert.deepEqual({ ok, no, list }, { ok: true, no: 1, list: [{ sha256: SHA, reason: 'harmful', day: '2026-12-20' }] });
  assert.equal(JSON.parse(fs.readFileSync(path.join(world.dir, 'skills', `withdrawn-${NETWORK}.json`))).no, 1);
});

test('without a good signature there is no list, and it says why', async (t) => {
  const world = skillWorld(t);
  const good = world.answer;
  const refused = async (message) => {
    const is = await ask(world);
    assert.equal(is.ok, false);
    assert.equal(is.code, 'NO_WITHDRAWN_LIST');
    assert.match(is.message, message);
  };
  world.answer = { ...good, signature: undefined };
  await refused(/signature/);
  world.answer = { ...good, signature: 'AAAA' };
  await refused(/signature/);
  world.withdraw(SHA);
  world.answer = { ...world.answer, list: [], no: 1 }; // the entry was taken out on the way
  await refused(/isn't the one that Junction41 signed/);
  world.answer = good;
  world.keys.set([...world.keys.keys()][0], testKey()); // somebody else's key
  await refused(/signature/);
  world.keys.clear();
  await refused(/couldn't be checked/);
  world.client.getWithdrawnSkills = async () => { throw Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' }); };
  await refused(/doesn't give the list/);
  assert.equal(fs.existsSync(path.join(world.dir, 'skills', `withdrawn-${NETWORK}.json`)), false, 'nothing of it was kept');
});

test('an old list that is handed out again is refused', async (t) => {
  const world = skillWorld(t);
  const old = world.answer;
  world.withdraw(SHA);
  await ask(world);
  world.answer = old;
  const is = await ask(world);
  assert.equal(is.ok, false);
  assert.match(is.message, /older than the one/);
});

test('a list that Junction41 signed more than three days ago is refused with its age, also on a computer that never had one', async (t) => {
  const world = skillWorld(t);
  signedAgo(world, 2.9);
  assert.equal((await ask(world)).ok, true);
  const file = path.join(world.dir, 'skills', `withdrawn-${NETWORK}.json`);
  const kept = fs.readFileSync(file, 'utf8');
  signedAgo(world, 5.5);
  assert.deepEqual(await ask(world), { ok: false, code: 'WITHDRAWN_LIST_OLD', message: 'Junction41\'s list of withdrawn skills is 5 days old, so nobody knows what was withdrawn since.' });
  assert.equal(fs.readFileSync(file, 'utf8'), kept);
  // One that nobody signed says nothing about days.
  world.answer = { ...world.answer, signature: 'AAAA' };
  assert.match((await ask(world)).message, /signature/);
});

test('a clock that is wrong by more than a day is said, whichever way it is wrong', async (t) => {
  const world = skillWorld(t);
  const real = Date.now() / 1000;
  /** This computer's clock is so many days off, the chain and Junction41 have the real time. */
  const off = (days, over) => ask(world, { chainTime: async () => real - 60, now: () => real + days * DAY, ...over });
  const isWrong = async (is, message) => { const { ok, code, message: says } = await is; assert.deepEqual([ok, code], [false, 'CLOCK_WRONG'], says); assert.match(says, message); };
  signedAgo(world, 0.5);
  for (const days of [-1.2, -10, 1.2, 10]) await isWrong(off(days), /^This computer's clock says \d{4}-\d\d-\d\d \d\d:\d\d UTC, and the newest block of the chain is from \d{4}-[^.]+\. /);
  for (const days of [-0.9, 0, 0.9]) assert.equal((await off(days)).ok, true, `${days}`);
  // A clock that is behind makes an old list look new.
  signedAgo(world, 6);
  await isWrong(off(-5), /newest block/);
  // The node doesn't say what time it is: then a list from tomorrow does.
  signedAgo(world, 0);
  const silent = [async () => null, async () => { throw new Error('no answer'); }, undefined];
  for (const chainTime of silent) {
    await isWrong(off(-3, { chainTime }), /Junction41 signed its list on/);
    assert.equal((await off(0, { chainTime })).ok, true);
  }
  // A chain that stands still, with a list from today: the clock is right.
  assert.equal((await off(0, { chainTime: async () => real - 4 * DAY })).ok, true);
  // A list from the future on a computer whose clock is that of the chain: the list is what is wrong.
  signedAgo(world, -4);
  const { code, message } = await off(0);
  assert.equal(code, 'NO_WITHDRAWN_LIST');
  assert.match(message, /still to come/);
});
