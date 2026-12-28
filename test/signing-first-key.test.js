'use strict';
/** The first command that makes a key asks who signs, and the commands after it wait for the node: the real `src/cli.js`, with made-up servers of Verus. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const toml = require('@iarna/toml');
const { setupNow, stopSetup } = require('../src/node/background');
const { readMark } = require('../src/signer/marks');
const { madeUpNode, TX_INFO } = require('./helpers/made-up-node');
const { I, onboardingRig, until } = require('./helpers/onboarding-j41');

const only = { skip: process.platform !== 'linux' };
const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const CHOICE = /Your choice \[1\]: /g;
const PROFILE = ['--profile-name', 'Newbie', '--profile-description', 'It writes.', '--service-name', 'Text', '--service-description', 'A text.', '--service-price', '1', '--service-category', 'writing'];

/** An empty installation. `answer(question)`: somebody sits at a terminal. */
async function place(t, { answer, isQuick = true } = {}) {
  const w = {};
  t.after(async () => { // before the folder goes
    if (!w.root) return;
    await stopSetup(w);
    await new Promise((r) => { spawn(process.execPath, [CLI, 'node', 'stop'], { env: { ...process.env, ...w.verus.env, HOME: w.home, J41_NETWORK: 'verustest' }, stdio: 'ignore' }).on('close', r); });
  });
  w.verus = await madeUpNode(t);
  const rig = await onboardingRig(t, { isQuick, answer, env: () => ({ J41_SIGNING_MODE: '', ...w.verus.env }) });
  rig.j41.status = 'registered';
  rig.j41.more['GET /v1/tx/info'] = () => [200, { data: TX_INFO }];
  const dir = path.join(rig.home, '.j41', 'dispatcher');
  return Object.assign(w, {
    rig, home: rig.home, dir, root: path.join(dir, 'verus', 'verustest'),
    run: async (...args) => { const run = rig.start(...args); await run.done; return run; },
    mode: () => { try { return toml.parse(fs.readFileSync(path.join(dir, 'config.toml'), 'utf8')).signing?.mode; } catch { return undefined; } },
    mark: (id) => readMark(path.join(dir, 'agents', id)).state,
    hasKey: (id) => fs.existsSync(path.join(dir, 'agents', id, 'keys.json')),
  });
}

test('init: Enter is the node, whose setup goes on by itself; and the next command doesn\'t ask again', only, async (t) => {
  const asked = [];
  const w = await place(t, { answer: (question) => { asked.push(question); assert.equal(w.hasKey('agent-1'), false, 'before a key is made'); return ''; } });
  const { code, out } = await w.run('init', '-n', '2');
  assert.equal(code, 0, out);
  assert.match(out, /Who signs for your sovagents/);
  assert.match(out, /✓ Your Verus node is being set up\. It goes on when you close this window\./);
  assert.deepEqual([asked.length, w.mode(), w.mark('agent-1'), w.mark('agent-2')], [1, 'full', 'full', 'full']);
  assert.equal(setupNow(w).isRunning, true);
  // Cut off after the folder and before the key: the same command makes it.
  fs.rmSync(path.join(w.dir, 'agents', 'agent-2', 'keys.json'));
  fs.writeFileSync(path.join(w.dir, 'agents', 'agent-2', 'SOUL.md'), 'mine');
  const again = await w.run('init', '-n', '2');
  assert.deepEqual([again.code, asked.length, w.hasKey('agent-2')], [0, 1, true], again.out);
  assert.equal(fs.readFileSync(path.join(w.dir, 'agents', 'agent-2', 'SOUL.md'), 'utf8'), 'mine');
  // A payment waits for it, and a program that reads JSON gets the error at once.
  const pays = w.rig.start('wallet', 'send', 'agent-1', 'agent-2', '1', '--yes');
  assert.ok(await until(() => /Waiting for your Verus node/.test(pays.out), 60_000), pays.out);
  pays.child.kill('SIGINT');
  assert.doesNotMatch((await w.run('wallet')).out, /Waiting/);
});

