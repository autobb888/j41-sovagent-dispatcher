'use strict';
// Stage 1C Task 10: the buyer's sealed calls, receipts, ledger and pause, against the real serve engine.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Sandbox HOME before spend-policy loads: it resolves its paths from os.homedir() at require time.
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-call-test-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const SP = require('../src/spend-policy');
const { activeWorld, chatAnswer, UPSTREAM_TEXT, sats, amt } = require('./helpers/buyer-world');
const { decodeFrame } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');

const CHAT = '/v1/chat/completions';
const chat = (content = 'hi there', more = {}) => ({ method: 'POST', path: CHAT, headers: {}, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content }], ...more }) });
const call = (t, content, more, opts) => t.engine.contractCall(t.localId, chat(content, more), opts);
const seqsOf = (relay) => relay.wires.map((wire) => decodeFrame(wire).header.seq);
const rec = (t) => t.store.get(t.localId);
const paused = (t) => t.bus.filter((e) => e.type === 'contract.paused').length;

/** A seller that over-counts its receipts by k units, with every receipt field kept consistent. */
const inflate = (k, unitPrice = '0.0001') => (msg) => {
  if (!msg.receipt) return null;
  const r = msg.receipt;
  const extra = BigInt(k) * sats(unitPrice);
  return { ...msg, receipt: { ...r, unitsOut: r.unitsOut + k, cumUnits: r.cumUnits + k, price: amt(sats(r.price) + extra),
    cumPrice: amt(sats(r.cumPrice) + extra), balance: amt(sats(r.balance) - extra) } };
};

/** A seller whose cumulative stays k units over its true ledger (it goes on from a total it over-counted). */
const shift = (k, unitPrice = '0.0001') => (msg) => {
  if (!msg.receipt) return null;
  const r = msg.receipt;
  const extra = BigInt(k) * sats(unitPrice);
  return { ...msg, receipt: { ...r, cumUnits: r.cumUnits + k, cumPrice: amt(sats(r.cumPrice) + extra), balance: amt(sats(r.balance) - extra) } };
};
const both = (...fs) => (msg) => fs.reduce((m, f) => (m && (f(m) || m)), msg);

test.beforeEach(() => SP._resetDispatcherRateLimit(false));

test('a call is sealed, relayed, answered and receipted; the ledger holds both counts', async () => {
  const t = await activeWorld();
  const r = await call(t, 'hi there');
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.body).choices[0].message.content, UPSTREAM_TEXT);
  assert.equal(t.relays.length, 1);
  const L = rec(t).ledger;
  // 'hi there' is 2 units in, the answer 5 out (j41-utf8-4).
  assert.deepEqual({ acc: L.acc, own: L.own, calls: L.calls }, { acc: { units: 7, priceSats: '70000' }, own: { units: 7 }, calls: 1 });
  assert.ok(L.lastReceipt && L.lastReceipt.frame && L.lastReceipt.kf, 'the last receipt is kept for a resync');
});

test('a 40 KB request goes as 3 frames and is answered; a 2 MB request is refused before sending (C5)', async () => {
  const t = await activeWorld();
  const r = await call(t, 'x'.repeat(40 * 1024));
  assert.equal(r.status, 200);
  assert.equal(t.relays[0].wires.length, 3);
  await assert.rejects(call(t, 'x'.repeat(2 * 1024 * 1024)), (e) => e.code === 'request_too_large');
  assert.equal(t.relays.length, 1, 'nothing sent');
});

test('two concurrent calls take distinct seqs and each gets its own answer', async () => {
  const t = await activeWorld();
  t.upstream = async (c) => {
    await new Promise((r) => setTimeout(r, 5));
    return chatAnswer(`echo:${JSON.parse(c.body.toString()).messages[0].content}`);
  };
  const [a, b] = await Promise.all([call(t, 'first'), call(t, 'second')]);
  assert.equal(JSON.parse(a.body).choices[0].message.content, 'echo:first');
  assert.equal(JSON.parse(b.body).choices[0].message.content, 'echo:second');
  const seqs = t.relays.flatMap(seqsOf);
  assert.equal(new Set(seqs).size, seqs.length);
  assert.equal(paused(t), 0, 'receipts settled in either order are consistent');
  assert.equal(rec(t).ledger.acc.units, rec(t).ledger.own.units);
});

test('a receipt 2.1% over the buyer\'s own count pauses the contract; 1.9% does not', async () => {
  const long = 'x'.repeat(3992); // 998 units out + 2 in = 1000
  const ok = await activeWorld();
  ok.upstream = async () => chatAnswer(long);
  ok.tamperMsg = inflate(19);
  assert.equal((await call(ok, 'hi there')).status, 200);
  assert.equal(paused(ok), 0);
  assert.equal(ok.pauses.length, 0);

  const over = await activeWorld();
  over.upstream = async () => chatAnswer(long);
  over.tamperMsg = inflate(21);
  assert.equal((await call(over, 'hi there')).status, 200, 'the answer itself is delivered');
  assert.equal(paused(over), 1);
  assert.equal(over.pauses.length, 1);
  assert.match(over.pauses[0].text, /^J41-CONTRACT-PAUSE\|v:1\|Nonce:[0-9a-f]{64}\|Paused:on\|Ts:[0-9]+$/);
  assert.equal(over.w.records.get(over.id).state, 'paused');
  const before = over.relays.length;
  await assert.rejects(call(over, 'again'), (e) => e.code === 'contract_paused');
  assert.equal(over.relays.length, before, 'refused without sending');
});

