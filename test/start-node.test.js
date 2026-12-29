'use strict';
/** The real `start` where our own Verus node signs: with one that comes late, one that goes away, and one that is away at the stop. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { runStart } = require('./helpers/dispatcher-harness');

const READY = { code: 'NODE_READY', isReady: true, isUp: true, isRed: false, warnings: [], line: 'The node is ready.' };
const SYNCING = { ...READY, code: 'NODE_SYNCING', isReady: false, line: 'It catches up: 40 blocks are missing.' };
const OFF = { ...SYNCING, code: 'NODE_OFF', isUp: false, line: 'It isn\'t running.' };
const NOT_YET = /^Your node isn't ready yet, so your sovagents take no new hires until it is\./;
const IS_READY = 'Your node is ready. New hires are taken.';

const later = async (turns = 60) => { for (let i = 0; i < turns; i += 1) await new Promise((go) => { setImmediate(go); }); };

/** A fleet whose keys are with the node, and the node. `signs(needs)` is what a signature asks first. */
function world({ first = READY, agents = 2, chainStatus = 'active' } = {}) {
  const w = { state: first, watchers: [] };
  w.node = { state: () => w.state, look: async () => w.state, watch: (after) => { w.watchers.push(after); after(w.state); return () => {}; }, call: async () => { throw new Error('not asked here'); } };
  const away = () => Object.assign(new Error('Your Verus node doesn\'t answer. Nothing was signed.'), { code: 'NODE_OFF', isSignerAway: true });
  w.scenario = {
    agents: Array.from({ length: agents }, (_, i) => ({
      id: `agent-${i + 1}`, identity: `agent${i + 1}@`, iAddress: `iAgent${i + 1}`, chainStatus, platformStatus: 'inactive',
      files: { 'signing.json': { state: 'full', isGiven: true } },
    })),
    configLines: ['', '[signing]', 'mode = "full"'],
    shutdownMarker: { at: '2026-12-11T11:00:00.000Z', agents: Array.from({ length: agents }, (_, i) => `agent-${i + 1}`), txids: {} },
    node: w.node,
    sdk: { signs: async (needs) => { if (needs === 'money' ? !w.state.isReady : !w.state.isUp) throw away(); } },
  };
  /** The node is like that from now on, and that long passes. */
  w.is = async (r, state, ms = 0) => {
    w.state = state;
    for (let left = ms; left >= 0; left -= 30_000) {
      r.clock.advance(Math.min(left, 30_000));
      for (const after of w.watchers) after(state);
      await later();
    }
  };
  return w;
}

async function started(t, w, more = {}) {
  const r = await runStart({ ...w.scenario, ...more });
  t.after(() => r.teardown());
  if (r.startError) throw r.startError;
  assert.deepEqual([r.timedOut, r.exits], [false, []], r.output.slice(-20).join('\n'));
  r.lines = (is) => r.said().filter((line) => (is instanceof RegExp ? is.test(line) : line.includes(is)));
  r.stop = async () => { try { await process.listeners('SIGTERM').at(-1)(); } catch { /* its end */ } };
  return r;
}

test('ready from the start: nothing waits', async (t) => {
  const w = world();
  const r = await started(t, w);
  assert.equal(r.lines('Signing: your own Verus node. The node is ready.').length, 1);
  assert.deepEqual([r.state.nodeGate.whyNotNow(), r.health().nodeWaits], [null, null]);
  assert.deepEqual(r.chain.hireable(), ['agent-1', 'agent-2']);
  assert.deepEqual([r.lines(NOT_YET), r.lines(IS_READY)], [[], []]);
});

