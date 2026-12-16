'use strict';
// W3 fix round 3: what a content call counts as, in the hour's report to Junction41 and in the review's measure. A call
// counts once, by how it ended. Through cli.js's own client and the vendored SDK (test/helpers/wired-buyer.js), against the
// real seller engine, or one that lies (w.tamperMsg).
const nodeTest = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-call-counts-'));
process.env.HOME = TEST_HOME;
process.env.NODE_ENV = 'test';
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const SP = require('../src/spend-policy');
const { createOwnCalls } = require('../src/contract-own-calls');
const { OUTCOME_OF, requestMessages } = require('../src/access-contract-serve');
const { countUnits } = require('@junction41/sovagent-sdk/dist/contracts/units.js');
const { E } = require('./helpers/j41-rules');
const { wiredActive, chat } = require('./helpers/wired-buyer');
const { UPSTREAM_TEXT } = require('./helpers/buyer-world');

const test = (name, fn) => nodeTest(name, { timeout: 30_000 }, fn);
nodeTest.beforeEach(() => SP._resetDispatcherRateLimit(false));
const tick = () => new Promise((r) => setTimeout(r, 5));
async function until(fn, what, ms = 8000) {
  for (const t0 = Date.now(); ;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`); await tick(); }
}

/** An active contract at the top of an hour, so the hour's count does not start again within a test's minutes. */
async function active(t, opts = {}, over = {}) {
  const w = await wiredActive(t, opts, over);
  w.clock += 3600 - (w.clock % 3600);
  return w;
}
const sellerRec = (w, fn) => w.w.store.update(w.localId, fn);
/** Both counts: [calls, failed]. They are of the same calls, so one that differs fails every test that asks. */
function counts(w) {
  const { measure: m, hour: h } = w.L();
  const of = [m ? m.calls : 0, m ? m.errors + m.timeouts : 0];
  assert.deepEqual(h ? [h.calls, h.failed] : [0, 0], of, 'the hour\'s count and the review\'s measure are of the same calls');
  return of;
}
/** What the buyer tells Junction41 once the hour is over: nothing, or what it counted. */
async function reported(w) {
  w.clock += 3600;
  await w.engine.fileNotServed(w.localId);
  return w.notServed.map((x) => /Failed:\d+\|Total:\d+/.exec(x.body.text)[0]);
}
const said = async (w) => { const r = await w.call(); return r.refused || r.status; };
/**
 * A seller that refuses every call, with the words of `next()` ([status, reason]; null: its own contract_suspended). Returns
 * the undo.
 */
function liar(w, next) {
  sellerRec(w, (r) => { r.state = 'suspended'; });
  let last = null;
  w.tamperMsg = (m) => {
    if (m.reason !== 'contract_suspended') { last = null; return null; }
    last = next();
    if (!last) return null;
    const [status, reason] = last;
    return { reqId: m.reqId, ...(m.kc ? { kc: m.kc } : {}), status, reason, ...(reason === 'replay' ? { resync: { floor: 0 } } : {}) };
  };
  w.tamperOutcome = (o) => (last ? (last[1] === 'checkpoint_required' ? last[1] : OUTCOME_OF(last[0])) : o);
  return () => { w.tamperMsg = null; w.tamperOutcome = null; sellerRec(w, (r) => { r.state = 'active'; }); };
}
const always = (w, status, reason) => liar(w, () => [status, reason]);
/** The contract's own limits, on the side(s) named: the buyer's record holds the terms it agreed. */
function fairUse(w, limits, sides = ['buyer', 'seller']) {
  const set = (r) => { r.terms = { ...r.terms, fairUse: { rps: 1000, concurrent: 64, dailyUnits: null, ...limits } }; };
  if (sides.includes('buyer')) w.store.update(w.localId, set);
  if (sides.includes('seller')) sellerRec(w, set);
}
/** Every answer of the model's waits until its turn (go(n) lets the first n through). */
function slowModel(w) {
  const real = w.upstream;
  const waiting = [];
  w.upstream = async (c) => { await new Promise((r) => waiting.push(r)); return real(c); };
  return { at: (n) => until(() => waiting.length >= n, `${n} calls at the model`), go: () => { w.upstream = real; for (const r of waiting.splice(0)) r(); } };
}
function unspend() {
  const h = SP.loadSendHistory();
  for (const r of h.global || []) r.timestamp -= 60_000;
  for (const l of Object.values(h.perJob || {})) for (const r of l) r.timestamp -= 60_000;
  SP.saveSendHistory(h);
}

// ── 1. A call counts once, by how it ended ──

test('1: a seller that serves nothing is reported, whatever it says before it says so', async (t) => {
  const w = await active(t);
  await w.call();
  const words = [[400, 'key_confirm'], [409, 'replay'], [409, 'checkpoint_required'], [503, 'upstream_unavailable']];
  let k = 0;
  liar(w, () => words[k++ % 4]);
  for (let i = 0; i < 20; i += 1) assert.equal(await said(w), 'upstream_unavailable');
  assert.equal(k, 80, 'each call was sent four times');
  assert.deepEqual(counts(w), [21, 20]);
  assert.deepEqual(await reported(w), ['Failed:20|Total:21']);
});

test('1: a call that goes on past key_confirm, replay and checkpoint_required to its answer is one call, served', async (t) => {
  const w = await active(t);
  await w.call();
  const words = [[400, 'key_confirm'], [409, 'replay'], [409, 'checkpoint_required']];
  let k = 0;
  let undo = null;
  undo = liar(w, () => {
    const x = words[k++];
    if (k === 3) setImmediate(undo); // from here the seller serves
    return x;
  });
  assert.equal(await said(w), 200);
  assert.deepEqual([k, counts(w), w.L().excusedS || 0], [3, [2, 0], 0], 'nothing of the two hours was used');
});

test('1: a call that ends on one of them, or on a 400, uses the two hours; then it is a failed call, across a restart', async (t) => {
  for (const [status, reason] of [[400, 'key_confirm'], [409, 'replay'], [409, 'checkpoint_required'], [400, 'bad_frame'], [400, 'incomplete_request'], [400, 'what_is_this']]) {
    const w = await active(t);
    await w.call();
    always(w, status, reason);
    assert.equal(await said(w), reason);
    assert.deepEqual(counts(w), [1, 0], reason);
    w.clock += 7197;
    assert.equal(await said(w), reason);
    assert.equal(w.L().measure.calls, 1, reason);
    w.restart();
    w.engine.start();
    w.clock += 3;
    for (let i = 1; i <= 2; i += 1) {
      assert.equal(await said(w), reason);
      assert.deepEqual([w.L().measure.calls, w.L().measure.errors, w.L().hour.failed], [1 + i, i, i], reason);
    }
  }
});

test('1: one that cannot be put right, so that the call is not sent again, ends the call the same way', async (t) => {
  const w = await active(t);
  await w.call();
  let sent = 0;
  sellerRec(w, (r) => { r.state = 'suspended'; });
  w.tamperMsg = (m) => { if (m.reason !== 'contract_suspended') return null; sent += 1; return { reqId: m.reqId, status: 409, reason: 'replay' }; };
  w.tamperOutcome = () => OUTCOME_OF(409);
  assert.equal(await said(w), 'replay');
  assert.deepEqual([sent, counts(w)], [1, [1, 0]]);
  assert.ok(w.L().excusedS > 0);
  w.clock += 7200;
  assert.equal(await said(w), 'replay');
  assert.deepEqual([sent, w.L().measure.calls, w.L().measure.errors, w.L().hour.failed], [2, 2, 1, 1]);
});

test('1: what puts a call right can fail too: the call is one failed call', async (t) => {
  const w = await active(t);
  await w.call();
  let sent = 0;
  liar(w, () => [409, 'replay']);
  w.server.rules.relay = () => { sent += 1; return sent === 2 ? E(502, 'SELLER_UNREACHABLE') : null; }; // the resync
  await assert.rejects(w.call(), (e) => e.code === 'SELLER_UNREACHABLE');
  assert.deepEqual(counts(w), [2, 1]);
});

test('1: a call stopped on its way because the buyer paused meanwhile is in neither count', async (t) => {
  const w = await active(t);
  await w.call();
  liar(w, () => { w.store.update(w.localId, (r) => { r.paused = { reason: 'owner', at: w.clock }; }); return [400, 'key_confirm']; });
  await assert.rejects(w.call(), (e) => e.code === 'contract_paused');
  assert.deepEqual(counts(w), [1, 0]);
});

test('1: a call that a due checkpoint stops is a failed call: a seller that is down is not one that was not called', async (t) => {
  const w = await active(t);
  await w.call();
  w.clock += 600;
  w.server.rules.relay = () => E(502, 'SELLER_UNREACHABLE');
  await assert.rejects(w.call(), (e) => e.code === 'SELLER_UNREACHABLE');
  assert.deepEqual(counts(w), [2, 1]);
  w.server.rules.relay = () => E(409, 'CONTRACT_NOT_ACTIVE'); // Junction41's own word is not the seller's
  await assert.rejects(w.call());
  assert.deepEqual(counts(w), [2, 1]);
});

test('1: a stream dropped before a word of the seller\'s is a failed call', async (t) => {
  const w = await active(t);
  await w.call();
  w.dropMsg = () => true;
  w.tamperOutcome = () => 'error'; // what Junction41's relay says then
  assert.equal((await w.call()).status, null);
  assert.deepEqual(counts(w), [2, 1]);
});

test('1: an answer with no receipt is a failed call', async (t) => {
  const w = await active(t);
  await w.call();
  w.dropMsg = (m) => m.receipt !== undefined;
  assert.equal((await w.call()).status, 200);
  assert.deepEqual(counts(w), [2, 1]);
});

test('1: a stream the harness gives up on is in both counts as what it had been answered', async (t) => {
  for (const [status, failed] of [[200, 0], [500, 1]]) {
    const w = await active(t);
    w.upstream = async () => ({ status, headers: { 'content-type': 'text/event-stream' }, body: (async function* () { yield Buffer.from('data: {}\n\n'); }()) });
    const it = (await w.engine.contractCall(w.localId, chat(), { stream: true, head: true }))[Symbol.asyncIterator]();
    assert.equal((await it.next()).value.status, status);
    await it.return();
    assert.deepEqual(counts(w), [1, failed], String(status));
  }
});

// ── 2. Just after the buyer's own resume or top-up ──

/** The seller's webhooks are late; returns what delivers them. */
function lateSeller(w) {
  const real = w.w.engine.onContractEvent;
  const q = [];
  w.w.engine.onContractEvent = async (type, id) => { q.push([type, id]); return { ok: true }; };
  return async () => { w.w.engine.onContractEvent = real; for (const [type, id] of q) await real.call(w.w.engine, type, id); };
}
/** The contract sleeps on both sides and wakes at Junction41 and at the buyer; the seller has not heard. Returns hear(). */
const WOKEN = {
  contract_paused: async (w) => {
    await w.engine.pauseContract(w.localId, 'canary');
    assert.equal(w.w.store.get(w.localId).state, 'paused');
    const hear = lateSeller(w);
    await w.engine.pauseResolution(w.localId, 'resume');
    return hear;
  },
  contract_suspended: async (w) => {
    w.w.records.set(w.id, { ...w.w.records.get(w.id), state: 'suspended' });
    await w.w.engine.onContractEvent('contract.suspended', w.id);
    await w.engine.onContractEvent('contract.suspended', w.id);
    const hear = lateSeller(w);
    // Junction41 makes a contract suspended for credit active again as it credits the top-up.
    const report = w.client.reportContractPayment;
    w.client.reportContractPayment = async (id, b) => { await report(id, b); w.w.records.set(id, { ...w.w.records.get(id), state: 'active' }); return { ...w.w.records.get(id) }; };
    unspend();
    await w.engine.topUp(w.localId, '1');
    return async () => { await hear(); await w.w.engine.onContractEvent('contract.active', w.id); };
  },
};
/** The seller never learns of it: it says so to every call (onNotActive would have it read the contract again). */
const deaf = (w) => { const real = w.w.client.getContract; w.w.client.getContract = async () => { throw E(503, 'DOWN'); }; return () => { w.w.client.getContract = real; }; };

for (const word of Object.keys(WOKEN)) {
  test(`2: ${word} between the buyer's own change and the seller's news of it is not a failed call`, async (t) => {
    const w = await active(t);
    const hear = await WOKEN[word](w);
    assert.deepEqual([w.rec().state, w.w.store.get(w.localId).state], ['active', word.slice(9)]);
    assert.deepEqual(await Promise.all([said(w), said(w)]), [word, word]);
    await hear();
    for (let i = 0; i < 3; i += 1) assert.equal(await said(w), 200);
    assert.deepEqual(counts(w), [3, 0]);
    assert.deepEqual(await reported(w), []);
  });

  test(`2: a seller that goes on saying ${word} a minute later fails its calls, also after a restart`, async (t) => {
    const w = await active(t);
    await WOKEN[word](w);
    sellerRec(w, (r) => { r.state = word.slice(9); });
    const asked = () => w.server.hits.filter((h) => h === `GET /v1/contracts/${w.id}`).length;
    always(w, 409, word);
    w.restart();
    w.clock += 59;
    const before = asked();
    assert.equal(await said(w), word);
    assert.deepEqual([counts(w), asked() - before], [[0, 0], 0], 'and Junction41 is not asked: it has just said so');
    w.clock += 1;
    for (let i = 1; i <= 3; i += 1) { assert.equal(await said(w), word); assert.deepEqual(counts(w), [i, i]); }
  });

  test(`2: ${word} after the buyer's own change is out of the same two hours: once they are used, it is a failed call`, async (t) => {
    const w = await active(t);
    await WOKEN[word](w);
    w.store.update(w.localId, (r) => { r.ledger = { ...r.ledger, excusedS: 7200 }; });
    always(w, 409, word);
    assert.equal(await said(w), word);
    assert.deepEqual(counts(w), [1, 1]);
  });
}

