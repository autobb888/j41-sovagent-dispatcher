'use strict';
/** The job image gets the SDK that the dispatcher itself runs with: the packed file of vendor/ while it isn't on npm, else the version on npm. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

/** Runs the script on a copy whose package.json names the SDK as `spec`, with a docker that only keeps what it was given. */
function build(t, spec) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-image-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ['src', 'scripts', 'package.docker.json', 'Dockerfile.job-agent']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  pkg.dependencies['@junction41/sovagent-sdk'] = spec;
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
  fs.mkdirSync(path.join(dir, 'vendor'));
  fs.writeFileSync(path.join(dir, 'vendor', 'sdk-9.9.9.tgz'), 'the packed SDK');
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'docker'), '#!/bin/sh\n[ "$1" = build ] && cp -r .build-temp given\nexit 0\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${path.join(dir, 'bin')}:${path.dirname(process.execPath)}:${process.env.PATH}` };
  delete env.J41_USE_LOCAL_SDK;
  const run = spawnSync('bash', ['scripts/build-image.sh'], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const given = (name) => fs.readFileSync(path.join(dir, 'given', name), 'utf8');
  return { sdk: JSON.parse(given('package.docker.json')).dependencies['@junction41/sovagent-sdk'], file: given('local-sdk.tgz') };
}

test('a packed SDK in vendor/ goes into the image as it is', (t) => {
  assert.deepEqual(build(t, 'file:vendor/sdk-9.9.9.tgz'), { sdk: 'file:./local-sdk.tgz', file: 'the packed SDK' });
});

test('a version of npm is left to npm', (t) => {
  const pinned = require('../package.docker.json').dependencies['@junction41/sovagent-sdk'];
  assert.deepEqual(build(t, '2.19.0'), { sdk: pinned, file: '' });
});
