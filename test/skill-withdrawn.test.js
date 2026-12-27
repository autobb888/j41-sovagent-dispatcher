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
const ask = (world) => askWithdrawn({ dir: world.dir, client: world.client, checkIdentity: world.checkIdentity, network: NETWORK });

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