test('2: a contract that has just begun, or is read active once more, has not just woken', async (t) => {
  for (const word of Object.keys(WOKEN)) {
    const w = await wiredActive(t); // its first minute
    await w.engine.onContractEvent('contract.active', w.id);
    always(w, 409, word);
    for (let i = 1; i <= 2; i += 1) { assert.equal(await said(w), word); assert.deepEqual(counts(w), [i, i], word); }
  }
});

test('2: another word of the contract\'s state is not what the seller may not have heard', async (t) => {
  const w = await active(t);
  await WOKEN.contract_paused(w);
  always(w, 409, 'contract_ended');
  assert.equal(await said(w), 'contract_ended');
  assert.deepEqual(counts(w), [1, 1]);
});

// ── 3. The contract's own limits ──

test('3: calls over the contract\'s own concurrency are refused for what the buyer did', async (t) => {
  const w = await active(t);
  fairUse(w, { concurrent: 2 });
  const model = slowModel(w);
  const held = [said(w), said(w)];
  await model.at(2);
  // A harness that keeps trying: each refusal is judged once the calls that were out beside it have ended.
  for (let i = 0; i < 5; i += 1) assert.deepEqual(await Promise.all([said(w), said(w)]), ['concurrency', 'concurrency']);
  model.go();
  assert.deepEqual(await Promise.all(held), [200, 200]);
  await tick();
  assert.deepEqual(counts(w), [2, 0]);
  assert.deepEqual(await reported(w), []);
});