test('no room, or no service that stays on, and nobody at a terminal: exit code 1, no key and no choice, in each command that makes a key', only, async (t) => {
  const w = await place(t);
  const commands = [['init', '-n', '1'], ['setup', 'agent-1', 'newbie', '--yes', ...PROFILE], ['buyer', 'add', 'agent-1']];
  const nothing = async (why) => {
    for (const command of commands) {
      fs.rmSync(w.dir, { recursive: true, force: true }); // the very first command on a computer
      const { code, out } = await w.run(...command);
      assert.equal(code, 1, out);
      assert.match(out, why);
      assert.match(out, /sign without a node: the same command with --light\./);
      assert.deepEqual([w.hasKey('agent-1'), w.mode(), setupNow(w).isRunning, w.rig.j41.signed], [false, undefined, false, 0], out);
    }
  };
  w.verus.here({ freeDisk: 9.1e9 });
  await nothing(/❌ A node doesn't fit here:\n {3}9\.1 GB are free on the disk, and 24\.0 GB are needed\./);
  w.verus.here({}, { kind: 'systemd', lingers: false });
  await nothing(/❌ This computer ends your services when you log out/);
});

test('--light: no question and no node, and the setup goes through', only, async (t) => {
  const w = await place(t, { answer: () => assert.fail('nobody is asked') });
  w.verus.here({ freeDisk: 1 });
  const { code, out } = await w.run('setup', 'agent-1', 'newbie', '--light', '--yes', ...PROFILE);
  assert.equal(code, 0, out);
  assert.match(out, /✓ Light\. Our own code signs\./);
  assert.deepEqual([w.mode(), w.mark('agent-1'), w.rig.facts().iAddress, fs.existsSync(w.root)], ['light', 'light', I, false]);
});

test('the node was chosen, and its setup fails for good: the same command with --light goes on with the same key', only, async (t) => {
  const w = await place(t);
  const { release } = require('./helpers/node-release');
  w.verus.net.files['/releases/download/v1.3.0-3/Verus-CLI-Linux-v1.3.0-3-x86_64.tgz'].bytes = await release({ height: 1500, verusd: '#!/bin/sh\nexit 1\n' });
  const command = ['setup', 'agent-1', 'newbie', '--yes', ...PROFILE];
  const first = await w.run(...command);
  assert.equal(first.code, 1, first.out);
  assert.match(first.out, /Waiting for your Verus node/);
  assert.match(first.out, /❌ .*doesn't run.*\n(.*\n)* {3}Or sign without a node: the same command with --light\.\n {3}Then our own code signs/);
  assert.deepEqual([w.mode(), w.rig.j41.signed, w.rig.facts().pendingName], ['full', 0, undefined]);
  const { address } = w.rig.facts();
  const second = await w.run(...command, '--light');
  assert.equal(second.code, 0, second.out);
  assert.deepEqual([w.mode(), w.mark('agent-1'), w.rig.facts().address, w.rig.facts().iAddress, setupNow(w).isRunning], ['light', 'light', address, I, false]);
  const third = await w.run(...command);
  assert.equal(third.code, 0, third.out);
});

test('setup waits for the node; cut off with Ctrl+C, the same command goes on with the same key', only, async (t) => {
  const w = await place(t);
  const command = ['setup', 'agent-1', 'newbie', '--yes', ...PROFILE];
  const first = w.rig.start(...command);
  assert.ok(await until(() => /Waiting for your Verus node/.test(first.out), 60_000), first.out);
  assert.match(first.out, /Step 2\/4/);
  first.child.kill('SIGINT');
  await first.done;
  const { address } = w.rig.facts();
  assert.equal(setupNow(w).isRunning, true, 'the setup of the node goes on');
  const second = w.rig.start(...command);
  assert.ok(await until(() => /Waiting for your Verus node/.test(second.out), 60_000), second.out);
  assert.equal(w.rig.j41.signed, 0);
  w.verus.open();
  await second.done;
  assert.match(second.out, /✓ Your Verus node (is ready|can sign texts)/);
  assert.equal(w.rig.facts().address, address);
  // The node has no signing call yet, so here it ends: with the handle's own error, and never with a signature of our own code.
  assert.equal(second.code, 1);
  assert.match(second.out, /This version can't sign with your Verus node yet\. Nothing was signed/i);
  assert.equal(w.rig.j41.signed, 0);
});

test('quickstart asks first of all, and setup after it doesn\'t ask again', only, async (t) => {
  const typed = [[/Your choice/, '2'], [/^Kind/, 'data'], [/Choose a name/, 'newbie'], [/Runtime mode/, 'docker']];
  const w = await place(t, { answer: (question) => (typed.find(([is]) => is.test(question)) ?? assert.fail(question))[1] });
  const first = await w.run('quickstart');
  assert.equal(first.code, 0, first.out);
  assert.ok(first.out.indexOf('Who signs for your sovagents') < first.out.indexOf('What are you listing?'));
  assert.equal(w.mode(), 'light', first.out);
  assert.doesNotMatch(first.out, /is being set up/);
  const second = await w.run('setup', 'agent-1', 'newbie', '--yes', ...PROFILE);
  assert.equal(second.code, 0, second.out);
  assert.equal((first.out + second.out).match(CHOICE).length, 1);
});

test('quickstart with a node says what to do meanwhile', only, async (t) => {
  const typed = [[/Your choice/, ''], [/^Kind/, 'data'], [/Choose a name/, 'newbie'], [/Runtime mode/, 'docker']];
  const w = await place(t, { answer: (question) => (typed.find(([is]) => is.test(question)) ?? assert.fail(question))[1] });
  const { code, out } = await w.run('quickstart');
  assert.equal(code, 0, out);
  assert.match(out, /Your Verus node is being set up \(about 30 minutes\)\. Good things to do meanwhile:\n {2}j41-dispatcher doctor .*\nYou can call step 1 right away: it waits for the node by itself\.\n\nNext steps:/);
});

test('"Add New Agent" in the menu on an empty installation: the question comes in its setup, and then the key', only, async (t) => {
  const w = await place(t);
  const terminal = path.join(w.home, 'terminal.js'); // with NODE_OPTIONS the setup that the menu starts has it too
  const env = { ...process.env, HOME: w.home, J41_API_URL: w.rig.j41.url, J41_NETWORK: 'verustest', J41_ALLOW_INSECURE: '1', ...w.verus.env, NODE_OPTIONS: `${w.verus.env.NODE_OPTIONS} --require ${JSON.stringify(terminal)}` };
  delete env.NODE_ENV;
  const typed = { choice: ['add', 'quit'], purpose: ['sell'], kindChoice: ['data'], agentId: ['data-1'], name: ['newbie'], confirm: [true] };
  const menu = spawn(process.execPath, ['-e', `(async () => {
    const typed = ${JSON.stringify(typed)};
    const { default: inquirer } = await import(${JSON.stringify(require.resolve('inquirer'))});
    inquirer.prompt = async ([q]) => { process.stdin.pause(); return { [q.name]: typed[q.name]?.shift() ?? '' }; }; // the real one lets go of the terminal too
    process.argv[1] = ${JSON.stringify(CLI)};
    await require(${JSON.stringify(path.join(__dirname, '..', 'src', 'dashboard.js'))}).main();
  })()`], { env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  const isOver = new Promise((r) => { menu.on('close', r); });
  let out = '';
  for (const from of [menu.stdout, menu.stderr]) from.on('data', (d) => { out += d; });
  try {
    assert.ok(await until(() => /Your choice \[1\]: /.test(out), 60_000), out);
    assert.equal(w.hasKey('data-1'), false, 'before a key is made');
    menu.stdin.write('2\n');
    assert.ok(await until(() => w.hasKey('data-1'), 60_000), out);
  } finally {
    process.kill(-menu.pid, 'SIGKILL'); // and the setup that it started
    await isOver;
  }
  assert.deepEqual([w.mode(), w.mark('data-1')], ['light', 'light'], out);
});

test('an installation with keys from before there was a choice: no question, and light as before', only, async (t) => {
  const w = await place(t, { answer: () => assert.fail('nobody is asked') });
  assert.equal((await w.run('init', '-n', '1', '--light')).code, 0);
  fs.writeFileSync(path.join(w.dir, 'config.toml'), '');
  const { code, out } = await w.run('init', '-n', '2');
  assert.equal(code, 0, out);
  assert.deepEqual([w.mode(), w.hasKey('agent-2'), fs.existsSync(w.root)], [undefined, true, false]);
});
