'use strict';
// `npm test`: whoever runs it, with a dispatcher and a real ~/.j41 on the computer, no test gets at them, and none reaches another computer.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const { scripts } = require('../package.json');
let base, home;
before(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'disp-npm-test-'));
  home = path.join(base, 'my-home');
  fs.mkdirSync(path.join(home, '.j41', 'dispatcher'), { recursive: true });
});
after(() => fs.rmSync(base, { recursive: true, force: true }));

/** Runs `npm test` as somebody whose own things are in `home`, on this file, or on one with this content. */
function npmTest(code, named = path.join(base, 'one.test.js'), options = []) {
  if (code) fs.writeFileSync(named, `const { it } = require('node:test'); const fs = require('node:fs'); const os = require('node:os'); const { spawnSync } = require('node:child_process');\n${code}`);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(NODE_|J41_)/.test(name)));
  const r = spawnSync(process.execPath, ['scripts/run-tests.js', ...options, named], { cwd: root, encoding: 'utf8',
    env: { ...clean, HOME: home, USERPROFILE: home, npm_config_userconfig: path.join(home, '.npmrc'), XDG_CONFIG_HOME: path.join(home, '.config'), J41_WIF: 'my-own-key', J41_API_URL: 'https://my.example.test' } });
  const line = /SAID (.*)/.exec(r.stdout);
  return { status: r.status, out: r.stdout + r.stderr, said: line && JSON.parse(line[1]) };
}

test('each command that tests goes the same way', () => {
  assert.equal(scripts.test, 'node scripts/run-tests.js');
  assert.equal(scripts['test:wiring'], 'node scripts/run-tests.js test/wiring');
});

test('a test gets an empty home folder of its own, and none of your settings', () => {
  const { status, out, said } = npmTest(`it('looks', () => {
    console.log('SAID ' + JSON.stringify({ home: os.homedir(), files: fs.readdirSync(os.homedir()), mine: Object.entries(process.env).filter(([k, v]) => /^J41_(WIF|API_URL)$/.test(k) || v.startsWith(${JSON.stringify(home)})).map(([k]) => k) }));
  });`);
  assert.equal(status, 0, out);
  assert.notEqual(said.home, home);
  assert.deepEqual([said.files, said.mine], [[], []]);
  assert.equal(fs.existsSync(said.home), false, 'the folder is gone afterwards');
});

test('a test reaches no other computer, and neither does a program that it starts', () => {
  const ask = 'fetch("https://docs.example.test/").then(() => "reached", (e) => e.cause?.message ?? e.message)';
  const { out, said } = npmTest(`it('asks', async () => {
    const child = spawnSync(process.execPath, ['-e', ${JSON.stringify(`${ask}.then(console.log)`)}], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    console.log('SAID ' + JSON.stringify([await ${ask}, child.stdout.trim()]));
  });`);
  assert.equal(said?.length, 2, out);
  for (const s of said) assert.match(s, /docs\.example\.test isn't this computer, and no test may reach another one/);
});

test('a folder means the tests in it, a failed test is a failure, and a file that isn\'t there too', () => {
  const folder = path.join(base, 'some');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'a.test.js'), 'require("node:test")("runs", () => {});');
  fs.writeFileSync(path.join(folder, 'helper.js'), 'throw new Error("no test");');
  assert.equal(npmTest(null, folder).status, 0);
  assert.equal(npmTest('it("fails", () => { throw new Error("no"); });').status, 1);
  const { status, out } = npmTest(null, 'test/no-such.test.js');
  assert.equal(status, 2);
  assert.match(out, /There is no test\/no-such\.test\.js/);
});

test('at most half of the cores have a file at the same time, or as many as you say: many tests start dispatchers of their own', () => {
  const most = (...options) => {
    const folder = fs.mkdtempSync(path.join(base, 'many-'));
    for (let i = 0; i < os.availableParallelism() + 1; i++) {
      fs.writeFileSync(path.join(folder, `${i}.test.js`), "const at = Date.now(); require('node:test')('waits', async () => { await new Promise((r) => setTimeout(r, 700)); require('node:fs').writeFileSync(__filename + '.took', JSON.stringify([at, Date.now()])); });");
    }
    assert.equal(npmTest(null, folder, options).status, 0);
    const took = fs.readdirSync(folder).filter((f) => f.endsWith('.took')).map((f) => JSON.parse(fs.readFileSync(path.join(folder, f), 'utf8')));
    assert.equal(took.length, os.availableParallelism() + 1);
    return Math.max(...took.map(([at]) => took.filter(([from, to]) => from <= at && at < to).length));
  };
  const half = Math.max(1, Math.floor(os.availableParallelism() / 2));
  assert.ok(most() <= half);
  assert.equal(most('--test-concurrency=1'), 1);
});

test('npm run lint reads every program, and not only the first one', () => {
  assert.equal(scripts.lint, 'node scripts/check-syntax.js');
  const [good, bad] = ['good.js', 'bad.js'].map((f) => path.join(base, f));
  fs.writeFileSync(good, '#!/usr/bin/env node\nreturn 1;\n');
  fs.writeFileSync(bad, 'const a = ;\n');
  const lint = (...files) => spawnSync(process.execPath, [path.join(root, 'scripts', 'check-syntax.js'), ...files], { encoding: 'utf8' });
  assert.equal(lint(good).status, 0);
  const { status, stderr } = lint(good, bad);
  assert.equal(status, 1);
  assert.match(stderr, /bad\.js:1/);
  assert.match(lint().stdout, /^[\d]{3,} files can be read/, 'without a name: all of them');
});
