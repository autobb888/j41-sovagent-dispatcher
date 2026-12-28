'use strict';
/** A command waits for this dispatcher's node (src/signer/wait.js): how long, what it says meanwhile, and when waiting is useless. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { judge } = require('../src/node/state');
const { CHAINS } = require('../src/chain-rpc');
const { waitForNode } = require('../src/signer/wait');

const NOW = Date.now();
const HASH = { isSame: true, height: 4990, theirHeight: 0, by: ['Junction41'], at: NOW };
const info = { ...CHAINS.verustest, blocks: 5000, longestchain: 5000, connections: 8, tiptime: Math.floor(NOW / 1000), VRSCversion: '1.3.0-3' };
/** What the node says, by its own words (src/node/state.js). */
const is = (f) => ({ ...judge({ network: 'verustest', isWanted: true, freeBytes: 1e12, info, compared: HASH, ...f }, NOW), isSetUp: true });
const NONE = { code: 'NODE_NOT_SET_UP', line: 'There is no Verus node here. j41-dispatcher node setup', isReady: false, isUp: false, isRed: false, isSetUp: false };
const READY = is({});
const SYNCING = is({ info: { ...info, longestchain: 6240 } });
const STARTING = is({ info: null, fault: { code: 'NODE_STARTING' } });
const GAVE_UP = is({ info: null, service: { hasGivenUp: true } });
const STOPPED = is({ info: null, isWanted: false });

const OR_LIGHT = 'Or sign without a node: the same command with --light.\n   Then our own code signs, which nobody outside has reviewed.';
const OR_SIGNING_LIGHT = OR_LIGHT.replace('the same command with --light', 'j41-dispatcher signing light');
const FIRST = '  Ctrl+C is safe while it waits: call the same command again later, and it goes on here.\n';

/**
 * `looks`: what the node says, one after the other, and the last one from then on: a state, or a function that changes something and gives one.
 * `w.setup(what)`: what the setup in the background has noted; null: there is none.
 */
