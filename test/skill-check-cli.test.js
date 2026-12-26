'use strict';
/** `skill check` as somebody runs it who wants to sell a skill. */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { SKILL, folderWith, newFolder } = require('./helpers/skills');

function check(t, folder, ...more) {
  const { NODE_ENV: _, ...env } = process.env;
  const { status, stdout, stderr } = spawnSync(process.execPath, [path.join(__dirname, '../src/cli.js'), 'skill', 'check', folder, ...more],
    { env: { ...env, HOME: newFolder(t, 'home-'), J41_API_URL: 'http://127.0.0.1:9' }, encoding: 'utf8', timeout: 60_000 });
  return { status, stdout, stderr };
}

test('it says what a buyer will read, and never that a skill is good', (t) => {
  const folder = folderWith(t, { ...SKILL, 'SKILL.md': `${SKILL['SKILL.md']}\n!\`uptime\`\n` });
  const is = check(t, folder, '--programs', 'python3,uptime', '--websites', 'none');
  assert.equal(is.status, 0, is.stderr);
  assert.match(is.stdout, /scripts\/get\.py .* a script[\s\S]*SKILL\.md/);
  assert.match(is.stdout, /Not in the seller's list: the website api\.example\.com, in scripts\/get\.py, line 3/);
  assert.match(is.stdout, /SKILL\.md, line 8: .*Nobody is asked first[\s\S]*│ !`uptime`/);
  assert.match(is.stdout, /Junction41 hasn't looked inside and can't say that it is safe\./);
  assert.doesNotMatch(is.stdout.replace(/can't say that it is safe/, ''), /\bsafe\b|\bchecked\b|recommended/i);
});

test('with --json there is one object, and a refusal ends with 1', (t) => {
  const good = check(t, folderWith(t, SKILL), '--json');
  assert.deepEqual([good.status, JSON.parse(good.stdout).code], [0, 'SKILL_CHECKED']);
  const bad = check(t, folderWith(t, { 'README.md': 'x\n' }), '--json');
  assert.deepEqual([bad.status, JSON.parse(bad.stdout).code], [1, 'NO_SKILL_MD']);
});

test('a name or a line that would write on the terminal can\'t', (t) => {
  const is = check(t, folderWith(t, { ...SKILL, 'a\x1b[2Jb.md': 'x\n' }));
  assert.equal(is.status, 1);
  assert.equal((is.stdout + is.stderr).includes('\x1b'), false);
});