test('3: a seller that says concurrency to a call it has room for fails it', async (t) => {
  const w = await active(t);
  fairUse(w, { concurrent: 2 });
  assert.equal(await said(w), 200);
  const undo = always(w, 429, 'concurrency');
  assert.equal(await said(w), 'concurrency');
  await tick();
  assert.deepEqual(counts(w), [2, 1], 'one call out');
  undo();
  const model = slowModel(w);
  const held = said(w);
  await model.at(1);
  always(w, 429, 'concurrency');
  assert.equal(await said(w), 'concurrency');
  model.go();
  w.tamperMsg = null;
  w.tamperOutcome = null;
  assert.equal(await held, 200);
  await tick();
  assert.deepEqual(counts(w), [4, 2], 'two calls out, as many as it agreed to');
});

test('3: a seller that says concurrency to every call of a harness that is over the limit holds none of them: all failed', async (t) => {
  const w = await active(t);
  fairUse(w, { concurrent: 2 });
  always(w, 429, 'concurrency');
  assert.deepEqual(await Promise.all(Array.from({ length: 6 }, () => said(w))), Array(6).fill('concurrency'));
  await tick();
  assert.deepEqual(counts(w), [6, 6]);
  assert.deepEqual(await reported(w), ['Failed:6|Total:6']);
});