test('a receipt that goes backwards pauses the contract', async () => {
  const t = await activeWorld();
  await call(t, 'one');
  t.tamperMsg = (msg) => (msg.receipt ? { ...msg, receipt: { ...msg.receipt, cumUnits: 1 } } : null);
  await call(t, 'two');
  assert.equal(paused(t), 1);
});

test('a receipt that skips a call (cumulative ahead of this call) pauses the contract once nothing is in flight', async () => {
  const t = await activeWorld();
  t.tamperMsg = (msg) => (msg.receipt ? { ...msg, receipt: { ...msg.receipt, cumUnits: msg.receipt.cumUnits + 50 } } : null);
  await call(t, 'one');
  assert.equal(paused(t), 1);
});

test('an answer bound to another request\'s commit is refused and never returned', async () => {
  const t = await activeWorld();
  t.tamperMsg = (msg) => (msg.part === 0 && msg.reqCommit ? { ...msg, reqCommit: 'ab'.repeat(32) } : null);
  await assert.rejects(call(t, 'hi'), (e) => e.code === 'bad_response');
  assert.equal(rec(t).ledger.faults, 1);
});

test('an outcome line of ok over a sealed 429 is the seller\'s fault: the sealed status wins, and it is counted', async () => {
  const t = await activeWorld();
  t.upstream = async () => ({ status: 429, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"error":"slow down"}') });
  t.tamperOutcome = () => 'ok';
  const r = await call(t, 'hi');
  assert.equal(r.status, 429);
  assert.equal(rec(t).ledger.faults, 1);
});

test('checkpoint_required → a checkpoint, then the call is retried once', async () => {
  // A deposit of 0.003: after one call of 0.0007, ten times the uncheckpointed price passes the deposit (C4).
  const t = await activeWorld({}, { deposit: '0.003' });
  assert.equal((await call(t, 'hi there', { max_tokens: 1 })).status, 200);
  const r = await call(t, 'hi there', { max_tokens: 1 });
  assert.equal(r.status, 200);
  assert.equal(t.upstreamCalls.length, 2, 'the refused attempt never reached the model');
  assert.equal(t.checkpoints.length, 1);
  assert.match(t.checkpoints[0].text, /\|Seq:1\|Units:7\|Price:0\.0007\|Final:0\|/);
  assert.equal(rec(t).ledger.cp.seq, 1);
});

test('a sealed 402 carries the seller\'s checkpoint: the buyer checks it, co-signs it and posts it', async () => {
  const t = await activeWorld({}, { deposit: '0.001' });
  let r;
  for (let i = 0; i < 8; i += 1) {
    r = await call(t, 'hi there', { max_tokens: 1 });
    if (r.status === 402) break;
  }
  assert.equal(r.status, 402);
  const last = t.checkpoints[t.checkpoints.length - 1];
  assert.ok(last, 'a checkpoint was posted');
  assert.match(last.text, new RegExp(`\\|Units:${rec(t).ledger.acc.units}\\|`));
  assert.match(last.buyerSig, /^[0-9a-f]{128}$/);
  assert.match(last.sellerSig, /^[0-9a-f]{128}$/);
});

test('every pause resolution reaches its state', async () => {
  const t = await activeWorld();
  t.tamperMsg = inflate(500);
  await call(t, 'hi there');
  assert.equal(t.w.records.get(t.id).state, 'paused');
  t.tamperMsg = shift(500); // the seller goes on from the total it over-counted
  await t.engine.pauseResolution(t.localId, 'resume');
  assert.equal(t.w.records.get(t.id).state, 'active');
  assert.equal((await call(t, 'after resume')).status, 200, 'calls flow again, measured from the resumed baseline');
  assert.equal(paused(t), 1);

  t.tamperMsg = both(shift(500), inflate(500));
  await call(t, 'hi there');
  assert.equal(paused(t), 2);
  t.tamperMsg = null; // the checkpoint takes the seller's own ledger: what it truly holds from here on
  await t.engine.pauseResolution(t.localId, 'resume_checkpoint');
  assert.equal(t.w.records.get(t.id).state, 'active');
  const cp = t.checkpoints[t.checkpoints.length - 1];
  assert.match(cp.text, new RegExp(`\\|Units:${rec(t).ledger.acc.units}\\|`), 'the checkpoint takes the seller\'s numbers');
  assert.equal((await call(t, 'after checkpoint')).status, 200);

  t.tamperMsg = inflate(500);
  await call(t, 'hi there');
  t.tamperMsg = null;
  await t.engine.pauseResolution(t.localId, 'end');
  assert.equal(t.w.records.get(t.id).state, 'ended');
  assert.match(t.ends[0].text, /^J41-CONTRACT-END\|v:1\|Nonce:[0-9a-f]{64}\|By:buyer\|Reason:buyer\|Ts:[0-9]+$/);
  await assert.rejects(t.engine.pauseResolution(t.localId, 'dispute'), /resume, resume_checkpoint or end/);
});

test('a stream is delivered in order and ends on the last part', async () => {
  const t = await activeWorld({ serveOpts: { batchMs: 1, batchBytes: 8 } });
  const parts = ['{"choices":[{"message":', '{"role":"assistant",', '"content":"one two three four"}}]}'];
  t.upstream = async () => ({ status: 200, headers: { 'content-type': 'application/json' },
    body: (async function* () { for (const p of parts) { yield Buffer.from(p); await new Promise((r) => setTimeout(r, 5)); } })() });
  const got = [];
  for await (const chunk of await call(t, 'hi', {}, { stream: true })) got.push(chunk);
  assert.ok(got.length >= 2, 'more than one chunk');
  assert.equal(got.join(''), parts.join(''));
  assert.equal(rec(t).ledger.calls, 1);
});

test('two streams, one held back while the other and more calls finish: both complete, no frame refused as too old (I13)', async () => {
  const t = await activeWorld({ serveOpts: { batchMs: 1, batchBytes: 8 } });
  let release;
  const gate = new Promise((r) => { release = r; });
  t.upstream = async (c) => {
    const content = JSON.parse(c.body.toString()).messages[0].content;
    const slow = content === 'slow';
    return { status: 200, headers: { 'content-type': 'application/json' }, body: (async function* () {
      yield Buffer.from(`{"choices":[{"message":{"content":"${content}`);
      if (slow) await gate;
      yield Buffer.from(' done"}}]}');
    })() };
  };
  const slow = (await call(t, 'slow', {}, { stream: true }))[Symbol.asyncIterator]();
  const first = await slow.next();
  assert.match(first.value, /slow/);
  const fast = [];
  for await (const c of await call(t, 'fast', {}, { stream: true })) fast.push(c);
  for (let i = 0; i < 3; i += 1) assert.equal((await call(t, `more ${i}`)).status, 200);
  release();
  let rest = '';
  for (let n = await slow.next(); !n.done; n = await slow.next()) rest += n.value;
  assert.equal(`${first.value}${rest}`, '{"choices":[{"message":{"content":"slow done"}}]}');
  assert.equal(fast.join(''), '{"choices":[{"message":{"content":"fast done"}}]}');
  assert.equal(paused(t), 0);
  assert.equal(rec(t).ledger.calls, 5);
});

test('100 calls touch nothing but the relay: no database or chain call', async () => {
  const t = await activeWorld();
  const used = [];
  for (const k of Object.keys(t.client)) {
    const f = t.client[k];
    if (typeof f !== 'function') continue;
    t.client[k] = function spy(...a) { used.push(k); return f.apply(this, a); };
  }
  for (let i = 0; i < 100; i += 1) assert.equal((await call(t, `call ${i}`)).status, 200);
  assert.deepEqual([...new Set(used)], ['relayFrames']);
  assert.equal(used.length, 100);
});

test('the 101st call checkpoints first (every 100 calls)', async () => {
  const t = await activeWorld();
  for (let i = 0; i < 101; i += 1) await call(t, `call ${i}`);
  assert.equal(t.checkpoints.length, 1);
  assert.match(t.checkpoints[0].text, /\|Seq:1\|Units:/);
});

test('a key confirmation the seller still wants is resent', async () => {
  const t = await activeWorld();
  t.store.update(t.localId, (r) => { r.ledger = { ...(r.ledger || {}), kcDone: true }; });
  const r = await call(t, 'hi');
  assert.equal(r.status, 200);
  assert.equal(t.relays.length, 2, 'refused once for key_confirm, then resent with kc');
});

test('a resync floor from the seller: the buyer jumps its seq, sends its last receipt, and the call goes through', async () => {
  const t = await activeWorld();
  assert.equal((await call(t, 'one')).status, 200);
  // A buyer restored from an old copy: its seq ceiling is back at 0, so its next frame replays.
  t.store.update(t.localId, (r) => { r.ceilings = {}; });
  t.store.flush();
  t.restart();
  const r = await call(t, 'two');
  assert.equal(r.status, 200);
  const paths = t.relays.map((x) => x.wires.length);
  assert.ok(paths.length >= 3, 'refused, resynced, resent');
  assert.equal(paused(t), 0);
  assert.ok(seqsOf(t.relays[t.relays.length - 1])[0] >= 1, 'resent at or above the floor');
  assert.ok(t.relays.some((x) => x.wires.length === 1 && rec(t).ledger.resyncs >= 1), 'a resync control was sent');
});
