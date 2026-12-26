'use strict';
/**
 * F12 — quickstart persists only docker|local (canonical lowercase).
 * getRuntime: unknown ⇒ docker. Only exact "local" (any case) is local.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveRuntime, persistableRuntime, unreadRuntimeMode } = require('../src/config.js');

const CLI = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');

test('resolveRuntime: only exact local (any case) is local; unknown is docker', () => {
  assert.equal(resolveRuntime('local'), 'local');
  assert.equal(resolveRuntime('LOCAL'), 'local');
  assert.equal(resolveRuntime('Local'), 'local');
  assert.equal(resolveRuntime('docker'), 'docker');
  assert.equal(resolveRuntime('Docker'), 'docker');
  assert.equal(resolveRuntime('k8s'), 'docker');
  assert.equal(resolveRuntime(''), 'docker');
  assert.equal(resolveRuntime(null), 'docker');
  assert.equal(resolveRuntime(undefined), 'docker');
  assert.equal(resolveRuntime(' local'), 'docker');
});

test('persistableRuntime accepts only docker|local case-insensitive canonical lowercase', () => {
  assert.equal(persistableRuntime('docker'), 'docker');
  assert.equal(persistableRuntime('DOCKER'), 'docker');
  assert.equal(persistableRuntime('local'), 'local');
  assert.equal(persistableRuntime('Local'), 'local');
  assert.equal(persistableRuntime('k8s'), null);
  assert.equal(persistableRuntime(''), null);
  assert.equal(persistableRuntime(null), null);
});

test('quickstart persists persistableRuntime and refuses anything else', () => {
  const start = CLI.indexOf(".command('quickstart')");
  const body = CLI.slice(start, CLI.indexOf(".command('init')", start));
  assert.match(body, /persistableRuntime/);
  assert.match(body, /Runtime must be docker or local/);
  assert.match(body, /process\.exit\(1\)/);
});

test('getRuntime uses resolveRuntime so unknown stored values become docker', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'config.js'), 'utf8');
  const fn = src.slice(src.indexOf('function getRuntime('), src.indexOf('function persistActiveJobs('));
  assert.match(fn, /resolveRuntime\(loadConfig\(\)\.runtime\)/);
});

test('[runtime] mode in config.toml, which nobody reads: `start` says so in one line, and what `config --runtime` set stays', (t) => {
  assert.deepEqual([unreadRuntimeMode(undefined, 'docker'), unreadRuntimeMode('Local', 'local'), unreadRuntimeMode('docker', 'docker')], [null, null, null]);
  assert.match(unreadRuntimeMode('k8s', 'docker'), /config --runtime <docker\|local>$/);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-mode-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.j41', 'dispatcher');
  fs.mkdirSync(path.join(dir, 'agents', 'a1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'agents', 'a1', 'keys.json'), JSON.stringify({ identity: 'a1.agentplatform@', iAddress: 'iA', address: 'R1', wif: 'not-used', network: 'verustest' }), { mode: 0o600 });
  fs.writeFileSync(path.join(home, '.j41', 'dispatcher-security-initialized'), '');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ runtime: 'local' }));
  const start = (toml) => {
    fs.writeFileSync(path.join(dir, 'config.toml'), toml, { mode: 0o600 });
    const { NODE_ENV: _t, ...env } = process.env;
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'start'], { env: { ...env, HOME: home, J41_API_URL: 'http://127.0.0.1:1', J41_ALLOW_INSECURE: '1' }, encoding: 'utf8', timeout: 60_000 });
    const text = r.stdout + r.stderr;
    assert.match(text, /Refusing to start: runtime is "local"/, 'without --dev-unsafe it ends here');
    return text.split('\n').filter((l) => l.includes('[runtime] mode'));
  };
  assert.deepEqual(start('[runtime]\nmode = "docker"\n'), ['⚠️  The line [runtime] mode = "docker" in config.toml isn\'t read: the runtime is "local". To change it: j41-dispatcher config --runtime docker']);
  assert.deepEqual(start('[runtime]\nmode = "local"\n'), []);
});
