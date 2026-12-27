'use strict';
/** A folder with a skill goes on sale the way of a dataset: packed, copied as an edition, in the catalog, and its hash on the chain. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { checkFileList, readPackage } = require('@junction41/sovagent-sdk/sovskills');
const { hashes } = require('../src/sovdata-hashes');
const { validateCatalog } = require('../src/dataset-catalog');
const { hexOf } = require('../src/skills/package');
const { publishedRecordPath, runDatasetsPublish } = require('../src/datasets-cli');
const { SKILL, folderWith, needsOf, skillSeller } = require('./helpers/skills');

const NEEDS = needsOf({ programs: ['python3'], websites: ['api.example.com'] });
const GIVEN = { title: 'Get the weather', description: 'Says the weather of a place.', price: '0.5', licence: 'MIT', needs: NEEDS };

test('a skill for money: the same package again is the same edition, and another one is the next', async (t) => {
  const seller = skillSeller(t);
  const folder = folderWith(t, SKILL);
  const is = await seller.publish(folder, { id: 'get-weather', ...GIVEN });
  assert.equal(is.ok, true, is.message);
  const { v, record } = seller.onSale('get-weather');
  assert.equal(v, 2);
  assert.deepEqual([record.kind, record.wholePrice, record.free, record.format, record.licence, record.needs, record.fileName, record.edition.number],
    ['package', { currency: 'VRSCTEST', amount: '0.5' }, undefined, 'skill-md', 'MIT', NEEDS, 'get-weather.zip', 1]);
  const copy = seller.copy('get-weather', 1);
  assert.deepEqual(readPackage(fs.readFileSync(copy.file)).files.map((f) => f.path), ['SKILL.md', 'scripts/get.py']);
  assert.equal(checkFileList(fs.readFileSync(copy.list), hashes).sha256, record.filesSha256);
  assert.equal(seller.entry().catalog, seller.catalogHash());

  // the same again, and what was given before needn't be said a second time
  const again = await seller.publish(folder, { id: 'get-weather' });
  assert.deepEqual([again.ok, again.edition, again.unchanged], [true, 1, true]);
  fs.writeFileSync(path.join(folder, 'more.md'), 'More.\n');
  assert.equal((await seller.publish(folder, { id: 'get-weather' })).edition, 2);
  // what it says it needs belongs to the edition too
  assert.equal((await seller.publish(folder, { id: 'get-weather', needs: { ...NEEDS, programs: ['python3', 'git'] } })).edition, 3);
  assert.equal((await seller.publish(folder, { id: 'get-weather', price: '0.7' })).edition, 3);
  assert.equal(seller.onSale('get-weather').record.wholePrice.amount, '0.7');
  assert.equal(fs.readdirSync(path.join(seller.dir, 'skills', 'get-weather')).length, 1);
});

test('a free skill is in the catalog without a price, and its new listing says 0', async (t) => {
  const seller = skillSeller(t);
  const is = await seller.publish(folderWith(t, SKILL), { id: 'get-weather', ...GIVEN, price: undefined, free: true });
  assert.equal(is.ok, true, is.message);
  const { record } = seller.onSale('get-weather');
  assert.deepEqual([record.free, record.wholePrice], [true, undefined]);
  assert.deepEqual(seller.entry().pricing, [{ currency: 'VRSCTEST', amount: '0' }]);
});

test('a preview puts nothing on sale and leaves the settings as they are', async (t) => {
  const seller = skillSeller(t);
  const before = fs.readFileSync(path.join(seller.dir, 'agent-config.json'));
  const is = await seller.publish(folderWith(t, SKILL), { id: 'get-weather', ...GIVEN }, { isPreview: true });
  assert.deepEqual([is.ok, is.isPreview, is.edition], [true, true, 1]);
  assert.ok(fs.readFileSync(path.join(seller.dir, 'agent-config.json')).equals(before));
  assert.equal(seller.sent.length, 0);
  assert.equal(fs.existsSync(path.join(seller.dir, 'datasets', 'catalog.json')), false);
});

test('without skills-v1 nothing goes on the chain, also with the command for datasets', async (t) => {
  const seller = skillSeller(t);
  const folder = folderWith(t, SKILL);
  const is = await seller.publish(folder, { id: 'get-weather', ...GIVEN }, { hasSkills: async () => false });
  assert.deepEqual([is.ok, is.code], [false, 'SKILLS_NOT_THERE']);
  assert.equal(seller.sent.length, 0);
  assert.equal(fs.existsSync(path.join(seller.dir, 'datasets', 'catalog.json')), false);

  assert.equal((await seller.publish(folder, { id: 'get-weather', ...GIVEN })).ok, true);
  const later = await runDatasetsPublish({ ...seller.options, hasSkills: async () => false });
  assert.deepEqual([later.ok, later.code], [false, 'SKILLS_NOT_THERE']);
  assert.equal(seller.sent.length, 1);
});

test('what the files show and the seller doesn\'t say stops it, until they say that they mean it', async (t) => {
  const seller = skillSeller(t);
  const folder = folderWith(t, SKILL);
  const less = { ...GIVEN, needs: needsOf({ programs: ['python3'] }) };
  const is = await seller.publish(folder, { id: 'get-weather', ...less });
  assert.deepEqual([is.ok, is.code], [false, 'SKILL_NEEDS_MORE']);
  assert.match(is.message, /api\.example\.com, in scripts\/get\.py, line 3/);
  assert.equal((await seller.publish(folder, { id: 'get-weather', ...less, asIs: true })).ok, true);
});

test('what is missing is asked for by the option that says it', async (t) => {
  const seller = skillSeller(t);
  const folder = folderWith(t, SKILL);
  const cases = [
    [{ needs: { programs: ['python3'] } }, 'SKILL_NEEDS', /--websites, --folders and --keys/],
    [{ licence: undefined }, 'SKILL_LICENCE', /--licence/],
    [{ title: undefined }, 'SKILL_TITLE', /--title/],
    [{ price: undefined }, 'SKILL_PRICE', /--price .*--free/],
    [{ free: true }, 'SKILL_PRICE', /one of the two/],
    [{ needs: needsOf({ programs: ['python3', 'say\u202eso'], websites: ['api.example.com'] }) }, 'SKILL_NEEDS', /programs/],
  ];
  for (const [over, code, says] of cases) {
    const is = await seller.publish(folder, { id: 'get-weather', ...GIVEN, ...over });
    assert.deepEqual([is.ok, is.code], [false, code], JSON.stringify(over));
    assert.match(is.message, says);
  }
  assert.equal((await seller.publish(folder, { id: 'Get Weather', ...GIVEN })).code, 'SKILL_ID');
  assert.equal(seller.sent.length, 0);
});

test('skills are sold by an account of their own, and data by another', async (t) => {
  const seller = skillSeller(t);
  await seller.publish(folderWith(t, SKILL), { id: 'get-weather', ...GIVEN });
  const asData = await runDatasetsPublish({ ...seller.options, sellerKind: 'data' });
  assert.deepEqual([asData.ok, asData.code], [false, 'DATASET_WRONG_KIND']);
  assert.ok(fs.existsSync(publishedRecordPath(seller.dir)));
});

test('a package that was put into the settings by hand is looked into as well', async (t) => {
  const seller = skillSeller(t);
  const file = path.join(folderWith(t, { 'bad.zip': 'this is no zip' }), 'bad.zip');
  fs.writeFileSync(path.join(seller.dir, 'agent-config.json'), JSON.stringify({ kind: 'skill', datasets: [{
    id: 'bad', kind: 'package', file, title: 'Bad', edition: 1, free: true, format: 'skill-md', licence: 'MIT', needs: NEEDS,
  }] }));
  const is = await runDatasetsPublish(seller.options);
  assert.deepEqual([is.ok, is.code], [false, 'DATASET_SKILL_REFUSED']);
  assert.equal(seller.sent.length, 0);
});

test('one number stands for one package and what was said of it, and a damaged copy is mended', async (t) => {
  const seller = skillSeller(t);
  await seller.publish(folderWith(t, SKILL), { id: 'get-weather', ...GIVEN });
  const file = path.join(seller.dir, 'agent-config.json');
  const config = JSON.parse(fs.readFileSync(file));
  for (const [key, value] of [['licence', 'Apache-2.0'], ['needs', needsOf()], ['format', 'other']]) {
    fs.writeFileSync(file, JSON.stringify({ ...config, datasets: [{ ...config.datasets[0], [key]: value }] }));
    const is = await runDatasetsPublish(seller.options);
    assert.deepEqual([is.ok, is.code], [false, 'DATASET_EDITION_CHANGED_FILE'], key);
  }
  fs.writeFileSync(file, JSON.stringify(config));
  const { list } = seller.copy('get-weather', 1);
  fs.writeFileSync(list, 'something else');
  assert.equal((await runDatasetsPublish(seller.options)).ok, true);
  assert.equal(hexOf(fs.readFileSync(list)), seller.onSale('get-weather').record.filesSha256);
});

test('an edition of the catalog that Junction41 reads is one that this program reads', async (t) => {
  const seller = skillSeller(t);
  await seller.publish(folderWith(t, SKILL), { id: 'get-weather', ...GIVEN });
  assert.equal(validateCatalog(seller.checked.at(-1)).ok, true);
});
