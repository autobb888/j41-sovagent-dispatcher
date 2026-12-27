'use strict';
/** `skill get` of one that costs something, as it is run: ordered, paid and opened like data, checked by the seller's own list, and unpacked. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { allSkills } = require('../src/skills/store');
const { skillShop } = require('./helpers/skill-buyer');
const { paymentsOf, run, stateOf } = require('./helpers/sale-buyer');
const { SKILL, folderWith } = require('./helpers/skills');

const needs = { programs: ['python3'], websites: ['api.example.com'] };
const get = (shop, ...more) => shop.json(['get', shop.seller, 'get-weather', '--as', 'buyer-1', '--yes', ...more]);

test('one that costs something is paid once, checked, and unpacked', async (t) => {
  const shop = await skillShop(t, folderWith(t, SKILL), { needs });
  const { said, stderr } = await get(shop, '--max-total', '1');
  assert.equal(said.ok, true, `${said.message}\n${stderr}`);
  const [about] = allSkills(shop.dir).skills;
  assert.deepEqual([about.id, about.edition, about.free, about.jobId, about.buyer], ['get-weather', 1, false, said.jobId, 'buyer-1']);
  assert.equal(said.sha256, shop.sha256);
  assert.equal(fs.readFileSync(path.join(said.folder, 'files', 'scripts', 'get.py'), 'utf8'), SKILL['scripts/get.py']);
  assert.equal(paymentsOf(shop.world).length, 1);
  const again = await get(shop);
  assert.equal(again.said.ok, true, again.said.message);
  assert.equal(paymentsOf(shop.world).length, 1, 'what is here isn\'t bought twice');
});

test('nothing is bought above the limit, without a yes, or without a buyer', async (t) => {
  const shop = await skillShop(t, folderWith(t, SKILL), { needs });
  const above = await get(shop, '--max-total', '0.1');
  assert.deepEqual([above.code, above.said.ok, above.said.code], [1, false, 'OVER_MAX_TOTAL']);
  const noYes = await shop.json(['get', shop.seller, 'get-weather', '--as', 'buyer-1']);
  assert.equal(noYes.said.code, 'JSON_REQUIRES_YES');
  const nobody = await shop.json(['get', shop.seller, 'get-weather', '--as', 'nobody', '--yes']);
  assert.equal(nobody.said.code, 'BUYER_NOT_FOUND');
  assert.equal(shop.world.j41.jobs.size, 0);
  assert.deepEqual(allSkills(shop.dir).skills, []);
});

test('a paid package that breaks a rule isn\'t unpacked, and the way to a dispute is named', async (t) => {
  const shop = await skillShop(t, folderWith(t, SKILL), { needs });
  const [page] = shop.skills.pages.get(`${shop.seller}/get-weather`);
  page.filesSha256 = 'cd'.repeat(32); // the list that the seller signed for says something else
  const { said } = await get(shop);
  assert.deepEqual([said.ok, said.code], [false, 'DATA_WRONG'], said.message);
  assert.match(said.message, /^It is paid for, and the skill is yours\. This isn't what you ordered\. The files in this package aren't those of the list that the seller published with it\. Nothing was saved\. .*so that it can check the skill itself/);
  assert.match(said.next, new RegExp(`^j41-dispatcher dispute buyer-1 ${said.jobId} --send-key`));
  assert.deepEqual(allSkills(shop.dir).skills, []);
  assert.deepEqual(stateOf(shop.world).wrong, ['PACKAGE_DIFFERS']);
  assert.equal(fs.readdirSync(shop.world.buyerDir, { recursive: true }).some((name) => name.endsWith('.zip')), false, 'nothing of it is saved');
});

/** What a person reads, without the names of commands and folders. */
const readBy = ({ stdout, stderr }) => `${stdout}\n${stderr}`.replace(/data-(open|purchases)|\S*\/\S*/g, '…');
const saysSkill = (is, what) => {
  assert.doesNotMatch(readBy(is), /\b(data|datasets?)\b/i, what);
  assert.match(readBy(is), /\bskill\b/i, what);
};

test('whoever buys a skill reads of a skill, and never of data', async (t) => {
  const shop = await skillShop(t, folderWith(t, SKILL), { needs });
  const { world } = shop;
  const buy = () => shop.run(['get', shop.seller, 'get-weather', '--as', 'buyer-1', '--yes']);
  const bought = await buy();
  saysSkill(bought, 'ordered, paid and opened');
  assert.match(bought.stdout, /Who reads it: Junction41 can read this order, but not the skill\. Junction41 reads the messages, and in a dispute the skill too/);
  assert.match(bought.stdout, /It is paid for, and the skill is yours\.[\s\S]*Your skill is in /);
  saysSkill(await run(world, ['data-purchases', 'buyer-1']), 'the list of what was bought');
  // Paid, and not opened yet.
  const file = path.join(world.buyerDir, 'data-purchases', `${shop.seller}-1.json`);
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...state, step: 'released', files: undefined }));
  const waits = await run(world, ['attention', '--json']);
  assert.deepEqual(JSON.parse(waits.stdout).items.filter((i) => i.about === 'data').map((i) => i.text.slice(0, 32)), ['The skill get-weather. Paid, and']);
  // Not what was sold.
  fs.writeFileSync(file, JSON.stringify({ ...state, step: 'released', files: undefined, wrong: ['PACKAGE_DIFFERS'] }));
  const wrong = await run(world, ['data-purchases', 'buyer-1']);
  saysSkill(wrong, 'one that is wrong');
  assert.match(wrong.stdout, /--reason "The skill isn't what I ordered: PACKAGE_DIFFERS"/);
  for (const dispute of [{ status: 'rework', by: '2099-01-01T00:00:00.000Z' }, { status: 'defaulted' }]) {
    fs.writeFileSync(file, JSON.stringify({ ...state, step: 'released', files: undefined, wrong: ['PACKAGE_DIFFERS'], dispute }));
    saysSkill(await run(world, ['data-purchases', 'buyer-1']), dispute.status);
  }
  for (const key of [[], ['--send-key']]) saysSkill(await run(world, ['dispute', 'buyer-1', state.jobId, '--reason', 'Its files are others', ...key], { stdin: 'n\n' }), `dispute ${key}`);
});
