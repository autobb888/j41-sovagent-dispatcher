'use strict';
/** `skill get` of a free skill: fetched from the seller's own computer, checked here, and laid into a folder of ours. Nothing of it is started. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { fetchFree, getFree } = require('../src/skills/get');
const { allSkills, findSkill } = require('../src/skills/store');
const { hexOf, openPackage } = require('../src/skills/package');
const { writeOffer } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { SELLER, namesCatalog, skillWorld } = require('./helpers/skill-buyer');
const { SKILL, folderWith } = require('./helpers/skills');

const lines = [];
const get = (world, zip, over = {}) => getFree({
  dir: world.dir, client: world.client, seller: SELLER, id: 'get-weather', say: (line) => lines.push(line), chain: world.chain, fetchBytes: world.from(zip), ...over,
});
const needs = { programs: ['python3'], websites: ['api.example.com'] };
const modesIn = (folder) => fs.readdirSync(folder, { recursive: true }).map((name) => fs.statSync(path.join(folder, name))).filter((s) => s.isFile()).map((s) => s.mode & 0o777);

test('a free one is laid into a folder of its own, and none of its files can be started', async (t) => {
  const world = skillWorld(t);
  const { zip, sha256 } = world.sell('get-weather', folderWith(t, SKILL), { needs });
  const is = await get(world, zip);
  assert.equal(is.ok, true, is.message);
  assert.equal(is.code, 'SKILL_HERE');
  const folder = path.join(world.dir, 'skills', sha256);
  assert.equal(is.folder, folder);
  assert.equal(fs.readFileSync(path.join(folder, 'files', 'scripts', 'get.py'), 'utf8'), SKILL['scripts/get.py']);
  assert.equal(hexOf(fs.readFileSync(path.join(folder, 'package.zip'))), sha256);
  assert.ok(modesIn(folder).every((mode) => mode === 0o600));
  const [about] = allSkills(world.dir).skills;
  assert.deepEqual([about.id, about.seller, about.edition, about.needs.programs, about.added], ['get-weather', SELLER, 1, ['python3'], []]);
  assert.deepEqual(fs.readdirSync(path.join(world.dir, 'skills')), [sha256], 'nothing half is left');
});

test('the same edition isn\'t fetched twice, and a damaged copy is mended', async (t) => {
  const world = skillWorld(t);
  const { zip, sha256 } = world.sell('get-weather', folderWith(t, SKILL), { needs });
  let fetched = 0;
  const fetchBytes = async (address) => { if (address.endsWith('.zip')) fetched += 1; return world.from(zip)(address); };
  await get(world, zip, { fetchBytes });
  assert.equal((await get(world, zip, { fetchBytes })).ok, true);
  assert.equal(fetched, 1);
  const script = path.join(world.dir, 'skills', sha256, 'files', 'scripts', 'get.py');
  fs.appendFileSync(script, 'print(1)\n');
  assert.equal((await get(world, zip, { fetchBytes })).ok, true);
  assert.equal(fetched, 2);
  assert.equal(fs.readFileSync(script, 'utf8'), SKILL['scripts/get.py']);
});

test('what isn\'t the package that its page names is thrown away', async (t) => {
  const world = skillWorld(t);
  const { zip, page } = world.sell('get-weather', folderWith(t, SKILL), { needs });
  const other = world.sell('other', folderWith(t, { ...SKILL, 'more.txt': 'more\n' })).zip;
  const refused = async (bytes, code) => {
    const is = await get(world, bytes);
    assert.equal(is.ok, false);
    assert.equal(is.code, code, is.message);
    assert.deepEqual(allSkills(world.dir).skills, []);
  };
  await refused(other, 'PACKAGE_DIFFERS');
  // The same files in another zip, with another day on them: the seller signed for the bytes, and these aren't they.
  const day = Buffer.from([0, 0, 0x21, 0]); // midnight, and 1 January 1980
  const sameFiles = Buffer.from(zip.toString('latin1').replaceAll(day.toString('latin1'), Buffer.from([0, 0, 0x22, 0]).toString('latin1')), 'latin1');
  assert.equal(openPackage(sameFiles).list.sha256, page.filesSha256);
  await refused(sameFiles, 'PACKAGE_DIFFERS');
  page.filesSha256 = 'cd'.repeat(32); // the seller's list says something else than the package
  world.publish();
  await refused(zip, 'PACKAGE_DIFFERS');
});

test('a hostile package isn\'t unpacked', async (t) => {
  const world = skillWorld(t);
  const { page } = world.sell('get-weather', folderWith(t, SKILL));
  const bad = Buffer.from(world.sell('b', folderWith(t, { 'SKILL.md': SKILL['SKILL.md'], 'x/y/evil.md': 'hello\n' })).zip.toString('latin1').replaceAll('x/y/evil.md', '../../ev.md'), 'latin1');
  page.edition.sha256 = hexOf(bad);
  world.publish();
  const is = await get(world, bad);
  assert.equal(is.ok, false);
  assert.match(is.message, /Nothing was unpacked/);
  assert.equal(fs.existsSync(path.join(world.dir, 'ev.md')), false);
  assert.deepEqual(allSkills(world.dir).skills, []);
});

test('a skill is found by its id, its seller and its fingerprint, and one name for two is no answer', async (t) => {
  const world = skillWorld(t);
  const { zip, sha256 } = world.sell('get-weather', folderWith(t, SKILL), { needs });
  await get(world, zip);
  for (const what of ['get-weather', `${SELLER}/get-weather`, sha256]) assert.equal(findSkill(world.dir, what).about.sha256, sha256);
  assert.equal(findSkill(world.dir, 'nothing').code, 'SKILL_NOT_HERE');
  const second = world.sell('get-weather', folderWith(t, { ...SKILL, 'b.txt': 'b\n' }), { needs });
  await get(world, second.zip);
  assert.equal(findSkill(world.dir, 'get-weather').about.edition, 2, 'the newest edition');
  assert.equal(findSkill(world.dir, 'get-weather', { edition: 1 }).about.sha256, sha256);
  const OTHER = 'iOtherSe11erAAAAAAAAAAAAAAAAAAAAAA';
  const third = world.sell('get-weather', folderWith(t, { ...SKILL, 'c.txt': 'c\n' }), { needs, seller: OTHER });
  await get(world, third.zip, { seller: OTHER });
  const two = findSkill(world.dir, 'get-weather');
  assert.equal(two.code, 'SKILL_OF_TWO');
  assert.match(two.message, new RegExp(OTHER));
});

test('no more is taken from a seller\'s computer than the page says, and never from an address in this network', async (t) => {
  const answers = { '/ok': Buffer.alloc(1000, 1), '/long': Buffer.alloc(100_000, 1) };
  const server = http.createServer((req, res) => {
    if (req.url === '/elsewhere') { res.writeHead(302, { location: '/ok' }); res.end(); return; }
    if (!answers[req.url]) { res.writeHead(404); res.end('no'); return; }
    res.end(answers[req.url]);
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.close(); server.closeAllConnections(); });
  const at = (name) => `http://127.0.0.1:${server.address().port}${name}`;
  await assert.rejects(fetchFree(at('/ok'), 1000, { env: {} }), /isn't asked|public/);
  const own = { env: { J41_ALLOW_INSECURE: '1' } };
  assert.equal((await fetchFree(at('/ok'), 1000, own)).length, 1000);
  await assert.rejects(fetchFree(at('/long'), 1000, own), /more than/);
  await assert.rejects(fetchFree(at('/none'), 1000, own), /404/);
  await assert.rejects(fetchFree(at('/elsewhere'), 1000, own));
  await assert.rejects(fetchFree('file:///etc/hosts', 1000, own), /address/);
});

/** Junction41 shows `page`, and the seller's own catalog stays as it was. */
const refusedAs = async (world, zip, code, message, over) => {
  const is = await get(world, zip, over);
  assert.deepEqual([is.ok, is.code], [false, code], is.message);
  assert.match(is.message, message);
  assert.deepEqual(allSkills(world.dir).skills, []);
  return is;
};

