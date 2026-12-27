'use strict';
/** A folder with a skill as one package: the same bytes each time, what is said of it, and what is refused. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readPackage } = require('@junction41/sovagent-sdk/sovskills');
const { packFolder, openPackage, fitsList, NO_NEEDS } = require('../src/skills/package');
const { SKILL, folderWith, needsOf } = require('./helpers/skills');

test('packing the same files twice gives the same bytes, whatever their times and rights, and the reader takes them', (t) => {
  const first = folderWith(t, SKILL);
  const again = folderWith(t, Object.fromEntries(Object.entries(SKILL).reverse()));
  fs.chmodSync(path.join(again, 'scripts/get.py'), 0o755);
  fs.utimesSync(path.join(again, 'SKILL.md'), 1, 1);
  const [a, b] = [first, again].map((folder) => packFolder(folder, { needs: NO_NEEDS }));
  assert.equal(a.ok, true, a.message);
  assert.ok(a.zip.equals(b.zip));
  assert.match(a.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(readPackage(a.zip).files.map((f) => [f.path, Buffer.from(f.bytes).toString()]), Object.keys(SKILL).sort().map((name) => [name, SKILL[name]]));
  assert.equal(a.list.sha256, b.list.sha256);
});

test('what a person looks at first: scripts on top, what the list doesn\'t say, what acts by itself, and what goes along unseen', (t) => {
  const folder = folderWith(t, {
    ...SKILL, 'SKILL.md': `${SKILL['SKILL.md']}\n!\`uptime\`\n`, '.hidden/notes.md': 'x\n', '.git/config': 'secret\n', '.DS_Store': 'x',
  });
  const is = packFolder(folder, { needs: needsOf({ programs: ['python3'] }) });
  assert.equal(is.files[0].path, 'scripts/get.py');
  assert.equal(is.files[0].isScript, true);
  assert.deepEqual(is.found.map((f) => [f.need, f.value]), [['programs', 'uptime'], ['websites', 'api.example.com']]);
  assert.deepEqual(is.orders.map((o) => o.code), ['RUNS']);
  assert.deepEqual(is.hidden, ['.hidden/notes.md']);
  assert.deepEqual(is.leftOut, ['.DS_Store', '.git']);
  assert.equal(is.files.some((f) => f.path.startsWith('.git/')), false);
});

test('a folder that can\'t be sold says why, and gives no package', (t) => {
  const link = folderWith(t, SKILL);
  fs.symlinkSync('/etc/hostname', path.join(link, 'host.txt'));
  const cases = [
    [link, 'LINK', /host\.txt is a link/],
    [folderWith(t, { 'README.md': 'x\n' }), 'NO_SKILL_MD', /SKILL\.md/],
    [folderWith(t, { ...SKILL, 'run.bin': '\x7fELF\x02\x01\x01' }), 'PROGRAM', /run\.bin/],
    [folderWith(t, { ...SKILL, 'a.md': 'say\u200bso\n' }), 'HIDDEN_IN_TEXT', /U\+200B/],
    [folderWith(t, Object.fromEntries(Array.from({ length: 520 }, (_, i) => [`f${i}.md`, 'x']))), 'TOO_MANY', /500/],
    [path.join(link, 'nothing'), 'NO_FOLDER', /nothing/],
    [path.join(link, 'SKILL.md'), 'NO_FOLDER', /isn't a folder/],
  ];
  for (const [folder, code, says] of cases) {
    const is = packFolder(folder, { needs: NO_NEEDS });
    assert.equal(is.ok, false, code);
    assert.equal(is.code, code);
    assert.match(is.message, says);
    assert.equal(is.zip, undefined);
  }
});

test('a folder that is too large isn\'t read to its end', (t) => {
  const folder = folderWith(t, SKILL);
  fs.truncateSync(path.join(folder, 'scripts/get.py'), 3 * 1024 ** 3);
  const is = packFolder(folder, { needs: NO_NEEDS });
  assert.deepEqual([is.ok, is.code], [false, 'TOO_LARGE']);
});

test('a folder of another format needs no SKILL.md, and its format is a plain word', (t) => {
  const folder = folderWith(t, { 'rules.md': 'be kind\n' });
  assert.equal(packFolder(folder, { needs: NO_NEEDS, format: 'cursor-rules' }).ok, true);
});

test('a package is held against the seller\'s list, file by file', (t) => {
  const mine = packFolder(folderWith(t, SKILL), { needs: NO_NEEDS });
  const other = packFolder(folderWith(t, { ...SKILL, 'scripts/get.py': 'print(2)\n', 'more.md': 'x\n' }), { needs: NO_NEEDS });
  assert.equal(fitsList(openPackage(mine.zip), mine.list).ok, true);
  const is = fitsList(openPackage(other.zip), mine.list);
  assert.equal(is.ok, false);
  assert.equal(is.code, 'PACKAGE_DIFFERS');
  assert.match(is.message, /more\.md isn't on the seller's list/);
  assert.match(is.message, /scripts\/get\.py isn't the file that is on the seller's list/);
});