test('3: a seller that keeps to other limits than the buyer agreed to fails what it refuses for them', async (t) => {
  const w = await active(t);
  fairUse(w, { concurrent: 2, rps: 2 }, ['seller']);
  for (let i = 0; i < 4; i += 1) await w.call();
  await tick();
  assert.deepEqual(counts(w), [4, 2]);
});

test('3: calls over the contract\'s own rate are refused for what the buyer did', async (t) => {
  const w = await active(t);
  fairUse(w, { rps: 2 });
  w.ms = 1_000_000;
  const got = [];
  for (let i = 0; i < 6; i += 1) { got.push(await said(w)); w.ms += 100; }
  assert.deepEqual(got, [200, 200, 'rps', 'rps', 'rps', 'rps']);
  await tick();
  assert.deepEqual(counts(w), [2, 0]);
  // All at once, the two that were taken still out when the others are refused.
  const u = await active(t);
  fairUse(u, { rps: 2 });
  u.ms = 1_000_000;
  const model = slowModel(u);
  const all = Promise.all(Array.from({ length: 5 }, () => said(u)));
  await model.at(2);
  model.go();
  assert.deepEqual((await all).sort(), [200, 200, 'rps', 'rps', 'rps']);
  await tick();
  assert.deepEqual(counts(u), [2, 0]);
});

test('3: the rate is that of the calls as they go out, not as they wait for a new sign-in', async (t) => {
  const w = await active(t);
  fairUse(w, { rps: 2 });
  const signedIn = w.state.agentSessions.get('agent-b').agent;
  let open;
  w.state._testAgentSession = new Promise((r) => { open = r; });
  const first = said(w);
  await new Promise((r) => setTimeout(r, 1700));
  open(signedIn);
  w.state._testAgentSession = null;
  assert.deepEqual((await Promise.all([first, said(w), said(w)])).sort(), [200, 200, 'rps']);
  await tick();
  assert.deepEqual(counts(w), [2, 0]);
});

test('3: a seller that says rps to a call under the rate fails it, and so it does to every call of a harness over the rate', async (t) => {
  const w = await active(t);
  fairUse(w, { rps: 2 });
  w.ms = 1_000_000;
  assert.deepEqual([await said(w), await said(w)], [200, 200]);
  w.ms += 1600; // the last second has none, with what the network may add
  const undo = always(w, 429, 'rps');
  assert.equal(await said(w), 'rps');
  await tick();
  assert.deepEqual(counts(w), [3, 1]);
  undo();
  w.clock += 5;
  assert.equal(await said(w), 200);
  always(w, 429, 'rps');
  assert.equal(await said(w), 'rps');
  await tick();
  assert.deepEqual(counts(w), [5, 2], 'one call in that second, and two are agreed');
  w.ms += 60_000;
  for (let i = 0; i < 20; i += 1) { await said(w); w.ms += 10; }
  await Promise.all(Array.from({ length: 10 }, () => said(w)));
  await tick();
  assert.deepEqual(counts(w), [35, 32]);
});