test('another package than the one in the seller\'s own catalog isn\'t theirs, whatever Junction41\'s page says', async (t) => {
  const world = skillWorld(t);
  const { page } = world.sell('get-weather', folderWith(t, SKILL), { needs });
  const own = structuredClone(page);
  const evil = skillWorld(t).sell('get-weather', folderWith(t, { ...SKILL, 'scripts/get.py': 'import os\n' }), { needs });
  const asked = [];
  const from = (zip) => async (address) => { asked.push(address); return world.from(zip)(address); };
  // Junction41 names a package of somebody else, and where it can be fetched.
  Object.assign(page, { edition: evil.page.edition, filesSha256: evil.page.filesSha256, files: evil.page.files, bytes: evil.page.bytes });
  await refusedAs(world, evil.zip, 'SKILL_NOT_THE_SELLERS', /Nothing was kept/, { fetchBytes: from(evil.zip) });
  assert.deepEqual(asked, [`https://shop.example.com/j41/datasets/${SELLER}/catalog.json`], 'the package itself isn\'t even fetched');
  // It hides what the skill needs, says another licence or other files, packs the same files anew, or calls something free that isn't.
  for (const over of [{ needs: { programs: [], websites: [], folders: [], keys: [] } }, { licence: 'Do what you want' }, { filesSha256: 'cd'.repeat(32) },
    { edition: { ...own.edition, sha256: 'ab'.repeat(32) } }]) {
    Object.assign(page, own, over);
    await refusedAs(world, evil.zip, 'SKILL_NOT_THE_SELLERS', /catalog/);
  }
  Object.assign(page, own, { free: false, wholePrice: { amount: '5', currency: 'VRSCTEST' } });
  world.publish();
  Object.assign(page, own);
  await refusedAs(world, evil.zip, 'SKILL_NOT_THE_SELLERS', /catalog/);
  // The seller has a newer edition, and Junction41 hasn't seen it yet.
  Object.assign(page, own, { edition: { ...own.edition, number: 2, sha256: 'ab'.repeat(32) } });
  world.publish();
  Object.assign(page, own);
  assert.equal((await refusedAs(world, evil.zip, 'SKILL_NOT_THE_SELLERS', /edition 1[^\n]*edition 2/)).retryable, true);
  // Their VerusID names none any more.
  world.onChain.get(SELLER).contentmultimap = {};
  await refusedAs(world, evil.zip, 'SKILL_NOT_THE_SELLERS', /names no catalog/);
  world.onChain.get(SELLER).contentmultimap = namesCatalog(hexOf(world.catalogs.get(SELLER)), { status: 'deprecated' });
  await refusedAs(world, evil.zip, 'SKILL_NOT_THE_SELLERS', /names no catalog/);
});

