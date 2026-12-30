'use strict';
/**
 * Wave 1: the advertised installer must not clone a 404, write runtime=local,
 * apt-install Node 18, or tell anyone to init -n 9.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const INSTALL = fs.readFileSync(path.join(ROOT, 'scripts', 'install.sh'), 'utf8');
const SETUP = fs.readFileSync(path.join(ROOT, 'setup.sh'), 'utf8');

test('install.sh does not clone the 404 junction41 org repo', () => {
  assert.doesNotMatch(INSTALL, /github\.com\/junction41\/j41-sovagent-dispatcher/);
});

test('install.sh installs a Node that `doctor` finds no fault with, and has a checksum of it for each processor', () => {
  const { nodeWarning } = require('../src/doctor');
  const pin = /^NODE_PIN="(22\.\d+\.\d+)"$/m.exec(INSTALL)[1];
  assert.equal(nodeWarning(`v${pin}`), null);
  const sums = [...INSTALL.matchAll(/^NODE_SHA_(?:X64|ARM64)="([0-9a-f]{64})"$/gm)].map((m) => m[1]);
  assert.deepEqual([pin, ...sums], ['22.24.0', 'd97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2', '2c80687029b236cb3db838be270e061391b6cee0bf32ac9aa303a3f15c405152'],
    'whoever changes the version changes both checksums, x64 and arm64 (https://nodejs.org/dist/v<version>/SHASUMS256.txt, tar.xz), here too');
});

test('install.sh never writes runtime local', () => {
  assert.doesNotMatch(INSTALL, /RUNTIME=["']local["']/);
  assert.doesNotMatch(INSTALL, /"runtime":\s*"local"/);
  assert.doesNotMatch(INSTALL, /runtime:\s*["']local["']/);
});

test('install.sh never apt/dnf/nodesource-installs nodejs', () => {
  assert.doesNotMatch(INSTALL, /apt-get install\s+[^\n]*nodejs/);
  assert.doesNotMatch(INSTALL, /apt install\s+[^\n]*nodejs/);
  assert.doesNotMatch(INSTALL, /dnf install[^\n]*nodejs/);
  assert.doesNotMatch(INSTALL, /deb\.nodesource\.com/);
  assert.doesNotMatch(INSTALL, /rpm\.nodesource\.com/);
});

test('install.sh does not pipe get.docker.com into sh as the default action', () => {
  assert.doesNotMatch(INSTALL, /get\.docker\.com\s*\|\s*sh/);
  assert.doesNotMatch(INSTALL, /get\.docker\.com \| sudo/);
});

test('install.sh next step is doctor, not init -n 9', () => {
  assert.doesNotMatch(INSTALL, /init -n 9/);
  assert.match(INSTALL, /j41-dispatcher doctor/);
});

test('setup.sh is not a silent-local / init -n 9 path', () => {
  assert.doesNotMatch(SETUP, /RUNTIME=["']local["']/);
  assert.doesNotMatch(SETUP, /init -n 9/);
});

test('install.sh fail-closed: missing docker, no runtime=local config', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-inst-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const realNode = process.execPath;
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\nexec "${realNode}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\necho npm-stub "$@" >&2\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'uname'), '#!/bin/sh\n[ "$1" = -s ] && echo Linux && exit 0\n[ "$1" = -m ] && echo x86_64 && exit 0\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\necho "docker: command not found" >&2\nexit 127\n', { mode: 0o755 });
  const env = {
    ...process.env,
    HOME: home,
    PATH: `${bin}:/bin`,
    J41_SKIP_NPM: '1',
    J41_INSTALL_NONINTERACTIVE: '1',
  };
  delete env.DOCKER_HOST;
  const r = spawnSync('bash', [path.join(ROOT, 'scripts', 'install.sh')], {
    env, encoding: 'utf8', timeout: 20000,
  });
  const out = `${r.stdout || ''}\n${r.stderr || ''}`;
  assert.notEqual(r.status, 0, `expected fail-closed, got 0\n${out}`);
  assert.doesNotMatch(out, /runtime: local/i);
  const cfg = path.join(home, '.j41', 'dispatcher', 'config.json');
  if (fs.existsSync(cfg)) {
    const body = fs.readFileSync(cfg, 'utf8');
    assert.doesNotMatch(body, /"runtime"\s*:\s*"local"/);
  }
  assert.match(out, /Selling needs Docker: every job that you take runs in a container\./);
  assert.match(out, /Only to buy: go on without it[^\n]*\n[^\n]*docs\/local-door\.md\n/);
  assert.doesNotMatch(out, /Docker is required/);
});

/** The installer's own way to put the program on the PATH, run in a home of its own, on a computer that says it is `system`. */
function pathLine(system, shell, files = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-path-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'uname'), `#!/bin/sh\necho ${system}\n`, { mode: 0o755 });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(home, name), text);
  const fn = (name) => new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm').exec(INSTALL)[0];
  const r = spawnSync('bash', ['-euc', `${fn('os_family')}\n${fn('append_path_line')}\nappend_path_line\nappend_path_line`], { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, SHELL: shell }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const has = fs.readdirSync(home).filter((f) => f.startsWith('.') && fs.readFileSync(path.join(home, f), 'utf8').includes('.local/node/bin'));
  for (const f of has) assert.equal(fs.readFileSync(path.join(home, f), 'utf8').split('export PATH=').length, 2, `${f}: once, however often it runs`);
  return has;
}

test('install.sh writes the PATH where the shell of this computer reads it: a new Mac has none of these files, and reads no .bashrc', () => {
  assert.deepEqual(pathLine('Darwin', '/bin/zsh'), ['.zprofile']);
  assert.deepEqual(pathLine('Darwin', '/bin/zsh', { '.bashrc': '# mine\n' }), ['.zprofile']);
  assert.deepEqual(pathLine('Darwin', '/bin/bash'), ['.bash_profile']);
  assert.deepEqual(pathLine('Darwin', '/bin/bash', { '.profile': '# mine\n' }), ['.profile'], 'a new .bash_profile would hide the .profile that is there');
  assert.deepEqual(pathLine('Linux', '/bin/bash'), ['.bashrc']);
  assert.deepEqual(pathLine('Linux', '/usr/bin/zsh', { '.bashrc': '# of the system\n' }), ['.zshrc']);
  assert.deepEqual(pathLine('Linux', '', { '.zshrc': '# mine\n' }), ['.zshrc']);
});