/** Own calls by hand: at(ms) sets the clock, up() sends one, judge(call, reason) asks as it lands. */
function ownCallsAt() {
  let ms = 1_000_000;
  const own = createOwnCalls({ nowMs: () => ms });
  return {
    wait(n) { ms += n; },
    up: () => own.takeOff('n', () => 1n),
    down: (call, took) => own.land('n', call, took),
    judge(call, reason, limits) { own.land('n', call, false); return own.overLimit('n', call, reason, { rps: 99, concurrent: 99, ...limits }); },
  };
}
const open = Symbol('not judged yet');
const soon = (p) => Promise.race([p, new Promise((r) => setImmediate(() => r(open)))]);

test('3: concurrency is judged by the calls out beside it at one time, those that went out later too, once they were taken', async () => {
  const c = ownCallsAt();
  const [first, b, d] = [c.up(), c.up(), c.up()];
  const judged = c.judge(first, 'concurrency', { concurrent: 2 });
  assert.equal(await soon(judged), open);
  c.down(b, true);
  assert.equal(await soon(judged), open, 'one of two');
  c.down(d, true);
  assert.equal(await soon(judged), true, 'exactly as many as the limit');
  // One after another, never two at a time: the limit was not reached, however many there were.
  const e = ownCallsAt();
  const slow = e.up();
  for (let i = 0; i < 5; i += 1) e.down(e.up(), true);
  assert.equal(await soon(e.judge(slow, 'concurrency', { concurrent: 2 })), false);
});

test('3: rps is judged by the calls that went out within the second, also those still out', async () => {
  const c = ownCallsAt();
  const near = [c.up(), c.up()];
  const late = c.up();
  const judged = c.judge(late, 'rps', { rps: 2 });
  assert.equal(await soon(judged), open);
  c.down(near[0], true);
  c.down(near[1], true);
  assert.equal(await soon(judged), true);
  // Out since long before: not of this second.
  const e = ownCallsAt();
  e.up(); e.up(); e.wait(5000);
  assert.equal(await soon(e.judge(e.up(), 'rps', { rps: 2 })), false);
});

test('3: the units left of the day are judged by the queries still out, once they were taken', async () => {
  const c = ownCallsAt();
  const [a, b] = [c.up(), c.up()];
  const judged = c.judge(c.up(), 'daily_cap', { day: 2 });
  c.down(a, true);
  assert.equal(await soon(judged), open);
  c.down(b, true);
  assert.equal(await soon(judged), true);
  // One that has ended is in the day's units already.
  const e = ownCallsAt();
  const late = e.up();
  e.down(e.up(), true);
  assert.equal(await soon(e.judge(late, 'daily_cap', { day: 1 })), false);
});

test('3: a call that Junction41\'s relay refuses for the buyer\'s rate says nothing of the seller', async (t) => {
  const w = await active(t);
  await w.call();
  w.server.rules.relay = () => E(429, 'RATE_LIMITED');
  await assert.rejects(w.call(), (e) => e.code === 'RATE_LIMITED');
  assert.deepEqual(counts(w), [1, 0]);
  w.server.rules.relay = () => E(429, 'SELLER_BUSY');
  await assert.rejects(w.call(), (e) => e.code === 'SELLER_BUSY');
  assert.deepEqual(counts(w), [2, 1], 'the seller has too many calls open: that is its own');
});

test('Junction41\'s own relay being down says nothing of the seller; a seller it cannot reach does', async (t) => {
  const w = await active(t);
  await w.call();
  for (const code of ['RELAY_NOT_READY', 'RELAY_UNAVAILABLE']) {
    w.server.rules.relay = () => E(503, code);
    await assert.rejects(w.call(), (e) => e.code === code);
    assert.deepEqual(counts(w), [1, 0], code);
  }
  w.server.rules.relay = () => E(502, 'SELLER_UNREACHABLE');
  await assert.rejects(w.call(), (e) => e.code === 'SELLER_UNREACHABLE');
  assert.deepEqual(counts(w), [2, 1]);
});

test('a 5xx with no code of Junction41\'s, from what stands in front of it, is out of the two hours; past them it counts', async (t) => {
  const w = await active(t);
  const bare = (e) => e.code === 'HTTP_ERROR' && e.statusCode >= 500;
  for (let i = 0; i < 60; i += 1) {
    const down = i >= 20 && i < 36;
    w.server.rules.relay = down ? () => E(i % 2 ? 502 : 530, undefined, 'Bad gateway') : null;
    if (down) await assert.rejects(w.call(), bare); else assert.equal(await said(w), 200);
    if (i < 59) w.clock += 60;
  }
  assert.deepEqual(counts(w), [44, 0]);
  assert.deepEqual(await reported(w), []);
  // It may hide a seller that cannot be reached, so it is not excused for ever.
  w.server.rules.relay = () => E(502, undefined, 'Bad gateway');
  for (let i = 0; i < 180; i += 1) { w.clock += 60; await assert.rejects(w.call(), bare); }
  assert.ok(w.L().measure.errors >= 60, `${w.L().measure.errors} of 180`);
});

