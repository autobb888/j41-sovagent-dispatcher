'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createService, unitText } = require('../src/node/service');

const isUnix = process.platform !== 'win32';
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(what, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end;) { const v = await what(); if (v) return v; await wait(30); }
  throw new Error('it never came to that');
}

/** A node of the test: a script that says that it runs, and what it does then. */
function place(t, script) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'node-svc-'));
  const file = path.join(root, 'verusd');
  fs.writeFileSync(file, `#!/bin/sh\necho "$HOME $*" >> "$HOME/ran"\n${script}\n`, { mode: 0o700 });
  const service = createService({ root, kind: 'process', restartMs: 20 });
  t.after(async () => { await service.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const ran = () => (fs.existsSync(path.join(root, 'ran')) ? fs.readFileSync(path.join(root, 'ran'), 'utf8').trim().split('\n') : []);
  return { root, file, service, ran };
}

test('a process of its own: it starts with its own home, is there, and stops when it is told', { skip: !isUnix }, async (t) => {
  const { root, file, service, ran } = place(t, 'trap "echo ended >> $HOME/ran; exit 0" TERM\nwhile :; do sleep 0.05; done');
  assert.deepEqual(await service.is(), { isActive: false, hasGivenUp: false });
  await service.start({ file, args: ['-a=1', '-b=x y'] });
  await until(() => ran().length);
  assert.deepEqual(ran(), [`${root} -a=1 -b=x y`]);
  assert.equal((await service.is()).isActive, true);
  await service.start({ file, args: [] });
  await wait(100);
  assert.equal(ran().length, 1, 'a second start changes nothing');
  await service.stop();
  assert.deepEqual(ran().slice(1), ['ended'], 'it was asked to end, not killed, and that was waited for');
  assert.deepEqual(await service.is(), { isActive: false, hasGivenUp: false });
});

test('it lives on when who started it ends', { skip: !isUnix }, async (t) => {
  const { root, file, service, ran } = place(t, 'trap "exit 0" TERM\nwhile :; do sleep 0.05; done');
  const { spawnSync } = require('node:child_process');
  const code = `require(${JSON.stringify(require.resolve('../src/node/service'))}).createService({ root: ${JSON.stringify(root)}, kind: 'process' }).start({ file: ${JSON.stringify(file)}, args: [] })`;
  const starter = spawnSync(process.execPath, ['-e', code], { timeout: 8000 });
  assert.equal(starter.status, 0, String(starter.stderr));
  await until(() => ran().length);
  assert.equal((await service.is()).isActive, true);
});

test('it is started again when it breaks down; the third time within an hour it stays off, until somebody starts it', { skip: !isUnix }, async (t) => {
  const { file, service, ran } = place(t, 'exit 3');
  await service.start({ file, args: [] });
  await until(async () => (await service.is()).hasGivenUp);
  await wait(150);
  assert.equal(ran().length, 3);
  assert.equal((await service.is()).isActive, false);
  await service.start({ file, args: [] });
  assert.equal(await until(async () => ran().length === 6), true, 'the count begins anew');
});

test('one that ends without a fault isn\'t started again', { skip: !isUnix }, async (t) => {
  const { file, service, ran } = place(t, 'exit 0');
  await service.start({ file, args: [] });
  await until(async () => ran().length && !(await service.is()).isActive);
  await wait(100);
  assert.equal(ran().length, 1);
  assert.equal((await service.is()).hasGivenUp, false);
});

test('a program that isn\'t there: the start says so at once', { skip: !isUnix }, async (t) => {
  const { service } = place(t, '');
  await assert.rejects(service.start({ file: '/nowhere/verusd', args: [] }), { code: 'NODE_SERVICE' });
});

test('the unit of systemd: three starts an hour, a clean stop, and a path that can\'t become a command', () => {
  const text = unitText({ root: '/home/a b/50%/"x"/$HOME\\', file: '/home/a b/verusd', args: ['-datadir=/home/a b/50%/$X'], env: { HOME: '/home/a b/50%' } });
  for (const line of ['Restart=on-failure', 'StartLimitBurst=3', 'StartLimitIntervalSec=3600', 'WantedBy=default.target', 'UMask=0077', 'Environment="HOME=/home/a b/50%%"', 'ExecStart="/home/a b/verusd" "-datadir=/home/a b/50%%/$$X"']) {
    assert.ok(text.split('\n').includes(line), `${line}\n${text}`);
  }
  assert.throws(() => unitText({ root: '/a\nExecStart=/bin/sh', file: '/a', args: [], env: {} }), { code: 'NODE_SERVICE' });
  assert.throws(() => unitText({ root: '/a', file: '/a', args: ['x\ny'], env: {} }), { code: 'NODE_SERVICE' });
});
