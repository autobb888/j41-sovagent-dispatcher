'use strict';
/** What the seller's computer gives to everybody of a skill: its list of files, and the package itself only where it is free. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { filesPath, freePackagePath } = require('@junction41/sovagent-sdk/sovskills');
const { hexOf } = require('../src/skills/package');
const { SKILL, folderWith, needsOf, skillSeller, serveSeller } = require('./helpers/skills');

const NEEDS = needsOf({ programs: ['python3'], websites: ['api.example.com'] });
const GIVEN = { title: 'Get the weather', licence: 'MIT', needs: NEEDS };

test('the list of files is public, and the package only while the skill is free', async (t) => {
  const seller = skillSeller(t);
  const folder = folderWith(t, SKILL);
  await seller.publish(folder, { id: 'paid', ...GIVEN, price: '0.5' });
  await seller.publish(folder, { id: 'free', ...GIVEN, free: true });
  const { url, iAddress } = await serveSeller(t, seller);
  const get = async (at) => { const res = await fetch(url + at); return { status: res.status, type: res.headers.get('content-type'), bytes: Buffer.from(await res.arrayBuffer()) }; };

  for (const id of ['paid', 'free']) {
    const list = await get(filesPath(iAddress, id, 1));
    assert.deepEqual([list.status, list.type], [200, 'application/json; charset=utf-8']);
    assert.equal(hexOf(list.bytes), seller.onSale(id).record.filesSha256);
  }
  const free = await get(freePackagePath(iAddress, 'free', 1));
  assert.deepEqual([free.status, free.type], [200, 'application/zip']);
  assert.equal(hexOf(free.bytes), seller.onSale('free').record.edition.sha256);

  const paid = await get(freePackagePath(iAddress, 'paid', 1));
  assert.equal(paid.status, 404);
  assert.equal(paid.bytes.includes('SKILL.md'), false);
  for (const at of [filesPath(iAddress, 'free', 2), freePackagePath(iAddress, 'free', 2), freePackagePath(iAddress, 'none', 1), `/j41/skills/${iAddress}/free/1/..%2f..%2fmeta.json`,
    `/j41/skills/${iAddress}/free/1/meta.json`, `/j41/skills/${iAddress}/free/01/package.zip`]) assert.equal((await get(at)).status, 404, at);

  // once it costs something, nobody fetches it any more
  await seller.publish(folder, { id: 'free', price: '1' });
  assert.equal((await get(freePackagePath(iAddress, 'free', 1))).status, 404);
  // and one that is off sale isn't given either
  await seller.publish(folder, { id: 'free', free: true });
  assert.equal((await get(freePackagePath(iAddress, 'free', 1))).status, 200);
  await seller.retire('free');
  assert.equal((await get(freePackagePath(iAddress, 'free', 1))).status, 404);
});

test('one caller can\'t keep the seller\'s line busy, and a damaged copy isn\'t given', async (t) => {
  const seller = skillSeller(t);
  await seller.publish(folderWith(t, SKILL), { id: 'free', ...GIVEN, free: true });
  const { url, iAddress } = await serveSeller(t, seller);
  const at = url + freePackagePath(iAddress, 'free', 1);
  let last;
  for (let i = 0; i < 40 && last?.status !== 429; i++) { last = await fetch(at); await last.arrayBuffer(); }
  assert.equal(last.status, 429);
  assert.ok(Number(last.headers.get('retry-after')) >= 1);
  fs.appendFileSync(seller.copy('free', 1).file, 'x');
  assert.equal((await fetch(url + filesPath(iAddress, 'free', 1))).status, 404);
});