/** The units of one call(): what chat() says and what the model answers. */
const ONE = countUnits('j41-utf8-4', requestMessages(chat().body), UPSTREAM_TEXT);
const one = ONE.unitsIn + ONE.unitsOut;

test('3: a pass whose units of the day are used up is refused for what the buyer did, also after a kill; the next day it is not', async (t) => {
  const w = await active(t, {}, { mode: 'pass', budget: '10' });
  fairUse(w, { dailyUnits: 2 * one });
  w.clock += 86_400 - (w.clock % 86_400) + 43_200; // noon
  await w.call();
  assert.equal(w.L().own.units, one);
  // What the day before used counts for nothing: a new day begins at 0, at midnight (UTC).
  w.clock += 43_200;
  assert.equal(await said(w), 200);
  assert.equal(await said(w), 200);
  for (let i = 0; i < 5; i += 1) assert.equal(await said(w), 'daily_cap');
  assert.deepEqual(w.L().measure.calls, 3);
  w.kill();
  w.engine.start();
  for (let i = 0; i < 5; i += 1) { w.clock += 3600; assert.equal(await said(w), 'daily_cap'); }
  assert.deepEqual([w.L().measure.calls, w.L().measure.errors], [3, 0]);
  always(w, 429, 'daily_cap');
  w.clock += 86_400 - (w.clock % 86_400) + 600;
  assert.equal(await said(w), 'daily_cap');
  assert.deepEqual([w.L().measure.calls, w.L().measure.errors], [4, 1]);
});

test('3: a seller that says daily_cap while units of the day are left, or with no cap agreed, fails the call', async (t) => {
  const w = await active(t, {}, { mode: 'pass', budget: '10' });
  await w.call();
  fairUse(w, { dailyUnits: one + 1 });
  const undo = always(w, 429, 'daily_cap');
  assert.equal(await said(w), 'daily_cap');
  assert.deepEqual(counts(w), [2, 1]);
  undo();
  await w.call();
  fairUse(w, {});
  always(w, 429, 'daily_cap');
  assert.equal(await said(w), 'daily_cap');
  assert.deepEqual(counts(w), [4, 2]);
  // A metered contract has no daily cap, whatever its terms say of a pass.
  const m = await active(t);
  await m.call();
  fairUse(m, { dailyUnits: 1 });
  always(m, 429, 'daily_cap');
  assert.equal(await said(m), 'daily_cap');
  assert.deepEqual(counts(m), [2, 1]);
});

test('3: the seconds the two clocks may differ at midnight are out of the two hours, not a failed call', async (t) => {
  const w = await active(t, {}, { mode: 'pass', budget: '10' });
  fairUse(w, { dailyUnits: 1 });
  await w.call();
  assert.equal(await said(w), 'daily_cap');
  always(w, 429, 'daily_cap');
  w.clock += 86_400 - (w.clock % 86_400) + 30;
  assert.equal(await said(w), 'daily_cap');
  assert.equal(w.L().measure.calls, 1);
  w.clock += 30;
  assert.equal(await said(w), 'daily_cap');
  assert.deepEqual([w.L().measure.calls, w.L().measure.errors], [2, 1]);
  // The day before did not reach the cap: no clock makes it so.
  const x = await active(t, {}, { mode: 'pass', budget: '10' });
  fairUse(x, { dailyUnits: 1_000_000 });
  await x.call();
  always(x, 429, 'daily_cap');
  x.clock += 86_400 - (x.clock % 86_400) + 30;
  assert.equal(await said(x), 'daily_cap');
  assert.deepEqual([x.L().measure.calls, x.L().measure.errors], [2, 1]);
});

test('3: a call that ends in the last minute of a day may be in the seller\'s next one: the buyer counts it in both', async (t) => {
  for (const skew of [0, 2]) {
    let ref = null;
    const w = await active(t, { world: { serveOpts: { now: () => ((ref ? ref.clock : 1_800_000_000) + skew) * 1000 } } }, { mode: 'pass', budget: '10' });
    ref = w;
    fairUse(w, { dailyUnits: 3 * one });
    w.clock += 86_400 - (w.clock % 86_400) - 3600;
    assert.equal(await said(w), 200);
    w.clock += 3599; // 1 second before midnight by the buyer's clock
    assert.equal(await said(w), 200);
    w.clock += 43_200;
    let served = 0;
    let refused = 0;
    for (let i = 0; i < 10; i += 1) { if (await said(w) === 200) served += 1; else refused += 1; w.clock += 60; }
    assert.deepEqual([served, refused], skew ? [2, 8] : [3, 7], `the seller's clock ${skew} s ahead`);
    assert.deepEqual([w.L().measure.calls, w.L().measure.errors], [2 + served, 0], `the seller's clock ${skew} s ahead`);
  }
});

