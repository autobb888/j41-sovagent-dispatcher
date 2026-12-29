'use strict';
// The suite is long, so GitHub gives each of eight computers a part of it. Node's own way to do that (--test-shard) goes by the place of a file in the list: every
// new file moves all that come after it, and one day several of the slowest met in one part, which didn't end in time.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { partOf, SLOW } = require('../scripts/run-tests-parts');

const here = fs.readdirSync(__dirname).filter((f) => /\.test\.m?js$/.test(f)).map((f) => path.join('test', f));
const parts = (files) => Array.from({ length: 8 }, (_, i) => partOf(files, `${i + 1}/8`));
const work = (files) => files.reduce((sum, f) => sum + (SLOW[path.basename(f)] ?? 0), 0);

test('each file is in one part, and the slow ones are spread', () => {
  const all = parts(here);
  assert.deepEqual(all.flat().sort(), [...here].sort());
  const slowest = Math.max(...Object.values(SLOW));
  assert.ok(Math.max(...all.map(work)) <= slowest * 1.3, `minutes of slow files: ${all.map(work).join(', ')}`);
  const counts = all.map((p) => p.length);
  assert.ok(Math.max(...counts) - Math.min(...counts) < here.length / 8, counts.join(', '));
});

test('files that are new put no two of the slow ones together that weren\'t', () => {
  const more = Array.from({ length: 40 }, (_, i) => path.join('test', `a-new-one-${i}.test.js`));
  const slow = (files) => parts(files).map((p) => p.filter((f) => SLOW[path.basename(f)]).sort());
  assert.deepEqual(slow([...more, ...here]), slow(here));
});

test('the list of slow files names only files that there are', () => {
  for (const f of Object.keys(SLOW)) assert.ok(here.includes(path.join('test', f)), f);
});

test('a part that there isn\'t is refused, and an empty one is no green run', () => {
  for (const p of ['0/8', '9/8', '1', 'x/8', '1/0', '']) assert.throws(() => partOf(here, p), /--part=1\/8/, p);
  assert.throws(() => partOf(here.slice(0, 3), '8/8'), /no file/);
});

test('GitHub runs all the parts, and `npm test` knows the word', () => {
  const yml = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(yml, /part: \[1, 2, 3, 4, 5, 6, 7, 8\]/);
  assert.match(yml, /run: npm test -- --part=\$\{\{ matrix\.part \}\}\/8/);
  const { spawnSync } = require('node:child_process');
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'run-tests.js'), '--part=2/2', 'test/npm-packages.test.js', 'test/coin-name.test.js', '--test-name-pattern=nothing-has-this-name'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([/coin-name/.test(r.stdout), /npm-packages/.test(r.stdout)], [false, true], r.stdout);
});
