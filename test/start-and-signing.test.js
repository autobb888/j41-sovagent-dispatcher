'use strict';
/**
 * A dispatcher that runs, and somebody who changes who signs: real dispatchers and workers (helpers/standin-j41.js), the real commands `signing full` and
 * `signing light`, and a made-up Verus node with a wallet.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { holdStart } = require('../src/signer/commands');
const { readMark, writeMark } = require('../src/signer/marks');
const { good, registry } = require('./helpers/light-registry');
const { madeUpNode, TX_INFO } = require('./helpers/made-up-node');
const { nodeWallet } = require('./helpers/node-wallet');
const { identity } = require('./helpers/public-key');
const { realIdentityData, testKey } = require('./helpers/real-identity');
const { createStandin, until } = require('./helpers/standin-j41');

const only = { skip: process.platform !== 'linux' };
const ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const NAME = { name: 'writer' };

/** A sovagent whose key our own code signs with, as an installed dispatcher has that code: in a file of its own. */
async function place(t) {
  const { iAddress } = identity(realIdentityData({}, testKey(), NAME));
  const s = await createStandin({ agents: [{ id: 'agent-1', identity: 'writer@', iAddress }] });
  t.after(async () => { await s.cli('node', 'stop'); await s.close(); });
  const { address } = s.read('agents/agent-1/keys.json');
  const data = realIdentityData({}, { address }, NAME);
  const wallet = await nodeWallet(t, { identities: () => [{ ...data, iAddress, registeredAt: 1000, height: 1000 }] });
  const verus = await madeUpNode(t, { wallet });
  verus.open();
  fs.writeFileSync(path.join(s.home, 'bin', 'docker'), '#!/bin/sh\necho 127.0.0.1\n', { mode: 0o755 });
  s.st.chainInfo = TX_INFO;
  s.st.env = { ...verus.env, J41_LIGHT_FETCHED: '1', npm_config_registry: (await registry(t, await good())).from };
  const signing = () => /^mode = "(light|full)"$/m.exec(/^\[signing\][^[]*/m.exec(fs.readFileSync(path.join(s.dir, 'config.toml'), 'utf8'))?.[0] ?? '')?.[1] ?? null;
  return {
    s, wallet, who: () => [signing(), readMark(path.join(s.dir, 'agents', 'agent-1')).state],
    lines: (d, text) => d.out.split('\n').filter((line) => line.includes(text)).length,
    /** A command that has to go through. */
    ok: async (...args) => { const r = await s.cli(...args); assert.equal(r.code, 0, `${args.join(' ')}: ${r.out}`); return r.out; },
    answersTo: (text) => s.seller(ID).filter((said) => said === `Answer to: ${text}`).length,
  };
}

test('a hire that is open goes on through `signing full` and `signing light`; and as long as a dispatcher runs neither changes who signs', only, async (t) => {
  const { s, ok, who, lines, answersTo } = await place(t);
  await ok('signing', 'light', '--yes');
  const first = await s.start();
  assert.equal(lines(first, 'Signing: light. Our own code signs'), 1);
  s.addJob(ID);
  await until('the first work', () => answersTo('Write a haiku about rain') > 0, 60_000);

  await ok('config', '--runtime', 'docker'); // without containers the node doesn't sign
  const early = await s.cli('signing', 'full', '--yes');
  assert.deepEqual([early.code, who()], [1, ['light', 'moving']], early.out);
  assert.match(early.out, /✓ The node signs for agent-1\n❌ Your dispatcher runs and still signs the old way\. Stop it, then call this once more: j41-dispatcher ctl shutdown\n$/);
  s.buyerSays(ID, 'One about snow, please');
  await until('the hire to go on meanwhile', () => answersTo('One about snow, please') > 0, 60_000);
  await first.stop();
  await ok('signing', 'full', '--yes');
  assert.deepEqual(who(), ['full', 'full']);
  assert.deepEqual(s.read('reactivation-queue.json').map((e) => e.job.id), [ID]);

  await ok('signing', 'light', '--yes');
  assert.deepEqual(who(), ['light', 'light']);
  const last = await s.start();
  s.buyerSays(ID, 'And one about fog');
  await until('the hire to go on in light', () => answersTo('And one about fog') > 0, 60_000);
  assert.equal(answersTo('Write a haiku about rain'), 1);
  await last.stop();
});

test('an updated dispatcher lets a node sign: `start` says how that is, `signing light` doesn\'t begin beside it, and it doesn\'t start while that is at work', only, async (t) => {
  const { s, wallet, ok, who, lines } = await place(t);
  // Updated from a version that had our own code in it: nothing starts, and the first of the two commands that it names is enough.
  const updated = await s.start({ isBoxed: true, ready: false });
  await updated.exit;
  assert.equal(updated.exited.code, 1);
  assert.match(updated.out, /^❌ Not started\. Say who signs for your sovagent from now on, [^]*j41-dispatcher signing full\n/);
  await ok('signing', 'full', '--yes');
  const d = await s.start({ isBoxed: true });
  assert.equal(lines(d, 'Signing: your own Verus node. The node is ready: block 5000'), 1, d.out);
  assert.equal(lines(d, 'hasn\'t been looked at'), 0);

  // The node goes away. That is the dispatcher's to wait for, and no way to take the key back beside it.
  await ok('node', 'stop');
  const beside = await s.cli('signing', 'light', '--yes');
  assert.deepEqual([beside.code, beside.out], [1, '❌ Your dispatcher runs and signs with the node. Stop it, then call this once more: j41-dispatcher ctl shutdown\n']);
  await d.stop();
  assert.deepEqual([d.exited.code, who()], [0, ['full', 'full']], d.out);

  // It waits for its node, and that is running too. `signing full` was cut off before its last step, so nobody signs yet.
  const folder = path.join(s.dir, 'agents', 'agent-1');
  writeMark(folder, { state: 'moving', isGiven: true });
  const waits = await s.start({ isBoxed: true, ready: false });
  await until('the start to wait', () => waits.out.includes('Runtime: docker mode'), 60_000);
  assert.match((await s.cli('signing', 'light', '--yes')).out, /^❌ Your dispatcher runs and signs with the node\./);
  assert.equal(lines(waits, 'Signing:'), 0);
  await ok('node', 'start');
  await until('the start to go on', () => lines(waits, 'Signing: your own Verus node. The node is ready') === 1, 60_000);
  await until('the start to say for whom nobody signs', () => lines(waits, '⚠️  1 of 1 sovagent: nobody signs for agent-1, because the node hasn\'t their key yet') === 1);
  await waits.stop();
  writeMark(folder, { state: 'full', isGiven: true });

  const letGo = await holdStart(s.dir); // as `signing light` while it puts the wallet away
  const asked = wallet.asked.length;
  const during = await s.start({ isBoxed: true, ready: false });
  await during.exit;
  letGo();
  assert.equal(during.exited.code, 1);
  assert.match(during.out, /❌ Not started\. A command changes who signs just now \(j41-dispatcher signing light\)\. Start again when it is done\.\n$/);
  assert.deepEqual([wallet.asked.length, fs.existsSync(path.join(s.dir, 'dispatcher.pid')), fs.existsSync(path.join(s.dir, 'control.sock'))], [asked, false, false]);

  await ok('signing', 'light', '--yes');
  assert.deepEqual(who(), ['light', 'light']);
  const light = await s.start();
  assert.equal(lines(light, 'Signing: light. Our own code signs'), 1);
  await light.stop();
});
