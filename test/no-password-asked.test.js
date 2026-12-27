'use strict';
/** `start` looks at the firewall with sudo. In a terminal that asked for the computer's password in the middle of its lines, and 10 seconds without one were a failed check. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');
const { withoutPassword } = require('../src/no-password');

test('the check of @junction41/secure-setup asks sudo never to ask for a password, and everything is as before afterwards', { skip: process.platform !== 'linux' }, async (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-sudo-'));
  fs.writeFileSync(path.join(bin, 'sudo'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${bin}/asked"\nexit 1\n`, { mode: 0o755 });
  const { PATH } = process.env;
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  t.after(() => { process.env.PATH = PATH; });
  const real = childProcess.execSync;
  const out = await withoutPassword(() => require('@junction41/secure-setup').quickCheck('dispatcher'));
  assert.equal(fs.readFileSync(path.join(bin, 'asked'), 'utf8'), '-n iptables -L J41_AGENT_OUT -n\n');
  assert.notEqual(out.checks.find((c) => c.name === 'iptables-rules').status, 'fail', 'what it can\'t see is no reason not to start');
  assert.equal(childProcess.execSync, real);
  assert.equal((await import('node:child_process')).execSync, real);
});

test('it is put back after a fault too, and other commands are left alone', async () => {
  const real = childProcess.execSync;
  await assert.rejects(withoutPassword(async () => { assert.equal(String(childProcess.execSync('echo sudo x')).trim(), 'sudo x'); throw new Error('no'); }), /^Error: no$/);
  assert.equal(childProcess.execSync, real);
});

test('start runs that check in this way', () => {
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8'), /withoutPassword\(\(\) => secureSetup\.quickCheck\('dispatcher'\)\)/);
});