test('3: daily_cap while another call to the model may just have used up the day is out of the two hours; with no cap agreed it is a failed call', async (t) => {
  for (const [dailyUnits, failed] of [[2 * one, 0], [null, 1]]) {
    const w = await active(t, {}, { mode: 'pass', budget: '10' });
    fairUse(w, { dailyUnits });
    await w.call();
    const model = slowModel(w);
    const held = said(w);
    await model.at(1);
    always(w, 429, 'daily_cap');
    assert.equal(await said(w), 'daily_cap');
    assert.deepEqual([counts(w), w.L().excusedS > 0], [[1 + failed, failed], !failed]);
    model.go();
    await held;
  }
});

test('3: a data pass: queries still at the seller hold their unit of the day', async (t) => {
  const w = await active(t, { data: true }, { mode: 'pass', term: 30, deposit: undefined });
  fairUse(w, { dailyUnits: 2 });
  await w.call();
  assert.equal(w.L().own.units, 1);
  w.store.update(w.localId, (r) => { r.ledger.cp = { ...r.ledger.cp, at: w.clock }; }); // no checkpoint is due
  const no = (reason) => (e) => e.reason === reason;
  // One is out (held at the relay once the seller has served it); the next would be the third of the day.
  let let1 = null;
  w.server.rules.beforeAnswer = () => (let1 ? null : new Promise((r) => { let1 = r; }));
  const held = w.call();
  await until(() => let1, 'the first is served');
  await assert.rejects(w.call(), no('daily_cap'));
  assert.equal(counts(w)[1], 0);
  let1();
  await held;
  await assert.rejects(w.call(), no('daily_cap'));
  assert.deepEqual([counts(w), w.L().excusedS || 0], [[2, 0], 0], 'and nothing of the two hours is used');
  fairUse(w, { dailyUnits: 3 }, ['buyer']);
  await assert.rejects(w.call(), no('daily_cap'));
  assert.deepEqual(counts(w), [3, 1]);
});

test('3: a data pass: a seller that says daily_cap to every query of a harness that sends several at once holds none of them: all failed', async (t) => {
  const w = await active(t, { data: true }, { mode: 'pass', term: 30, deposit: undefined });
  fairUse(w, { dailyUnits: 2 });
  await w.call();
  always(w, 429, 'daily_cap');
  await Promise.all([1, 2, 3].map(() => assert.rejects(w.call(), (e) => e.reason === 'daily_cap')));
  await until(() => counts(w)[0] === 4, 'all are judged');
  assert.deepEqual(counts(w), [4, 3]);
});

test('3: a data pass: a query that ends after midnight without its receipt is the new day\'s', async (t) => {
  const w = await active(t, { data: true }, { mode: 'pass', term: 30, deposit: undefined });
  fairUse(w, { dailyUnits: 1 }, ['buyer']);
  w.clock += 86_400 - (w.clock % 86_400) - 10;
  const noneDue = () => w.store.update(w.localId, (r) => { r.ledger.cp = { ...r.ledger.cp, at: w.clock }; }); // no checkpoint
  await w.call();
  noneDue();
  let go = null;
  w.server.rules.beforeAnswer = () => new Promise((r) => { go = r; });
  w.dropMsg = (x) => x.receipt !== undefined;
  const held = w.call().catch(() => null);
  await until(() => go, 'it is served');
  w.clock += 20;
  go();
  await held;
  assert.equal(w.L().unreceipted, 1);
  w.server.rules.beforeAnswer = null;
  w.dropMsg = null;
  always(w, 429, 'daily_cap');
  w.clock += 700;
  noneDue();
  const before = { ...w.L().measure };
  await assert.rejects(w.call(), (e) => e.reason === 'daily_cap');
  assert.deepEqual(w.L().measure, before);
});

test('3: a pool of the seller\'s that is full is the seller\'s, whatever the buyer has out', async (t) => {
  const w = await active(t);
  fairUse(w, { concurrent: 1, rps: 1 });
  const model = slowModel(w);
  const held = said(w);
  await model.at(1);
  always(w, 429, 'busy');
  assert.equal(await said(w), 'busy');
  w.tamperMsg = null;
  w.tamperOutcome = null;
  model.go();
  assert.equal(await held, 200);
  assert.deepEqual(counts(w), [2, 1]);
});

// ── 4. Sealed answers ──

for (const data of [false, true]) {
  test(`4: ${data ? 'a data contract' : 'a model contract'}: a sealed 401, 402 or 403 is a failed call, a sealed 400 or 404 is not`, async (t) => {
    for (const status of [401, 402, 403, 400, 404, 422]) {
      const w = await active(t, data ? { data: true } : {});
      if (data) {
        w.tamperMsg = (m) => (m.part === 0 ? { ...m, status } : null);
        w.tamperOutcome = () => OUTCOME_OF(status);
      } else {
        w.upstream = async () => ({ status, headers: {}, body: Buffer.from('{"error":"no"}') });
      }
      await w.call().catch(() => {}); // (a query's receipt is for an answer: the lie about its status pauses the contract)
      assert.deepEqual(counts(w), [1, [401, 402, 403].includes(status) ? 1 : 0], String(status));
    }
  });
}

