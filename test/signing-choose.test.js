'use strict';
/** Who signs is asked once, by the first command that makes a key (src/signer/choose.js). Nothing is saved before the room, the service or the file is there. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const refuse = require('../src/node/refuse');
const { insistOnRoom } = require('../src/node/room');
const { createDoor } = require('../src/signer');
const { chooseSigning } = require('../src/signer/choose');
const { readMark, writeMark } = require('../src/signer/marks');

const GB = 1e9;
const HERE = { system: 'linux-x64', isContainer: false, freeDisk: 100 * GB, totalMemory: 16 * GB, freeMemory: 8 * GB };
const QUESTION = `
Who signs for your sovagents: their messages, their payments, and what they write on the chain?

  1  A Verus node of your own (usual)
     Verus' own program signs, and sees for itself what is on the chain.
     Needs 24 GB free on the disk now and 16 GB for good, and 1.3 to 1.9 GB of memory, at times 2.6.
     Ready in about 30 minutes, more with a slow connection. You can go on meanwhile.

  2  Light, without a node
     Needs no room and is ready at once. But our own code signs, which nobody outside has reviewed,
     and for what is on the chain you rely on Junction41's word. One small file is fetched for it.

You can change it later: j41-dispatcher signing`;
const NODE = '✓ Your Verus node is being set up. It goes on when you close this window. How far it is: j41-dispatcher node status';
const LIGHT = '✓ Light. Our own code signs. To change to a Verus node later: j41-dispatcher signing full';
const TRIED_ON = (what) => `Nobody has tried the node with this program on ${what} yet. If something is odd, tell us, or choose light.`;
const OR_LIGHT = `Or sign without a node: the same command with --light.
   Then our own code signs, which nobody outside has reviewed.`;

/** An empty installation. `typed`: what somebody types, one after the other; null closes the terminal. `did`: what happened, in its order. */
function place(t, { typed = [], here = {}, mode } = {}) {
  const agentsDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'choose-')), 'agents');
  t.after(() => fs.rmSync(path.dirname(agentsDir), { recursive: true, force: true }));
  const w = { mode, did: [], said: [], agentsDir, fail: {} };
  w.door = createDoor({ agentsDir, network: 'verustest', config: () => ({ signing: { mode: w.mode } }) });
  const step = (name) => async () => { w.did.push(name); if (w.fail[name]) throw w.fail[name]; };
  w.choose = (o = {}) => chooseSigning({
    door: w.door, agentsDir, network: 'verustest', system: here.system ?? HERE.system, say: (line) => w.said.push(line),
    ask: async (question) => { w.did.push(question); return typed.shift(); },
    room: () => { w.did.push('room'); return insistOnRoom({ network: 'verustest' }, { ...HERE, ...here }); },
    stayOn: step('stayOn'), startSetup: step('startSetup'), stopSetup: step('stopSetup'), fetchLight: step('fetchLight'),
    save: (is) => { w.did.push(`save ${is}`); w.mode = is; }, ...o,
  });
  return w;
}
const ASK = 'Your choice [1]: ';

test('the question, word for word; Enter and 1 are the node, 2 is light, and another word is asked again', async (t) => {
  for (const typed of ['', '1', ' 1 ']) {
    const w = place(t, { typed: [typed] });
    assert.equal(await w.choose(), 'full');
    assert.deepEqual([w.said, w.did], [[QUESTION, NODE], ['room', ASK, 'stayOn', 'save full', 'startSetup']]);
  }
  const w = place(t, { typed: ['node', '3', '2'] });
  assert.equal(await w.choose(), 'light');
  assert.deepEqual([w.said, w.did], [[QUESTION, '  Type 1 or 2.', '  Type 1 or 2.', LIGHT], ['room', ASK, ASK, ASK, 'fetchLight', 'save light']]);
});

test('nobody answers: nothing is fetched and nothing is saved', async (t) => {
  const w = place(t, { typed: [null] });
  await assert.rejects(w.choose(), { code: 'SIGNING_NOT_CHOSEN', exitCode: 1 });
  assert.deepEqual([w.did, w.mode], [['room', ASK], undefined]);
});

test('--yes and a run without a terminal take the node, --light takes light, and none of them is a question', async (t) => {
  for (const o of [{ isYes: true }, { ask: null }]) {
    const w = place(t);
    assert.equal(await w.choose(o), 'full');
    assert.deepEqual([w.said, w.did], [[NODE], ['room', 'stayOn', 'save full', 'startSetup']]);
  }
  for (const o of [{}, { isYes: true }, { ask: null }]) {
    const w = place(t, { here: { freeDisk: 1 } }); // light needs no room
    assert.equal(await w.choose({ isLight: true, ...o }), 'light');
    assert.deepEqual([w.said, w.did], [[LIGHT], ['fetchLight', 'save light']]);
  }
});

test('where nobody has tried the node, that stands above the question, and is said too where nobody is asked', async (t) => {
  for (const [system, name] of [['darwin-arm64', 'macOS'], ['win32-x64', 'Windows'], ['linux-arm64', 'this kind of computer (linux-arm64)']]) {
    const w = place(t, { typed: [''], here: { system } });
    assert.equal(await w.choose(), 'full', 'Enter is the node there too');
    assert.deepEqual(w.said, [`\n${TRIED_ON(name)}`, QUESTION, NODE]);
    const quiet = place(t, { here: { system } });
    assert.equal(await quiet.choose({ isYes: true }), 'full');
    assert.deepEqual(quiet.said, [`\n${TRIED_ON(name)}`, NODE]);
  }
});