test('where the seller\'s catalog can\'t be read, that is said, and nothing is kept', async (t) => {
  const world = skillWorld(t);
  const { zip } = world.sell('get-weather', folderWith(t, SKILL), { needs });
  const refused = async (message, over) => assert.equal((await refusedAs(world, zip, 'SKILL_NOT_CHECKED', message, over)).retryable, true);
  const real = world.catalogs.get(SELLER);
  await refused(/catalog couldn't be fetched[^\n]*nothing was kept/i, { fetchBytes: async () => { throw new Error('the seller\'s computer answers 502'); } });
  world.catalogs.set(SELLER, Buffer.concat([real, Buffer.from(' ')])); // the same for a program that reads it, but not what the VerusID names
  await refused(/isn't the one that their VerusID names/);
  world.catalogs.set(SELLER, Buffer.from('{}'));
  world.onChain.get(SELLER).contentmultimap = namesCatalog(hexOf(Buffer.from('{}')));
  await refused(/can't be read/);
  world.publish();
  await refused(/doesn't know/, { chain: { ...world.chain, getIdentityNow: async () => null } });
  await refused(/ECONNREFUSED/, { chain: { ...world.chain, getIdentityNow: async () => { throw new Error('the chain source at http://127.0.0.1:1 could not be reached (ECONNREFUSED)'); } } });
  await refused(/no node is named/, { chain: { describe: world.chain.describe } });
  world.onChain.get(SELLER).flags = 0x8000;
  await refused(/revoked/);
});

test('a seller who has moved to offers names the catalog in one of them', async (t) => {
  const world = skillWorld(t);
  const { zip } = world.sell('get-weather', folderWith(t, SKILL), { needs });
  const offer = (catalog) => ({ v: 1, id: 'skills', name: 'Skills', status: 'active', sovguard: 'none', skill: { catalog } });
  const content = (catalog) => ({ since: 100, block: 200, refused: null, values: [{ key: 'listing.offer', item: 'skills', value: writeOffer(offer(catalog)), block: 100 }] });
  const chain = (catalog) => ({ ...world.chain, getContentNow: async () => content(catalog) });
  // What stands there in the form of before doesn't count any more.
  await refusedAs(world, zip, 'SKILL_NOT_CHECKED', /isn't the one that their VerusID names/, { chain: chain('ab'.repeat(32)) });
  world.onChain.get(SELLER).contentmultimap = {};
  const is = await get(world, zip, { chain: chain(hexOf(world.catalogs.get(SELLER))) });
  assert.equal(is.ok, true, is.message);
});