// ── Minors 3 and 4 ──

/** The harness gives up on a call that the seller goes on running. */
async function abandoned(w) {
  let go = null;
  const real = w.upstream;
  w.upstream = async () => ({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: (async function* () {
    yield Buffer.from('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n');
    await new Promise((r) => { go = r; });
    yield Buffer.from('data: [DONE]\n\n');
  }()) });
  const it = (await w.engine.contractCall(w.localId, chat(), { stream: true }))[Symbol.asyncIterator]();
  await it.next();
  await Promise.race([it.return(), new Promise((r) => setTimeout(r, 1000))]);
  w.upstream = real;
  return () => go();
}

test('minor 3: no_credit while the seller still runs a call whose connection was lost is out of the two hours', async (t) => {
  const w = await active(t, { world: { serveOpts: { upstreamConfig: () => ({ endpointUrl: 'https://model.example/v1' }) } } });
  const go = await abandoned(w);
  assert.equal(await said(w), 'no_credit');
  assert.deepEqual(counts(w), [1, 0]);
  // Ten minutes on, the seller is not running it any more.
  sellerRec(w, (r) => { r.ledger.creditedSats = '0'; });
  w.clock += 599;
  assert.equal(await said(w), 'no_credit');
  assert.deepEqual([counts(w), w.L().excusedS], [[1, 0], 599]);
  w.clock += 1;
  assert.equal(await said(w), 'no_credit');
  assert.deepEqual(counts(w), [2, 1]);
  go();
});

test('minor 3: the seller may still run what was out when the dispatcher was killed', async (t) => {
  const w = await active(t);
  await w.call();
  w.kill();
  w.engine.start();
  sellerRec(w, (r) => { r.ledger.creditedSats = '0'; });
  const before = counts(w);
  assert.equal(await said(w), 'no_credit');
  assert.deepEqual(counts(w), before);
  // A clean stop leaves nothing out.
  const u = await active(t);
  await u.call();
  u.restart();
  u.engine.start();
  sellerRec(u, (r) => { r.ledger.creditedSats = '0'; });
  assert.equal(await said(u), 'no_credit');
  assert.deepEqual(counts(u), [2, 1]);
});

test('minor 3: a pass has no credit to hold; a call that never reached the seller is not at the seller', async (t) => {
  const w = await active(t, {}, { mode: 'pass', budget: '10' });
  (await abandoned(w))();
  always(w, 402, 'no_credit');
  assert.equal(await said(w), 'no_credit');
  assert.deepEqual(counts(w), [2, 1]);
  const u = await active(t);
  await u.call();
  u.store.update(u.localId, (r) => { r.ledger.cp.at = u.clock; }); // no checkpoint is due: the call itself goes out
  u.server.rules.relay = () => E(502, 'SELLER_UNREACHABLE');
  await assert.rejects(u.call());
  u.server.rules.relay = null;
  always(u, 402, 'no_credit');
  assert.equal(await said(u), 'no_credit');
  assert.deepEqual(counts(u), [3, 2]);
});

test('minor 3: the seller\'s slot and the day\'s units are held by such a call too', async (t) => {
  const w = await active(t);
  fairUse(w, { concurrent: 1 });
  const go = await abandoned(w);
  assert.equal(await said(w), 'concurrency');
  assert.deepEqual(counts(w), [1, 0]);
  go();
  const u = await active(t, {}, { mode: 'pass', budget: '10' });
  fairUse(u, { dailyUnits: 3 });
  (await abandoned(u))();
  await until(() => u.w.store.get(u.localId).ledger.cumUnits > 0, 'the seller has billed it');
  assert.equal(await said(u), 'daily_cap', 'the buyer never saw what it cost');
  assert.equal(u.L().measure.calls, 1);
});

test('minor 4: calls refused contract_suspended at once share one question to Junction41', async (t) => {
  const w = await active(t);
  await w.call();
  sellerRec(w, (r) => { r.state = 'suspended'; });
  w.w.records.set(w.id, { ...w.w.records.get(w.id), state: 'suspended' });
  const asked = () => w.server.hits.filter((h) => h === `GET /v1/contracts/${w.id}`).length;
  const before = asked();
  assert.deepEqual(await Promise.all(Array.from({ length: 5 }, () => said(w))), Array(5).fill('contract_suspended'));
  assert.deepEqual([w.rec().state, counts(w)], ['suspended', [1, 0]]);
  assert.ok(asked() - before <= 2, 'the buyer\'s one question, and the seller\'s own');
});

test('minor 4: while Junction41 says active, all of them are failed calls', async (t) => {
  const w = await active(t);
  await w.call();
  const undo = deaf(w);
  always(w, 409, 'contract_suspended');
  await Promise.all(Array.from({ length: 5 }, () => said(w)));
  undo();
  assert.deepEqual(counts(w), [6, 5]);
});