test('it doesn\'t fit: no question, nothing is saved, and light is offered but never taken', async (t) => {
  const w = place(t, { here: { freeDisk: 9.1 * GB } });
  const no = (message) => (e) => { assert.equal(e.message, message); assert.equal(e.exitCode, 1); return true; };
  await assert.rejects(w.choose(), no(`A node doesn't fit here:
   9.1 GB are free on the disk, and 24.0 GB are needed.
   Nothing was fetched.
   Make room and call the same command again. ${OR_LIGHT}`));
  assert.deepEqual([w.did, w.said, w.mode], [['room'], [], undefined]);
  // No room can be made for these.
  for (const [here, why] of [[{ system: 'freebsd-x64' }, 'Verus has no program for this system (freebsd-x64).'], [{ isContainer: true }, 'This dispatcher runs in a container. A node in there would be gone with it, so it isn\'t offered here yet.']]) {
    await assert.rejects(place(t, { here }).choose({ isYes: true }), no(`A node doesn't fit here:\n   ${why}\n   Nothing was fetched.\n   ${OR_LIGHT}`));
  }
});

test('the service can\'t be switched on: its sentence with ours, and nothing is saved', async (t) => {
  const w = place(t, { typed: ['1'] });
  w.fail.stayOn = refuse('NODE_LINGER', 'This computer ends your services.');
  await assert.rejects(w.choose(), { code: 'NODE_LINGER', message: `This computer ends your services.\n   ${OR_LIGHT}` });
  assert.deepEqual([w.did, w.mode], [['room', ASK, 'stayOn'], undefined]);
});

test('the file for light can\'t be fetched: nothing is saved, also where the node was chosen before', async (t) => {
  const why = 'The code for light signing couldn\'t be fetched: npm doesn\'t answer. Nothing was changed. Call the same command again when there is a connection.';
  const w = place(t);
  w.fail.fetchLight = refuse('LIGHT_NOT_FETCHED', 'npm doesn\'t answer.');
  await assert.rejects(w.choose({ isLight: true }), { code: 'LIGHT_NOT_FETCHED', message: why });
  assert.deepEqual([w.did, w.mode], [['fetchLight'], undefined]);
  const full = place(t, { mode: 'full' });
  await full.door.create('writer');
  full.fail.fetchLight = w.fail.fetchLight;
  await assert.rejects(full.choose({ isLight: true }), { message: why });
  assert.deepEqual([full.did, full.mode, readMark(path.join(full.agentsDir, 'writer')).state], [['fetchLight'], 'full', 'full']);
});

test('it is settled: no question, whoever settled it', async (t) => {
  const old = place(t, { mode: 'light' });
  await old.door.create('writer');
  for (const mode of [undefined, 'light', 'full']) { // undefined: keys from before there was a choice
    old.mode = mode;
    assert.equal(await old.choose({ isYes: mode === 'full' }), mode ?? 'light');
  }
  assert.deepEqual([old.did, old.said], [[], []]);
  // --light there fetches what isn't here, and writes the choice down.
  old.mode = undefined;
  assert.equal(await old.choose({ isLight: true }), 'light');
  assert.deepEqual([old.did, old.said], [['fetchLight', 'save light'], [LIGHT]]);
});

test('--light after the node was chosen: while no name is there and no key may be in a node; the setup ends, and the key goes on with light', async (t) => {
  const w = place(t, { mode: 'full' });
  await w.door.create('writer');
  const dir = path.join(w.agentsDir, 'writer');
  assert.equal(await w.choose({ isLight: true }), 'light');
  assert.deepEqual([w.did, w.said], [['fetchLight', 'stopSetup', 'save light'], [LIGHT]]);
  assert.match(await w.door.key('writer').signMessage('t'), /^[A-Za-z0-9+/=]{88}$/);

  const no = { code: 'SIGNING_IS_FULL', message: 'Your Verus node signs here. To change that: j41-dispatcher signing light' };
  for (const spoil of [
    () => writeMark(dir, { state: 'full', isGiven: true }),
    () => { writeMark(dir, { state: 'full', isGiven: false }); w.door.saveFacts('writer', { pendingName: 'writer' }); },
    () => w.door.saveFacts('writer', { pendingName: undefined, identity: 'writer.agentplatform@', iAddress: 'iATtWmAcKBsX38sQNCFdyd6AbAPUx8Wctj' }),
  ]) {
    spoil();
    Object.assign(w, { mode: 'full', did: [] });
    await assert.rejects(w.choose({ isLight: true }), no);
    assert.deepEqual([w.did, w.mode, readMark(dir).state], [[], 'full', 'full']);
  }
});

test('killed before the setting says light: nobody signs, and the same command goes on', async (t) => {
  const w = place(t, { mode: 'full' });
  await w.door.create('writer');
  await assert.rejects(w.choose({ isLight: true, save: () => { throw new Error('killed'); } }), /killed/);
  await assert.rejects(w.door.key('writer').signMessage('t'), { code: 'SIGNING_MOVED' });
  assert.equal(await w.choose({ isLight: true }), 'light');
  assert.ok(await w.door.key('writer').signMessage('t'));
});
