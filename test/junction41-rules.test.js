'use strict';
/** src/rules/ is a copy of two files of the SDK, and nothing beside it says the same number or word another way. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const NUMBERS = require('../src/site/page/numbers');
const { codeInWords, door, doorNumber, hoursInWords, lengthOf, sentenceOfCode, silent } = require('../src/junction41-rules');

const FOLDER = path.join(__dirname, '..', 'src', 'rules');
const bytes = (name) => fs.readFileSync(path.join(FOLDER, name));

test('the copy is what the SDK handed on, and what the SDK that runs here has', (t) => {
  const { from, files } = JSON.parse(bytes('SOURCE.json'));
  assert.equal(from, 'j41-sovagent-sdk/rules');
  assert.deepEqual(fs.readdirSync(FOLDER).sort(), ['SOURCE.json', ...Object.keys(files)].sort());
  for (const [name, hash] of Object.entries(files)) assert.equal(createHash('sha256').update(bytes(name)).digest('hex'), hash, `${name} was changed here`);
  const theirs = path.join(path.dirname(require.resolve('@junction41/sovagent-sdk')), '..', 'rules');
  if (!fs.existsSync(path.join(theirs, 'door.json'))) { t.diagnostic('the SDK that is installed has no rules/door.json yet'); return; }
  for (const name of Object.keys(files)) assert.ok(bytes(name).equals(fs.readFileSync(path.join(theirs, name))), `${name} isn't that of the installed SDK: copy it again`);
});

test('the chat on a website has the numbers and codes of the rules', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(door.site.numbers).map(([name, { value }]) => [name, value])), { ...NUMBERS });
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'site', 'door.js'), 'utf8');
  const said = [...source.matchAll(/refusal\((\d+), '([A-Z_]+)'/g)].map(([, status, code]) => [code, Number(status)]);
  assert.deepEqual(Object.fromEntries(said), Object.fromEntries(Object.entries(door.site.codes).map(([code, { status }]) => [code, status])));
});

test('a number that isn\'t there is an error, and never undefined', () => {
  assert.throws(() => doorNumber('opened'), /no number opened/);
  assert.throws(() => lengthOf('title'));
  assert.deepEqual([lengthOf('text'), lengthOf('review'), silent.complainHours, silent.judge], [2000, 1000, 24, null]);
  assert.deepEqual([1, 24, 72, 96, 168].map(hoursInWords), ['1 hour', '24 hours', '72 hours', '4 days', '7 days']);
});

test('of Junction41\'s sentences for its codes a person reads none that is for whoever writes programs', () => {
  const { codes } = require('@junction41/sovagent-sdk/rules/api.json');
  const all = Object.keys(codes);
  assert.ok(all.length > 300, `${all.length}`);
  for (const code of all) assert.doesNotMatch(sentenceOfCode(code) ?? '', /\/v1|J41-|(?:GET|POST) \//, code);
  for (const code of ['FORM_OVER', 'FORM_NOT_READ', 'SEALED_HIRE_NOT_FOR_KIND']) assert.match(codeInWords(code), new RegExp(`Nothing was ordered\\. .* \\(${code}\\)$`));
  assert.equal(sentenceOfCode('JOB_CANCELLED'), 'The hire was cancelled before the payment was recorded.', 'the rest of it stays');
  assert.equal(sentenceOfCode('SELF_HIRE_BLOCKED'), codes.SELF_HIRE_BLOCKED);
  assert.equal(sentenceOfCode('NO_SUCH_CODE'), null);
});
