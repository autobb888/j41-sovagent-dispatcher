'use strict';
/** The first command that makes a key asks who signs, and the commands after it wait for the node: the real `src/cli.js`, with made-up servers of Verus. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const toml = require('@iarna/toml');
const { buildAuthorityText } = require('@junction41/sovagent-sdk/dist/guests/index.js');
const { generateKeypair } = require('../src/keygen');
const { setupNow, stopSetup } = require('../src/node/background');
const { createService } = require('../src/node/service');
const { readMark } = require('../src/signer/marks');
const { toIAddress } = require('../src/verus-primitives');
const { Transaction, networks } = require('../src/verus-utxo-lib');
const { keyOf } = require('./helpers/key-of');
const { good, registry } = require('./helpers/light-registry');
const { scriptOf } = require('./helpers/mixed-coins');
const { madeUpNode, TX_INFO } = require('./helpers/made-up-node');
const { nodeWallet } = require('./helpers/node-wallet');
const { I, onboardingRig, until } = require('./helpers/onboarding-j41');
const { altered, realIdentityData, utxosFor } = require('./helpers/real-identity');

const only = { skip: process.platform !== 'linux' };
const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const CHOICE = /Your choice \[1\]: /g;
const PROFILE = ['--profile-name', 'Newbie', '--profile-description', 'It writes.', '--service-name', 'Text', '--service-description', 'A text.', '--service-price', '1', '--service-category', 'writing'];

/** An empty installation, as npm makes one: our own signing code isn't there. `answer(question)`: somebody sits at a terminal. */
async function place(t, { answer, isQuick = true, itself = null } = {}) {
  const w = {};
  t.after(async () => { // before the folder goes
    if (!w.root) return;
    await stopSetup(w);
    await new Promise((r) => { spawn(process.execPath, [CLI, 'node', 'stop'], { env: { ...process.env, ...w.verus.env, HOME: w.home, J41_NETWORK: 'verustest' }, stdio: 'ignore' }).on('close', r); });
    assert.equal((await createService({ root: w.root, kind: 'process' }).is()).isActive, false, 'its node runs on');
  });
  w.npm = await registry(t, await good());
  // What Junction41 registers is on the node's chain too, a block after the key came in, with the money that it seeds.
  const newbie = () => {
    if (!w.rig?.j41.signed) return null;
    const is = realIdentityData(w.rig.j41.map, w.rig.j41, { name: 'newbie' });
    return itself ? altered(is, (its) => { Object.assign(its, itself); }) : is;
  };
  w.wallet = await nodeWallet(t, {
    identities: () => (newbie() ? [{ ...newbie(), iAddress: I, registeredAt: 5001, height: 5001 }] : []),
    coins: () => w.coins ?? (newbie() ? utxosFor(w.rig.j41).utxos.map((c) => ({ ...c, height: 5001 })) : []),
  });
  w.verus = await madeUpNode(t, { wallet: w.wallet });
  const rig = await onboardingRig(t, { isQuick, answer, env: (j41) => ({ J41_SIGNING_MODE: '', ...(itself && { J41_CHAIN_RPC_URL: `${j41.url}/chain` }), J41_LIGHT_FETCHED: '1', npm_config_registry: w.npm.from, ...w.verus.env }) });
  rig.j41.status = 'registered';
  rig.j41.more['GET /v1/tx/info'] = () => [200, { data: TX_INFO }];
  const dir = path.join(rig.home, '.j41', 'dispatcher');
  return Object.assign(w, {
    newbie, rig, home: rig.home, dir, root: path.join(dir, 'verus', 'verustest'),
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

/** A node that has no peers yet: good for texts, and money waits. */
const LONELY = { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', blocks: 5000, longestchain: 5000, connections: 0, tiptime: Math.floor(Date.now() / 1000), VRSCversion: '1.3.0-3' };
const WAITS_FOR_MONEY = /✓ Your Verus node can sign texts\. Money waits until it has caught up\.[^]*⏳ Waiting for your Verus node: it looks for other nodes\./;

test('setup waits for the node, also after Ctrl+C, and goes through to its end; the node signs all of it, and our own code isn\'t even here', only, async (t) => {
  const w = await place(t);
  const command = ['setup', 'agent-1', 'newbie', '--yes', ...PROFILE];
  const first = w.rig.start(...command);
  assert.ok(await until(() => /Waiting for your Verus node/.test(first.out), 60_000), first.out);
  assert.match(first.out, /Step 2\/4/);
  first.child.kill('SIGINT');
  await first.done;
  const { address } = w.rig.facts();
  assert.equal(setupNow(w).isRunning, true, 'the setup of the node goes on');
  w.wallet.answers.getinfo = () => LONELY;
  const second = w.rig.start(...command);
  assert.ok(await until(() => /Waiting for your Verus node/.test(second.out), 60_000), second.out);
  assert.equal(w.rig.j41.signed, 0);
  w.verus.open();
  assert.ok(await until(() => WAITS_FOR_MONEY.test(second.out), 90_000), second.out);
  assert.match(second.out, /Step 4\/4/);
  assert.deepEqual([w.rig.j41.signed, w.rig.j41.isListed, w.rig.j41.broadcasts.length], [1, true, 0], second.out);
  assert.ok(!w.wallet.methods().includes('updateidentity'));
  delete w.wallet.answers.getinfo;
  await second.done;
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, /✓ Your Verus node is ready\./);
  assert.ok(w.rig.j41.broadcasts.length > 0, second.out);
  assert.equal(w.wallet.methods().filter((m) => m === 'updateidentity').length, w.rig.j41.broadcasts.length);
  assert.deepEqual([w.rig.facts().address, w.rig.facts().iAddress, w.mode(), w.mark('agent-1'), w.npm.asked, fs.existsSync(path.join(w.dir, 'light-signer'))], [address, I, 'full', 'full', [], false]);
});

test('buyer add --owner: the node pays a buyer\'s write from its i-address, so what Junction41 sent to the address of its key comes there first', only, async (t) => {
  const w = await place(t, { itself: { revocationauthority: I, recoveryauthority: I } });
  const { j41 } = w.rig;
  const bob = { ...generateKeypair('verustest'), iAddress: toIAddress('bob', 'VRSCTEST') };
  const names = { bob: bob.iAddress, 'bob.VRSCTEST': bob.iAddress, 'newbie.agentplatform.VRSCTEST': I };
  const sent = [];
  w.coins = null; // what a block has, once something was sent
  const coins = () => w.coins ?? (j41.signed ? utxosFor(j41).utxos.map((c) => ({ ...c, height: 5001 })) : []);
  w.wallet.known.push(I);
  /** The two as the node has them, by name or i-address. Nobody can take newbie back yet. */
  w.wallet.answers.getidentity = ([who]) => {
    const id = names[String(who).replace(/@$/, '')] ?? who;
    const its = { status: 'active', blockheight: 900, vout: 0 };
    if (id === bob.iAddress) return { ...its, fullyqualifiedname: 'bob.VRSCTEST@', identity: { identityaddress: id, name: 'bob', primaryaddresses: [bob.address], minimumsignatures: 1, flags: 0, timelock: 0, revocationauthority: id, recoveryauthority: id } };
    return id === I && j41.signed ? { ...its, fullyqualifiedname: 'newbie.agentplatform.VRSCTEST@', txid: w.newbie().prevOutput.txid, identity: { ...w.newbie().identity, identityaddress: I } } : undefined;
  };
  let text;
  Object.assign(j41.more, {
    'POST /chain': async ({ id, method, params }) => {
      if (method === 'getinfo') return [200, { id, result: { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq' }, error: null }];
      return w.wallet.call(method, params).then((result) => [200, { id, result, error: null }], (e) => [500, { id, result: null, error: { code: e.rpcCode, message: e.message } }]);
    },
    'GET /v1/me/identity/raw': () => [200, { data: w.newbie() }],
    'GET /v1/tx/utxos': () => [200, { data: { address: j41.address, utxos: coins() } }],
    'POST /v1/action-consent/challenge': () => {
      text = buildAuthorityText({ network: 'verustest', of: I, by: bob.iAddress, ts: Math.floor(Date.now() / 1000) });
      return [200, { data: { challengeId: 'c', deeplink: `verus://1/${'x'.repeat(60)}`, expiresAt: new Date(Date.now() + 60_000).toISOString(), message: text, by: bob.iAddress, byName: 'bob.VRSCTEST@', needsTwoKeys: false } }];
    },
    'GET /v1/action-consent/status/c': () => [200, { data: { status: 'awaiting_confirm' } }],
    'POST /v1/action-consent/confirm/c': async () => [200, { data: { status: 'completed', text, signature: await keyOf({ wif: bob.wif, iAddress: bob.iAddress }).signMessage(text) } }],
    'POST /v1/tx/broadcast': ({ rawhex }) => {
      const tx = Transaction.fromHex(rawhex, networks.verustest);
      const outs = tx.outs.map((o, vout) => ({ txid: tx.getId(), vout, satoshis: o.value, address: { [scriptOf(I)]: I, [scriptOf(j41.address)]: j41.address }[o.script.toString('hex')], height: 5001 }));
      sent.push(outs);
      const from = tx.ins.map((i) => Buffer.from(i.hash).reverse().toString('hex'));
      w.coins = [...coins().filter((c) => !from.includes(c.txid)), ...outs.filter((o) => o.address)];
      j41.more[`GET /v1/tx/status/${tx.getId()}`] = () => [200, { data: { txid: tx.getId(), confirmations: 1 } }];
      return [200, { data: { txid: tx.getId() } }];
    },
  });
  w.verus.open();
  const { code, out } = await w.run('buyer', 'add', 'newbie', '--owner', 'bob@');
  assert.equal(code, 0, out);
  assert.deepEqual(sent[0].map((o) => [o.address, o.satoshis]), [[I, 5_000_000 - 2_000_000 - 10_000], [j41.address, 2_000_000]], out);
  assert.equal(sent.length, 2, out);
  assert.match(out, /bob\.VRSCTEST@ can take it back/);
});

test('register --finalize waits for money too, before it writes on the chain', only, async (t) => {
  const w = await place(t);
  assert.equal((await w.run('init', '-n', '1')).code, 0);
  w.wallet.answers.getinfo = () => LONELY;
  w.verus.open();
  const run = w.rig.start('register', 'agent-1', 'newbie', '--finalize', ...PROFILE);
  assert.ok(await until(() => /it looks for other nodes/.test(run.out), 90_000), run.out);
  assert.deepEqual([w.rig.j41.signed, w.rig.j41.broadcasts.length, w.wallet.methods().includes('updateidentity')], [1, 0, false], run.out);
  delete w.wallet.answers.getinfo;
  await run.done;
  assert.equal(run.code, 0, run.out);
  assert.match(run.out, /✅ Finalize stage/);
  assert.ok(w.rig.j41.broadcasts.length > 0, run.out);
});

test('`signing`: from light to the node, which is set up for it, and back; the key is the same all the time', only, async (t) => {
  const w = await place(t);
  assert.equal((await w.run('setup', 'agent-1', 'newbie', '--light', '--yes', ...PROFILE)).code, 0);
  const { address } = w.rig.facts();
  assert.match((await w.run('signing')).out, /^Signing: light/m);
  const wrong = await w.run('signing', 'node');
  assert.deepEqual([wrong.code, wrong.out], [1, '❌ `signing` takes full (a Verus node of your own signs) or light (our own code signs). Without either it says who signs now.\n']);
  const nobody = await w.run('signing', 'full'); // no terminal, and no --yes
  assert.deepEqual([nobody.code, w.mode(), setupNow(w).isRunning], [1, 'light', false], nobody.out);

  const full = w.rig.start('signing', 'full', '--yes');
  assert.ok(await until(() => /Waiting for your Verus node/.test(full.out), 60_000), full.out);
  assert.match(full.out, /· The node is set up first: about 30 minutes[^]*GB free on the disk now and \d+ GB for good\./);
  const other = await w.run('signing', 'light', '--yes');
  assert.equal(other.code, 1);
  assert.match(other.out, /Another command changes who signs just now/);
  assert.deepEqual([w.mode(), w.mark('agent-1')], ['light', 'light']);
  w.verus.open();
  await full.done;
  assert.equal(full.code, 0, full.out);
  assert.match(full.out, /✓ The node is ready\n✓ 1 key is in the node\n.*\n✓ The node has looked at the chain from block 5001 on\n✓ The node signs for agent-1\n\n✅ Your Verus node signs now\. Start again: j41-dispatcher start\n$/);
  assert.deepEqual([w.mode(), w.mark('agent-1'), fs.existsSync(path.join(w.dir, 'light-signer')), w.rig.facts().address], ['full', 'full', false, address]);
  assert.match((await w.run('signing')).out, /^Signing: your own Verus node\..*is ready/m);

  const dispatcher = net.createServer((c) => c.end());
  await new Promise((r) => { dispatcher.listen(path.join(w.dir, 'control.sock'), r); });
  const runs = await w.run('signing', 'light', '--yes');
  await new Promise((r) => { dispatcher.close(r); });
  assert.deepEqual([runs.code, runs.out], [1, '❌ Your dispatcher runs and signs with the node. Stop it, then call this once more: j41-dispatcher ctl shutdown\n']);
  const wallet = path.join(w.root, 'data', 'wallet.dat');
  fs.writeFileSync(wallet, 'BDB');
  // The node is stopped, so Junction41 is asked about the payment that is on its way.
  assert.equal((await w.run('node', 'stop')).code, 0);
  const txid = 'ab'.repeat(32);
  fs.mkdirSync(path.join(w.dir, 'payments'), { recursive: true });
  fs.writeFileSync(path.join(w.dir, 'payments', 'job-1.json'), JSON.stringify({ v: 1, jobId: 'job-1', buyer: 'agent-1', state: 'sent', txid, rawhex: 'aa', expiryHeight: 5030, at: Date.now() }));
  const open = await w.run('signing', 'light', '--yes');
  assert.match(open.out, /❌ A payment of agent-1 is on its way \((?:ab){32}\)\. It has to be through first: j41-dispatcher wallet show agent-1/);
  assert.deepEqual([open.code, w.mode(), w.mark('agent-1'), fs.existsSync(wallet)], [1, 'full', 'full', true]);
  w.rig.j41.more[`GET /v1/tx/status/${txid}`] = () => [200, { data: { txid, confirmations: 1 } }];
  const light = await w.run('signing', 'light', '--yes');
  assert.equal(light.code, 0, light.out);
  assert.match(light.out, /✅ Our own code signs now\. Start again: j41-dispatcher start\n/);
  assert.deepEqual([w.mode(), w.mark('agent-1'), fs.existsSync(wallet), w.rig.facts().address, fs.existsSync(path.join(w.dir, 'light-signer'))], ['light', 'light', false, address, true]);
  assert.match((await w.run('node', 'status')).out, /stopped/);
});

test('--light where the file can\'t be fetched: no key is made and nothing is saved; with a connection the same command goes through', only, async (t) => {
  const w = await place(t);
  const command = ['setup', 'agent-1', 'newbie', '--light', '--yes', ...PROFILE];
  const { from } = w.npm;
  w.npm.from = 'http://127.0.0.1:9';
  const none = await w.run(...command);
  assert.equal(none.code, 1, none.out);
  assert.match(none.out, /The code for light signing couldn't be fetched: .*\. Nothing was changed\. Call the same command again when there is a connection\.\n/);
  assert.equal(none.out.match(/couldn't be fetched/g).length, 1, none.out);
  assert.deepEqual([w.mode(), w.hasKey('agent-1'), w.rig.j41.signed], [undefined, false, 0]);
  w.npm.from = from;
  const { code, out } = await w.run(...command);
  assert.equal(code, 0, out);
  assert.deepEqual([w.mode(), w.npm.asked.length, fs.readdirSync(path.join(w.dir, 'light-signer'))], ['light', 1, ['1.0.0']]);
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
  const typed = { choice: ['add', 'quit'], purpose: ['sell'], kindChoice: ['data'], agentId: ['data-1'], name: ['newbie'], about: ['Prices of maple syrup, one row a day'], confirm: [true] };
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
