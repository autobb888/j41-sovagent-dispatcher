'use strict';
/**
 * 2.40.1, finding 10: `setup` stopped with Ctrl+C while it waited for the registration. Junction41 finishes the
 * registration, and the next `setup` answered "This name is already registered": a dead end, though the name was its own.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { onboardingRig: rig, until, own, I } = require('./helpers/onboarding-j41.js');

const OTHER = 'RXL3YXG2ceaB6C5hfJcN4fvmLH2C34knhA';
const SETUP = ['setup', 'agent-1', 'newbie', '--template', 'code-review', '--service-price', '0.5', '--service-turnaround', '1 hour', '--yes'];

test('setup interrupted while it waits: the same command goes on with the identity that is its own', async (t) => {
  const { j41, facts, start } = await rig(t);
  const first = start(...SETUP);
  assert.ok(await until(() => j41.asked > 0), first.out);
  first.child.kill('SIGINT');
  await first.done;
  assert.equal(facts().pendingName, 'newbie', 'the name is kept before the request goes out');

  j41.names.newbie = own(j41.address);
  const second = start(...SETUP);
  assert.ok(await until(() => /Step 3\/4/.test(second.out) || second.code !== undefined));
  assert.match(second.out, /Step 3\/4/, second.out);
  assert.match(second.out, /newbie\.agentplatform@.*yours/);
  const now = facts();
  assert.deepEqual([now.identity, now.iAddress, now.kind, now.pendingName], ['newbie.agentplatform@', I, 'agent', undefined]);
  assert.equal(j41.signed, 1, 'registered once');
});

test('the same with register', async (t) => {
  const { j41, facts, start } = await rig(t);
  await start('init', '-n', '1').done;
  j41.names.newbie = own(facts().address);
  const run = start('register', 'agent-1', 'newbie', '--profile-name', 'n');
  assert.ok(await until(() => /Registering agent profile/.test(run.out) || run.code !== undefined));
  assert.match(run.out, /Registering agent profile/, run.out);
  assert.equal(facts().iAddress, I);
});

test('recover after an interrupted setup knows the name', async (t) => {
  const { j41, facts, start } = await rig(t);
  const first = start(...SETUP);
  assert.ok(await until(() => j41.asked > 0), first.out);
  first.child.kill('SIGINT');
  await first.done;
  j41.names.newbie = own(j41.address);
  const run = start('recover', 'agent-1');
  assert.equal(await run.done, 0, run.out);
  assert.match(run.out, /Recovery successful/);
  assert.equal(facts().iAddress, I);
});

test('a name that isn\'t its own is never taken over', async (t) => {
  const { j41, facts, start } = await rig(t);
  await start('init', '-n', '1').done;
  const { address } = facts();
  const cases = {
    'another address': own(OTHER),
    'one of two addresses': own(address, { primaryAddresses: [address, OTHER] }),
    'two signatures': own(address, { minimumSignatures: 2 }),
    'no i-address': own(address, { iaddress: undefined }),
  };
  for (const [what, id] of Object.entries(cases)) {
    j41.names.newbie = id;
    const run = start(...SETUP);
    assert.equal(await run.done, 1, `${what}: ${run.out}`);
    assert.match(run.out, /already registered on the Verus blockchain/, what);
    assert.match(run.out, /another name/, what);
    const now = facts();
    assert.deepEqual([now.identity, now.iAddress, now.pendingName], [undefined, undefined, undefined], `${what}: and the name isn't held for it`);
  }
});

test('an answer about another identity says nothing about the name: it isn\'t taken over either', async (t) => {
  const { j41, facts, start } = await rig(t);
  await start('init', '-n', '1').done;
  const { address } = facts();
  j41.names.newbie = own(address, { name: 'newbie.somebody@' });
  const run = start(...SETUP);
  assert.equal(await run.done, 1, run.out);
  assert.match(run.out, /already registered on the Verus blockchain\. Whether it is yours couldn't be read .*same command again/);
  const now = facts();
  assert.deepEqual([now.identity, now.iAddress, now.pendingName], [undefined, undefined, 'newbie']);
});

test('whose it is can\'t be read, or it is still being registered: said so, and the name stays noted', async (t) => {
  const { j41, facts, start } = await rig(t);
  j41.names.newbie = 503;
  const run = start(...SETUP);
  assert.equal(await run.done, 1);
  assert.match(run.out, /same command again/);
  assert.equal(facts().pendingName, 'newbie');
  j41.refuse = { code: 'NAME_IN_PROGRESS', message: 'This name is already being registered. Try a different name.' };
  const again = start(...SETUP);
  assert.equal(await again.done, 1);
  assert.match(again.out, /same command again/);
  assert.equal(facts().pendingName, 'newbie');
});
