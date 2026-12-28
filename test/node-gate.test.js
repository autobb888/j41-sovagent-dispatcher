'use strict';
/** Where our own node signs, nothing new begins until it is ready, and its owner hears of it once (src/node-gate.js). */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createGate, whyNotNow } = require('../src/node-gate');

const READY = { code: 'NODE_READY', isReady: true, isUp: true, line: 'The node is ready.' };
const SYNCING = { code: 'NODE_SYNCING', isReady: false, isUp: true, line: 'The node catches up: 40 blocks are missing.' };
const OFF = { code: 'NODE_OFF', isReady: false, isUp: false, line: 'The node isn\'t running.' };
const MISSING = { code: 'NODE_NOT_SET_UP', isReady: false, isUp: false, line: 'There is no Verus node here.' };
const MIN = 60_000;
const NOT_YET = 'Your node isn\'t ready yet, so your sovagents take no new hires until it is. The node catches up: 40 blocks are missing.';
const IS_READY = 'Your node is ready. New hires are taken.';

/** `step(state, minutes)`: that long later the node is like that, and is looked at. Gives what was said since. */
function world({ mode = 'full', first = READY } = {}) {
  const is = { state: first, at: 1e12, said: [], events: [] };
  const note = (what) => (x) => { is.events.push(x === undefined ? what : [what, x]); };
  const gate = createGate({
    door: { state: () => ({ mode }) }, node: () => ({ state: () => is.state, look: async () => is.state }), now: () => is.at,
    say: (line) => is.said.push(line), onUp: note('up'), onReady: note('ready'), onAway: note('away'),
  });
  const step = (state, minutes = 0) => { is.state = state; is.at += minutes * MIN; gate.look(); return [is.said.splice(0), is.events.splice(0)]; };
  return { is, gate, step };
}

test('nothing new while it isn\'t ready, and in light the node is no matter', () => {
  const of = (mode, state) => whyNotNow({ door: { state: () => ({ mode }) }, node: () => ({ state: () => state }) });
  assert.equal(of('full', READY), null);
  assert.equal(of('full', SYNCING), 'Your Verus node isn\'t ready: The node catches up: 40 blocks are missing.');
  assert.match(of('full', OFF), /isn't running/);
  const never = () => { throw new Error('the node was asked'); };
  for (const mode of ['light', null]) assert.equal(whyNotNow({ door: { state: () => ({ mode }) }, node: never }), null);
});

test('it is said once at the start, and once when it is ready', () => {
  const { gate, step } = world();
  assert.deepEqual(step(SYNCING), [[NOT_YET], ['up']]);
  assert.match(gate.whyNotNow(), /40 blocks/);
  for (let i = 0; i < 4; i += 1) assert.deepEqual(step(SYNCING, 20), [[], []], 'catching up for the first time takes its time, and is no fault');
  assert.equal(gate.isAway(), false);
  assert.deepEqual(step(READY, 1), [[IS_READY], ['ready']]);
  assert.equal(gate.whyNotNow(), null);
  assert.deepEqual(step(READY, 1), [[], []]);
  assert.deepEqual(world().step(READY), [[], ['up', 'ready']], 'ready from the start: nothing to say');
});

test('away for five minutes: one message, and one line when it is back', () => {
  const { gate, step } = world();
  step(READY);
  assert.deepEqual(step(OFF, 1), [[], []], 'a short one is only in the log of the node');
  assert.match(gate.whyNotNow(), /isn't running/, 'no new hires from the first moment');
  assert.deepEqual(step(OFF, 4), [[], []]);
  assert.equal(gate.isAway(), false);
  const [said, [[what, message]]] = step(OFF, 1);
  assert.deepEqual([said, what, gate.isAway()], [[], 'away', true]);
  assert.match(message, /away for 5 minutes.*isn't running.*no new hires.*refunds wait.*turning that off needs a signature/);
  assert.deepEqual(step(OFF, 60), [[], []]);
  assert.deepEqual(step(SYNCING, 1), [[], ['up']]);
  assert.deepEqual(step(READY, 1), [[IS_READY], ['ready']]);
  assert.equal(gate.isAway(), false);
  // Up, but not good for money: the same, only that it still signs texts.
  step(SYNCING, 1);
  const [, [[, again]]] = step(SYNCING, 5);
  assert.match(again, /isn't ready for 5 minutes now.*40 blocks/);
  assert.doesNotMatch(again, /needs a signature/);
  // A short one that nobody heard of has no end that is said.
  step(READY, 1);
  step(OFF, 1);
  assert.deepEqual(step(READY, 1), [[], ['up', 'ready']]);
});

test('off from the start is no first catching up', () => {
  const { step } = world();
  assert.equal(step(OFF)[0].length, 1);
  assert.equal(step(OFF, 5)[1][0][0], 'away');
  const fresh = world();
  assert.match(fresh.step(MISSING)[0][0], /There is no Verus node here/);
  assert.deepEqual(fresh.step(MISSING, 30), [[], []], 'its setup may go on in the background for half an hour');
});

test('in light nobody hears of it', () => {
  const { gate, step } = world({ mode: 'light' });
  for (const state of [OFF, SYNCING, OFF]) assert.deepEqual(step(state, 10), [[], []]);
  assert.deepEqual([gate.isAway(), gate.whyNotNow()], [false, null]);
});

test('a start waits until it signs texts, and not longer than it may', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pass = async (ms) => { for (let i = 0; i < ms / 1000; i += 1) { t.mock.timers.tick(1000); await new Promise(setImmediate); } };
  const wait = async (w, ms) => { let isOver = false; const p = w.gate.untilUp(ms).then(() => { isOver = true; }); await new Promise(setImmediate); return { p, isOver: () => isOver }; };
  const off = world({ first: OFF });
  const first = await wait(off, 30_000);
  await pass(25_000);
  assert.equal(first.isOver(), false);
  await pass(6000);
  assert.equal(first.isOver(), true);
  const comes = world({ first: OFF });
  const second = await wait(comes, 30_000);
  comes.is.state = SYNCING;
  await pass(3000);
  assert.equal(second.isOver(), true, 'it is up');
  for (const w of [world({ first: OFF, mode: 'light' }), world(), world({ first: MISSING })]) assert.equal((await wait(w, 30_000)).isOver(), true);
});