function place(t, looks, { mode = 'full', mayTakeLight = true, isTTY = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wait-'));
  const runs = spawn('sleep', ['100']);
  t.after(() => { runs.kill(); fs.rmSync(root, { recursive: true, force: true }); });
  const w = { root, started: 0, looked: 0, out: '' };
  w.setup = (what) => { if (what) fs.writeFileSync(path.join(root, 'setup.json'), JSON.stringify({ owner: `${runs.pid}:${Date.now()}`, isOurs: true, ...what })); else fs.rmSync(path.join(root, 'setup.json'), { force: true }); };
  const look = async () => { const at = looks[Math.min(w.looked, looks.length - 1)]; w.looked += 1; return typeof at === 'function' ? at(w) : at; };
  w.wait = (need, o = {}) => waitForNode({
    door: { state: () => ({ mode }), mayTakeLight: () => mayTakeLight }, node: { look }, root, need, takesLight: true, everyMs: 5,
    out: { isTTY, write: (s) => { w.out += s; } }, start: async () => { w.started += 1; w.setup({}); }, ...o,
  });
  return w;
}

test('whoever signs light, or hasn\'t said it yet, waits for nothing, and the node isn\'t asked', async (t) => {
  for (const mode of ['light', null]) {
    const w = place(t, [NONE], { mode });
    await w.wait('money');
    assert.deepEqual([w.looked, w.started, w.out], [0, 0, '']);
  }
});

test('a node that can do it: at once, without a word', async (t) => {
  for (const [need, state] of [['money', READY], ['texts', READY], ['texts', SYNCING]]) {
    const w = place(t, [state]);
    await w.wait(need);
    assert.deepEqual([w.looked, w.out], [1, '']);
  }
});

test('money waits until it is ready, and not only up', async (t) => {
  const w = place(t, [STARTING, SYNCING, SYNCING, READY]);
  await w.wait('money');
  assert.equal(w.looked, 4);
  assert.equal(w.out, `${FIRST}  ⏳ Waiting for your Verus node: it is starting.\n  ⏳ Waiting for your Verus node: it catches up, 1240 blocks are missing.\n  ✓ Your Verus node is ready.\n`);
  const texts = place(t, [STARTING, SYNCING]);
  await texts.wait('texts');
  assert.equal(texts.out, `${FIRST}  ⏳ Waiting for your Verus node: it is starting.\n  ✓ Your Verus node can sign texts. Money waits until it has caught up.\n`);
});

const MB = 1e6;
const far = (step, done, total) => (w) => { w.setup({ step, done: done * MB, total: total * MB }); return NONE; };

test('how far the setup is: a line for each tenth where lines stay, and one that is written over on a terminal', async (t) => {
  const looks = [far(null, 0, 0), far('fetch', 30, 48), far('fetch', 3000, 7730), far('fetch', 3050, 7730), far('fetch', 3900, 7730), far('check', 7730, 7730), far('unpack', 100, 7730), (w) => { w.setup({ step: 'start' }); return STARTING; }, (w) => { w.setup(null); return READY; }];
  const w = place(t, looks);
  w.setup({});
  await w.wait('texts');
  assert.equal(w.started, 0, 'one runs already');
  assert.deepEqual(w.out.replace(/, about \d+ min left/g, '').split('\n').map((l) => l.replace('  ⏳ Waiting for your Verus node: ', '')), [
    FIRST.trimEnd(), 'it is being set up.', '62% of one of its files fetched.', '38% of the chain fetched.', '50% of the chain fetched.', '100% of the chain checked.', '1% of the chain unpacked.', 'it is starting.', '  ✓ Your Verus node is ready.', '',
  ]);
  const tty = place(t, looks, { isTTY: true });
  tty.setup({});
  await tty.wait('texts');
  assert.ok(tty.out.startsWith(`${FIRST}\r\x1b[K  ⏳ Waiting for your Verus node: it is being set up.\r\x1b[K`));
  assert.match(tty.out, /39% of the chain fetched, about \d+ min left\./);
  assert.ok(tty.out.endsWith('it is starting.\r\x1b[K  ✓ Your Verus node is ready.\n'));
  assert.equal(tty.out.split('\n').length, 3);
});

test('no setup runs: this command starts it, once', async (t) => {
  for (const before of [null, { fault: { code: 'NODE_ROOM', message: 'of yesterday' } }]) {
    const w = place(t, [NONE, NONE, NONE, (x) => { x.setup(null); return READY; }]);
    w.setup(before);
    await w.wait('texts');
    assert.equal(w.started, 1);
  }
  const late = place(t, [STARTING, SYNCING, READY]); // of a setup that failed once, and the node is there
  late.setup({ fault: { code: 'NODE_DISK', message: 'of yesterday' } });
  await late.wait('money', { start: async () => { late.started += 1; late.setup(null); } });
  assert.equal(late.started, 1);
});

test('the setup ends with an error: its sentence and the way that is left', async (t) => {
  const failing = (fault, o) => place(t, [NONE, NONE, (w) => { w.setup({ fault }); return NONE; }], o);
  const ends = async (w, code, message, o) => {
    await assert.rejects(w.wait('money', o), (e) => { assert.deepEqual([e.code, e.message, e.exitCode], [code, message, 1]); return true; });
    assert.equal(w.started, 1);
  };
  await ends(failing({ code: 'NODE_DOES_NOT_RUN', message: 'It doesn\'t run here.' }), 'NODE_DOES_NOT_RUN', `It doesn't run here.\n   ${OR_LIGHT}`);
  await ends(failing({ code: 'NODE_ROOM', message: 'Too small.', canMakeRoom: true }), 'NODE_ROOM', `Too small.\n   Make room and call the same command again. ${OR_LIGHT}`);
  await ends(failing({ code: 'NODE_DISK', message: 'Full.' }, { mayTakeLight: false }), 'NODE_DISK', `Full.\n   ${OR_SIGNING_LIGHT}`);
  await ends(failing({ code: 'NODE_DISK', message: 'Full.' }), 'NODE_DISK', `Full.\n   ${OR_SIGNING_LIGHT}`, { takesLight: false });
  for (const code of ['NODE_SIGNATURE', 'NODE_SIGNER_CHANGED']) await ends(failing({ code, message: 'Not signed.' }), code, 'Not signed.\n   What was fetched isn\'t used. Try again later, and tell us if it happens again.');
});

test('the setup is killed while a command waits: it says so, and where to read more', async (t) => {
  const w = place(t, [NONE, (x) => { x.setup({ owner: '999999999:1' }); return NONE; }]);
  await assert.rejects(w.wait('texts'), (e) => e.code === 'NODE_SETUP_ENDED' && e.message.includes(path.join(w.root, 'setup.log')) && /call the same command again/i.test(e.message));
  assert.equal(w.started, 1);
  // It ended just when this one looked, and well.
  const done = place(t, [NONE, (x) => { x.setup(null); return NONE; }, STARTING, READY]);
  await done.wait('texts');
});

test('waiting is useless: the node\'s own sentence, at once', async (t) => {
  for (const state of [GAVE_UP, STOPPED, is({ info: null }), is({ info: { ...info, chainid: 'x' } }), is({ compared: { ...HASH, isSame: false } }), is({ missing: ['-listen=0'] })]) {
    const w = place(t, [state]);
    await assert.rejects(w.wait('texts'), { code: state.code, message: `${state.line}\n   ${OR_LIGHT}` });
    assert.deepEqual([w.looked, w.started, w.out], [1, 0, ''], state.code);
  }
  const later = place(t, [STARTING, GAVE_UP], { isTTY: true });
  await assert.rejects(later.wait('texts'), { code: 'NODE_GAVE_UP' });
  assert.ok(later.out.endsWith('\r\x1b[K'), 'the line is taken away before the error');
});