test('it comes while the start waits for it: that is a start like any other', async (t) => {
  const w = world({ first: OFF });
  let looks = 0;
  w.node.look = async () => { looks += 1; if (looks === 5) w.state = READY; return w.state; };
  const r = await started(t, w);
  assert.deepEqual(r.chain.hireable(), ['agent-1', 'agent-2']);
  assert.deepEqual(r.lines(/failed|skipped \(Your Verus node/), []);
});

test('it is off at the start: that waits 30 seconds, comes up without it, and goes on by itself once it is there', async (t) => {
  const w = world({ first: OFF });
  const r = await started(t, w);
  assert.equal(r.lines(NOT_YET).length, 1);
  assert.match(r.state.nodeGate.whyNotNow(), /It isn't running/);
  assert.equal(r.sdk.count('activate'), 0);
  assert.deepEqual(r.shutdownMarker()?.agents, ['agent-1', 'agent-2'], 'a start after this one still has to turn them on');
  assert.equal(r.lines(/^\[WS\] agent-\d: skipped/).length, 2);

  await w.is(r, SYNCING);
  assert.deepEqual(r.chain.hireable(), ['agent-1', 'agent-2'], 'that needs a text only');
  assert.equal(r.shutdownMarker(), null);
  assert.equal(r.sideEffects.filter((e) => e.call === 'chat.new').length, 2, 'they hear of new hires again');
  assert.match(r.state.nodeGate.whyNotNow(), /40 blocks/);

  await w.is(r, READY, 60_000);
  assert.equal(r.lines(IS_READY).length, 1);
  assert.equal(r.state.nodeGate.whyNotNow(), null);
  assert.deepEqual([r.lines(NOT_YET).length, [...r.sdk.byAgent('activate').values()]], [1, [1, 1]]);
});

test('a write on the chain that the start couldn\'t do is done once the node is ready, and not before', async (t) => {
  const w = world({ first: SYNCING, agents: 1, chainStatus: 'inactive' });
  const r = await started(t, w);
  assert.deepEqual([r.chain.hireable(), r.lines(/agent-1: that is tried again once your node is ready/).length], [[], 1]);
  await w.is(r, SYNCING, 5 * 60_000);
  assert.equal(r.sdk.count('setOnChainStatus'), 1);
  await w.is(r, READY);
  assert.deepEqual([r.sdk.count('setOnChainStatus'), r.state._agentErrors.get('agent-1')], [2, undefined]);
  assert.equal(r.lines(/repaired on-chain/).length, 1);
});

test('one whose owner turned it off meanwhile stays off', async (t) => {
  const w = world({ first: OFF });
  const r = await started(t, w);
  const fs = require('node:fs');
  fs.writeFileSync(`${r.home}/.j41/dispatcher/agents/agent-1/availability-off.json`, JSON.stringify({ since: '2026-12-28T10:00:00.000Z' }));
  await w.is(r, READY);
  assert.deepEqual(r.chain.hireable(), ['agent-2']);
});

test('away for five minutes: red, and one message. Back: one line', async (t) => {
  const w = world();
  const r = await started(t, w);
  const events = [];
  const { emitEvent } = r.state;
  r.state.emitEvent = (type, data) => { events.push([type, data]); return emitEvent(type, data); };
  const of = (type) => events.filter(([is]) => is === type);
  const isRed = () => require('../src/lists/running').createRunning({ state: r.state }).node().isRed;
  await w.is(r, OFF, 4 * 60_000);
  assert.deepEqual([of('node.away').length, r.health().status], [0, 'ok']);
  assert.equal(isRed(), false);
  assert.match(r.health().nodeWaits, /It isn't running/);
  await w.is(r, OFF, 90_000);
  assert.deepEqual([r.health().status, isRed()], ['degraded', true]);
  await w.is(r, OFF, 20 * 60_000);
  assert.equal(of('node.away').length, 1);
  assert.match(of('node.away')[0][1].message, /away for 5 minutes.*turning that off needs a signature/);
  assert.equal(r.lines(/^⛔ Your Verus node has been away/).length, 1);
  let isTold = 0;
  assert.equal(typeof r.state.sealedHires.nodeIsBack, 'function');
  r.state.sealedHires.nodeIsBack = () => { isTold += 1; };
  await w.is(r, READY, 60_000);
  assert.equal(isTold, 1, 'orders and hires that waited for it go on at once');
  assert.deepEqual([of('node.back').length, r.lines(IS_READY).length, r.health().status], [1, 1, 'ok']);
});

test('a stop while the node is away asks once, says that buyers still see them as open, and ends', async (t) => {
  const w = world({ agents: 3 });
  const r = await started(t, w);
  w.state = OFF;
  let asked = 0;
  r.state.agentSessions.clear();
  for (const a of r.state.agents) a.key = { signMessage: async () => { asked += 1; } };
  const before = r.sdk.count('authenticate');
  const from = r.clock.now();
  await r.stop();
  await later();
  assert.equal(asked, 0);
  assert.equal(r.sdk.count('setAgentStatus'), 0);
  assert.equal(r.lines(/agent-1: failed to mark offline .*Buyers still see it as open/).length, 1, r.said().slice(-20).join('\n'));
  assert.equal(r.lines(/agent-[23]: not marked offline either/).length, 2);
  assert.equal(r.sdk.count('authenticate'), before);
  assert.ok(r.clock.now() - from <= 30_000);
  assert.equal(r.exits[0], 0);
});
