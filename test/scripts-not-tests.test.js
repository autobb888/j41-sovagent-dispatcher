'use strict';
// `node --test` without files runs everything that looks like a test to Node: test-*.js, *.test.js, *-test.js, *_test.js,
// test.js, and all of a folder named test. A script that works on the owner's agents or the live site must not look like one.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.join(__dirname, '..');
const LOOKS_LIKE_A_TEST = /(^|[._-])test\.[cm]?js$|^test-.*\.[cm]?js$/;

test('no program outside test/ looks like a test to Node', () => {
  const found = ['.', 'scripts', 'src', 'src/executors', 'src/providers', 'docker'].flatMap((dir) => {
    const at = path.join(REPO, dir);
    return fs.existsSync(at) ? fs.readdirSync(at).filter((f) => LOOKS_LIKE_A_TEST.test(f)).map((f) => path.join(dir, f)) : [];
  });
  assert.deepEqual(found, []);
});

test('the live run of the whole setup does nothing without a clear yes', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'live-setup-'));
  const agents = path.join(home, '.j41', 'dispatcher', 'agents');
  fs.mkdirSync(path.join(agents, 'agent-8'), { recursive: true });
  fs.writeFileSync(path.join(agents, 'agent-8', 'keys.json'), '{"mine":true}');
  try {
    for (const args of [[], ['agent-8'], ['agent-8', 'somename'], ['--live'], ['--live', 'agent-8'], ['--live', 'agent-8', 'somename']]) {
      const r = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'live-full-flow.js'), ...args], { env: { PATH: process.env.PATH, HOME: home }, encoding: 'utf8', timeout: 20_000 });
      assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, args.length === 3 ? /agent-8 is there already/ : /--live <agent-id> <identity-name>/);
      assert.equal(fs.readFileSync(path.join(agents, 'agent-8', 'keys.json'), 'utf8'), '{"mine":true}');
    }
    assert.deepEqual(fs.readdirSync(agents), ['agent-8']);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('a bare `node --test` also runs the helpers in test/: without arguments none of them writes into the home folder', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bare-helpers-'));
  fs.mkdirSync(path.join(home, '.j41', 'dispatcher'), { recursive: true });
  try {
    spawnSync(process.execPath, [path.join(__dirname, 'fixtures', 'send-history-racer.js')], { env: { PATH: process.env.PATH, HOME: home }, timeout: 20_000 });
    assert.deepEqual(fs.readdirSync(path.join(home, '.j41', 'dispatcher')), []);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('the package on npm has what people run, and no test, rig or packed SDK', () => {
  const r = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts', '--offline'], { cwd: REPO, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  const files = JSON.parse(r.stdout)[0].files.map((f) => f.path);
  const run = ['build-image.sh', 'build-jail-image.sh', 'install.ps1', 'install.sh', 'no-file-deps.js', 'pay-jobs.js', 'postinstall.js'];
  assert.deepEqual(files.filter((f) => f.startsWith('scripts/')).sort(), run.map((f) => `scripts/${f}`));
  assert.deepEqual(files.filter((f) => /^(test|vendor|AUDIT|docs|\.)|\.(tgz|bak|tmp|log|env)$|(^|\/)(keys|wallet-pending)\.json$/.test(f)), []);
  for (const f of ['src/cli.js', 'src/tx-coins.js', 'package.docker.json', 'Dockerfile.job-agent', 'templates/orchard-apples.json']) assert.ok(files.includes(f), f);
});
