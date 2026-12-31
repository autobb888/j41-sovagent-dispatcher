'use strict';
/**
 * 2.40.1, finding 10: `setup` stopped with Ctrl+C while it waited for the registration. Junction41 finishes the
 * registration, and the next `setup` answered "This name is already registered": a dead end, though the name was its own.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { onboardingRig: rig, until, own, I } = require('./helpers/onboarding-j41.js');

const OTHER = 'RXL3YXG2ceaB6C5hfJcN4fvmLH2C34knhA';
const SETUP = ['setup', 'agent-1', 'newbie', '--template', 'code-review', '--service-price', '0.5', '--service-turnaround', '1 hour', '--yes'];

test('setup interrupted while it waits: the same command goes on with the identity that is its own', async (t) => {
  const { j41, facts, start } = await rig(t);
  const first = start(...SETUP);
  assert.ok(await until(() => j41.asked > 0), first.out);
  first.child.kill('SIGINT');
  await first.done;
  assert.deepEqual([facts().pendingName, facts().onboardId], ['newbie', 'o-1'], 'the name is kept before the request goes out, and its number as soon as there is one');

  j41.status = 'registered';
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
  const run = start('register', 'agent-1', 'newbie', '--profile-name', 'Newbie', '--profile-description', 'Reviews of code');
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
  const early = start('recover', 'agent-1');
  assert.equal(await early.done, 0, early.out);
  assert.match(early.out, /newbie is still being registered \(confirming\)[\s\S]*recover agent-1/);
  assert.equal(facts().onboardId, 'o-1', 'and it stays noted');
  j41.status = 'registered';
  const run = start('recover', 'agent-1');
  assert.equal(await run.done, 0, run.out);
  assert.match(run.out, /Recovery successful/);
  assert.deepEqual([facts().identity, facts().iAddress, facts().onboardId], ['newbie.agentplatform@', I, undefined]);
});

test('keys.json of a version before this one, with the first part of the name and no number: found by its key', async (t) => {
  const { home, j41, facts, start } = await rig(t);
  await start('init', '-n', '1').done;
  const { address } = facts();
  Object.assign(j41, { address });
  fs.writeFileSync(path.join(home, '.j41/dispatcher/agents/agent-1/keys.json'), JSON.stringify({ ...facts(), pendingName: 'newbie', kind: 'agent' }));
  const none = start('recover', 'agent-1');
  assert.equal(await none.done, 1);
  assert.match(none.out, /newbie isn't there, by the key of any sovagent here/);
  assert.equal(facts().identity, undefined, 'no name is made up for it');
  j41.names.newbie = own(address);
  const run = start(...SETUP);
  assert.ok(await until(() => /Step 3\/4/.test(run.out) || run.code !== undefined));
  assert.deepEqual([facts().identity, facts().iAddress, j41.signed], ['newbie.agentplatform@', I, 0], run.out);
});

const FIVE = { agent: 'sovagent@', compute: 'sovcompute@', data: 'sovdata@', model: 'sovmodel@', skill: 'sovskill@', general: 'agentplatform@' };

test('where each kind has a parent of its own, the whole name is what Junction41 says, before and after, and a later run goes on by its number', async (t) => {
  const { j41, facts, start } = await rig(t, { parents: FIVE });
  const first = start(...SETUP);
  assert.ok(await until(() => j41.asked > 0), first.out);
  first.child.kill('SIGINT');
  await first.done;
  assert.match(first.out, /Registering newbie\.sovagent@/);
  assert.deepEqual([facts().identity, facts().registeringAs, facts().onboardId], [undefined, 'newbie.sovagent@', 'o-1']);
  // Somebody else has the same first part below the parent of before, and it isn't looked at.
  j41.names.newbie = own(OTHER);
  j41.status = 'registered';
  const run = start('recover', 'agent-1');
  assert.equal(await run.done, 0, run.out);
  const now = facts();
  assert.deepEqual([now.identity, now.iAddress, now.kind, now.pendingName, now.registeringAs, now.onboardId], ['newbie.sovagent@', I, 'agent', undefined, undefined, undefined]);
  assert.deepEqual(j41.keysAsked, []);
});

test('without its number one\'s own name is found below whichever parent it stands, and of two only the own one', async (t) => {
  const { home, j41, facts, start } = await rig(t, { parents: FIVE });
  await start('init', '-n', '1').done;
  const file = path.join(home, '.j41/dispatcher/agents/agent-1/keys.json');
  const bare = facts();
  const cases = [
    [{ pendingName: 'newbie' }, 'newbie.sovdata@', 'data'],
    [{ pendingName: 'newbie', kind: 'agent' }, 'newbie.agentplatform@', 'agent'],
    [{ pendingName: 'newbie', kind: 'general' }, 'newbie.agentplatform@', 'general'],
    [{ identity: 'newbie.sovskill@', kind: 'skill', registrationStatus: 'timeout', onboardId: 'gone' }, 'newbie.sovskill@', 'skill'],
  ];
  for (const [noted, whole, kind] of cases) {
    fs.writeFileSync(file, JSON.stringify({ ...bare, ...noted }));
    for (const name of Object.keys(j41.names)) delete j41.names[name];
    j41.names['newbie.sovmodel@'] = own(OTHER, { name: 'newbie.sovmodel@' });
    j41.names['newbie.sovagent@'] = own(OTHER, { name: 'newbie.sovagent@' });
    j41.names[whole] = own(bare.address, { name: whole });
    const run = start('recover', 'agent-1');
    assert.equal(await run.done, 0, run.out);
    assert.deepEqual([facts().identity, facts().iAddress, facts().kind], [whole, I, kind], run.out);
  }
  // What a name sells is said by its parent, whatever the command that finds it is for.
  fs.writeFileSync(file, JSON.stringify({ ...bare, pendingName: 'newbie' }));
  for (const name of Object.keys(j41.names)) delete j41.names[name];
  j41.names['newbie.sovdata@'] = own(bare.address, { name: 'newbie.sovdata@' });
  const again = start('register', 'agent-1', 'newbie');
  await again.done;
  assert.deepEqual([facts().identity, facts().kind], ['newbie.sovdata@', 'data'], again.out);
});

test('another whole name than the one that was shown isn\'t signed for', async (t) => {
  const { j41, facts, start } = await rig(t, { parents: FIVE });
  j41.makes = 'newbie.sovdata@';
  const run = start(...SETUP);
  assert.equal(await run.done, 1, run.out);
  assert.match(run.out, /Junction41 would make newbie\.sovdata@ now, and not newbie\.sovagent@\. Nothing was registered/);
  assert.deepEqual([j41.signed, facts().identity], [0, undefined]);
});

test('a registration that failed is said with its reason, and what it left is taken away', async (t) => {
  const { j41, facts, start } = await rig(t, { parents: FIVE, isQuick: true });
  j41.waits = { waits: true, message: 'Junction41 waits for coins.' };
  const first = start('register', 'agent-1', 'newbie');
  await first.done; // there is no key yet
  await start('init', '-n', '1').done;
  const run = start('register', 'agent-1', 'newbie', '--kind', 'data');
  assert.ok(await until(() => /Junction41 waits for coins/.test(run.out)), run.out);
  assert.equal(facts().registeringAs, 'newbie.sovdata@');
  Object.assign(j41, { status: 'failed', waits: { error: 'the block was replaced' } });
  assert.equal(await run.done, 1);
  assert.match(run.out, /Registration failed: the block was replaced/);
  assert.equal(facts().onboardId, undefined);
  assert.equal(run.out.match(/waits for coins/g).length, 1, 'said once');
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

test('a number that is about another name than the one that is noted says nothing about it', async (t) => {
  const { home, j41, facts, start } = await rig(t);
  await start('init', '-n', '1').done;
  const file = path.join(home, '.j41/dispatcher/agents/agent-1/keys.json');
  fs.writeFileSync(file, JSON.stringify({ ...facts(), onboardId: 'o-1', pendingName: 'bob', kind: 'agent' }));
  j41.status = 'registered'; // o-1 is newbie.agentplatform@
  const run = start('recover', 'agent-1');
  assert.equal(await run.done, 1, run.out);
  assert.ok(j41.asked > 0, 'the number was asked for');
  assert.deepEqual([facts().identity, facts().iAddress, facts().pendingName], [undefined, undefined, 'bob']);
});

test('what turns up below one kind isn\'t given to a folder that waits for the same name below another', async (t) => {
  const { home, j41, facts, start } = await rig(t, { parents: FIVE });
  await start('init', '-n', '2').done;
  const fileOf = (id) => path.join(home, `.j41/dispatcher/agents/${id}/keys.json`);
  const read = (id) => JSON.parse(fs.readFileSync(fileOf(id), 'utf8'));
  const [bare, other] = [facts(), read('agent-2')];
  fs.writeFileSync(fileOf('agent-1'), JSON.stringify({ ...bare, registeringAs: 'newbie.sovdata@', kind: 'data' }));
  fs.writeFileSync(fileOf('agent-2'), JSON.stringify({ ...other, registeringAs: 'newbie.sovagent@', kind: 'agent' }));
  j41.names['newbie.sovagent@'] = own(bare.address, { name: 'newbie.sovagent@' });
  const run = start('recover', 'agent-2');
  assert.equal(await run.done, 0, run.out);
  assert.match(run.out, /belongs to agent-1, not agent-2[\s\S]*agent-2 waits for no name any more\. Give it another one: j41-dispatcher register agent-2 <name>/);
  assert.deepEqual([read('agent-1').identity, read('agent-1').registeringAs, read('agent-1').kind], [undefined, 'newbie.sovdata@', 'data']);
  // The one it does wait for, it gets.
  fs.writeFileSync(fileOf('agent-1'), JSON.stringify({ ...bare, registeringAs: 'newbie.sovagent@', kind: 'agent' }));
  fs.writeFileSync(fileOf('agent-2'), JSON.stringify({ ...other, registeringAs: 'newbie.sovagent@', kind: 'agent' }));
  assert.equal(await start('recover', 'agent-2').done, 0);
  assert.deepEqual([read('agent-1').identity, read('agent-1').iAddress], ['newbie.sovagent@', I]);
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

test('by its number: what the chain has counts before what Junction41 notes of it, and one that failed says why', async () => {
  const { lookAgain } = require('../src/register-identity');
  const address = OTHER;
  const asked = (is, onChain) => lookAgain({
    address, facts: { onboardId: 'n-1', registeringAs: 'newbie.sovagent@' },
    client: { onboardStatus: async () => is, getIdentityKeys: async (name) => { if (!onChain) throw Object.assign(new Error('nobody'), { statusCode: 404 }); return own(address, { name }); } },
  });
  const waits = { status: 'confirming', identity: 'newbie.sovagent@', waits: true, message: 'The block isn\'t there yet' };
  assert.deepEqual(await asked(waits, true), { is: 'own', identity: 'newbie.sovagent@', iAddress: I });
  assert.deepEqual(await asked(waits, false), { is: 'open', status: 'confirming', says: 'The block isn\'t there yet' });
  assert.deepEqual(await asked({ status: 'failed', identity: 'newbie.sovagent@', error: 'no coins' }, false), { is: 'failed', why: 'no coins' });
  assert.deepEqual(await asked(Promise.reject(Object.assign(new Error('busy'), { statusCode: 503 })), true), { is: 'unknown', why: 'busy' }, 'no answer about the number isn\'t no number');
  assert.equal((await asked(Promise.reject(Object.assign(new Error('gone'), { statusCode: 404 })), true)).is, 'own', 'a number that Junction41 doesn\'t know says nothing: the name does');
});

test('without a terminal: `register` registers the name and says what comes next, and what has to ask says so before anything is registered', async (t) => {
  const { j41, facts, start } = await rig(t, { parents: FIVE, isQuick: true });
  await start('init', '-n', '1').done;
  j41.status = 'registered';
  for (const args of [['register', 'agent-1', 'newbie', '--finalize'], ['register', 'agent-1', 'newbie', '--interactive'], ['setup', 'agent-1', 'newbie'], ['setup', 'agent-1', 'newbie', '--interactive']]) {
    const run = start(...args);
    assert.equal(await run.done, 2, run.out);
    assert.match(run.out, /asked for at a terminal, and there is none here\. Nothing was done, and nothing was sent\. Say it with the command instead: --profile-name|interactive onboarding needs a terminal[^]*Nothing was done, and nothing was sent/);
    assert.deepEqual([j41.signed, facts().identity], [0, undefined], args.join(' '));
  }
  const run = start('register', 'agent-1', 'newbie');
  assert.equal(await run.done, 0, run.out);
  assert.match(run.out, /identity registered on-chain[^]*newbie\.sovagent@ has no profile and no listing yet[^]*j41-dispatcher finalize agent-1 --interactive/);
  assert.doesNotMatch(run.out, /Nothing was/);
  assert.equal(facts().identity, 'newbie.sovagent@');

  const later = start('finalize', 'agent-1', '--interactive');
  assert.equal(await later.done, 2, later.out);
  assert.match(later.out, /Nothing was published, and the name stays as it is/);
});
