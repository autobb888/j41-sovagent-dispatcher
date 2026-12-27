'use strict';
/** `skill updates`, and the look at the withdrawn ones that a running dispatcher takes once a day. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { addSkill } = require('../src/skills/add');
const { getFree } = require('../src/skills/get');
const { dailyLook, lookForUpdates } = require('../src/skills/updates');
const { NETWORK, SELLER, skillWorld } = require('./helpers/skill-buyer');
const { SKILL, folderWith, newFolder } = require('./helpers/skills');

const needs = { programs: ['python3'], websites: ['api.example.com'] };
async function setUp(t) {
  const world = skillWorld(t);
  const { zip, sha256 } = world.sell('get-weather', folderWith(t, SKILL), { needs });
  await getFree({ dir: world.dir, client: world.client, seller: SELLER, id: 'get-weather', chain: world.chain, fetchBytes: world.from(zip) });
  const lines = [];
  const common = { dir: world.dir, network: NETWORK, client: world.client, checkIdentity: world.checkIdentity, say: (line) => lines.push(line), log: (line) => lines.push(line) };
  return { world, sha256, lines, common, to: fs.realpathSync(newFolder(t, 'ai-')) };
}

test('a new edition is said, with the files that changed and the needs that are new', async (t) => {
  const { world, lines, common } = await setUp(t);
  const none = await lookForUpdates(common);
  assert.equal(none.skills[0].newEdition, null);
  world.sell('get-weather', folderWith(t, { 'SKILL.md': `${SKILL['SKILL.md']}more\n`, 'b.md': 'b\n' }), { needs: { ...needs, folders: ['~/notes'] } });
  const { skills: [row] } = await lookForUpdates(common);
  assert.equal(row.newEdition, 2);
  assert.deepEqual(row.files, { added: ['b.md'], changed: ['SKILL.md'], gone: ['scripts/get.py'] });
  assert.deepEqual(row.newNeeds, { programs: [], websites: [], folders: ['~/notes'], keys: [] });
  assert.match(lines.join('\n'), /needs something new: [^\n]*~\/notes/);
  assert.equal(fs.readdirSync(path.join(world.dir, 'skills')).filter((n) => /^[0-9a-f]{64}$/.test(n)).length, 1, 'nothing is fetched by itself');
});

test('a withdrawn one is said with its reason and its folder, and nothing is deleted', async (t) => {
  const { world, sha256, lines, common, to } = await setUp(t);
  await dailyLook(common);
  assert.deepEqual([lines, world.asked.includes('getWithdrawnSkills')], [[], false], 'where no AI has one nobody is asked');
  await addSkill({ ...common, what: 'get-weather', to, ask: async () => true, say: () => {} });
  world.withdraw(sha256, 'rights');
  await dailyLook(common);
  assert.match(lines.join('\n'), /Somebody else has the rights to it/);
  assert.ok(lines.join('\n').includes(path.join(to, 'get-weather')));
  assert.ok(fs.existsSync(path.join(to, 'get-weather', 'SKILL.md')));
  const { withdrawn } = await lookForUpdates(common);
  assert.deepEqual(withdrawn.map((w) => [w.id, w.reason, w.folders]), [['get-weather', 'rights', [path.join(to, 'get-weather')]]]);
  world.answer = { ...world.answer, signature: 'AAAA' };
  lines.length = 0;
  await dailyLook(common);
  assert.match(lines.join('\n'), /none that can be trusted/);
});

test('one that isn\'t for sale any more stays', async (t) => {
  const { world, common, lines } = await setUp(t);
  world.pages.clear();
  const { skills: [row] } = await lookForUpdates(common);
  assert.equal(row.code, 'SKILL_NOT_FOUND');
  assert.match(lines.join('\n'), /isn't for sale any more\. What you have stays/);
});
