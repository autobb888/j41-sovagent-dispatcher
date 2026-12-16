'use strict';
// Stage 1C Task 10: the buyer's sealed calls, receipts, ledger and pause, against the real serve engine.
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Sandbox HOME before spend-policy loads: it resolves its paths from os.homedir() at require time.
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-call-test-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const SP = require('../src/spend-policy');
const { activeWorld, chatAnswer, UPSTREAM_TEXT, UNIT_PRICE, sats, amt, holdNextReceipt, stallNextRelay, holdNextAnswer, replayNextRelay } = require('./helpers/buyer-world');
const { decodeFrame } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');

const CHAT = '/v1/chat/completions';
const chat = (content = 'hi there', more = {}) => ({ method: 'POST', path: CHAT, headers: {}, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content }], ...more }) });
const call = (t, content, more, opts) => t.engine.contractCall(t.localId, chat(content, more), opts);
const seqsOf = (relay) => relay.wires.map((wire) => decodeFrame(wire).header.seq);
const rec = (t) => t.store.get(t.localId);
const paused = (t) => t.bus.filter((e) => e.type === 'contract.paused').length;
const pauseReason = (t) => (t.bus.filter((e) => e.type === 'contract.paused').pop() || { data: {} }).data.reason;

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

test('after a plain restart the buyer goes on above its last seq: no replay, no resync', async () => {
  const t = await activeWorld();
  assert.equal((await call(t, 'one')).status, 200);
  t.restart();
  assert.equal((await call(t, 'two')).status, 200);
  assert.equal(t.relays.length, 2);
  assert.equal(rec(t).ledger.resyncs, 0);
});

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
  assert.equal(L.kcDone, true, 'the seller answered without kc: the buyer stops sending it');
});

test('2B Task 4: a model contract is called, not queried: queryContract refuses it and sends nothing; its calls count as before', async () => {
  const t = await activeWorld();
  await assert.rejects(t.engine.queryContract(t.localId, { where: [], q: '', offset: 0 }), (e) => e.code === 'not_data');
  assert.equal(t.relays.length, 0);
  assert.equal((await call(t, 'hi there')).status, 200);
  const L = rec(t).ledger;
  assert.deepEqual({ own: L.own, acc: L.acc }, { own: { units: 7 }, acc: { units: 7, priceSats: '70000' } }, 'counted from the tokens, as before');
  assert.equal(rec(t).kind, 'model');
  assert.equal(rec(t).datasetId, null);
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
  assert.equal(pauseReason(over), 'divergence');
  assert.equal(over.pauses.length, 1);
  assert.match(over.pauses[0].text, /^J41-CONTRACT-PAUSE\|v:1\|Nonce:[0-9a-f]{64}\|Paused:on\|Ts:[0-9]+$/);
  assert.equal(over.w.records.get(over.id).state, 'paused');
  const before = over.relays.length;
  over.store.update(over.localId, (r) => { r.ledger.cp.calls = 100; }); // a checkpoint is due: still nothing is sent
  await assert.rejects(call(over, 'again'), (e) => e.code === 'contract_paused');
  assert.equal(over.relays.length, before, 'refused without sending');
});

test('a receipt that goes backwards pauses the contract', async () => {
  const t = await activeWorld();
  await call(t, 'one');
  t.tamperMsg = (msg) => (msg.receipt ? { ...msg, receipt: { ...msg.receipt, cumUnits: 1 } } : null);
  await call(t, 'two');
  assert.equal(paused(t), 1);
  // 1F: it names the receipt before it (prev), so the two signed receipts contradict each other: a proof.
  assert.equal(pauseReason(t), 'contradiction');
});

test('a receipt that goes backwards with no receipt kept before it pauses as receipt_backwards', async () => {
  const t = await activeWorld();
  await call(t, 'one');
  // The receipt it chains from is no longer kept (its evidence file lost before a restart).
  t.store.updateEvidence(t.localId, (ev) => { ev.packs = []; });
  t.restart();
  t.tamperMsg = (msg) => (msg.receipt ? { ...msg, receipt: { ...msg.receipt, cumUnits: 1 } } : null);
  await call(t, 'two');
  assert.equal(paused(t), 1);
  assert.equal(pauseReason(t), 'receipt_backwards');
});

test('owner round: the first receipt after a resume is checked against the last one before it', async () => {
  const t = await activeWorld();
  await call(t, 'one');
  await t.engine.pauseContract(t.localId, 'canary');
  await t.engine.pauseResolution(t.localId, 'resume');
  t.tamperMsg = (msg) => (msg.receipt ? { ...msg, receipt: { ...msg.receipt, cumUnits: 1 } } : null);
  await call(t, 'two');
  assert.equal(pauseReason(t), 'contradiction', 'the pair across the resume is a proof');
});

test('owner round: a restart reads the kept receipts back: the next receipt is still checked against them', async () => {
  const t = await activeWorld();
  await call(t, 'one');
  t.restart();
  t.tamperMsg = (msg) => (msg.receipt ? { ...msg, receipt: { ...msg.receipt, calls: msg.receipt.calls + 1 } } : null);
  await call(t, 'two');
  assert.equal(pauseReason(t), 'contradiction');
});

test('owner round: a settled contract\'s evidence is dropped even when its end was never seen', async () => {
  const t = await activeWorld();
  await call(t, 'one');
  t.w.records.set(t.id, { ...t.w.records.get(t.id), state: 'ended' });
  t.store.update(t.localId, (r) => { r.state = 'ended'; }); // the end's webhook was lost
  assert.equal(t.store.evidence(t.localId).packs.length, 1);
  await t.engine.onContractEvent('contract.settled', t.id);
  assert.deepEqual(t.store.evidence(t.localId), { packs: [], found: null });
});

test('owner round: the evidence is dropped when the contract ends', async () => {
  const t = await activeWorld();
  await call(t, 'one');
  t.store.flush();
  const file = require('node:path').join(t.dir, 'contracts', `${t.localId}.evidence.json`);
  assert.equal(require('node:fs').existsSync(file), true);
  await t.engine.endContract(t.localId, 'buyer');
  assert.deepEqual(t.store.evidence(t.localId), { packs: [], found: null });
  assert.equal(require('node:fs').existsSync(file), false);
});

test('a receipt that skips a call (cumulative ahead of this call) pauses the contract once nothing is in flight', async () => {
  const t = await activeWorld();
  t.tamperMsg = (msg) => (msg.receipt ? { ...msg, receipt: { ...msg.receipt, cumUnits: msg.receipt.cumUnits + 50 } } : null);
  await call(t, 'one');
  assert.equal(paused(t), 1);
  assert.equal(pauseReason(t), 'receipt_skipped');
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

test('review M3: once the buyer co-signs a 402 proposal the seller holds it, and posts its zero-balance statement', async () => {
  const t = await activeWorld({}, { deposit: '0.001' });
  let r;
  for (let i = 0; i < 8; i += 1) {
    r = await call(t, 'hi there', { max_tokens: 1 });
    if (r.status === 402) break;
  }
  assert.equal(r.status, 402);
  for (let i = 0; i < 20; i += 1) await new Promise((res) => setImmediate(res));
  const posted = t.checkpoints.filter((c) => c.id === t.id);
  const last = posted[posted.length - 1];
  const sellerCp = t.w.store.get(t.localId).ledger.checkpoint;
  assert.ok(sellerCp && sellerCp.seq === last.seq, 'the seller\'s own checkpoint record moved to the co-signed one');
  assert.equal(new Set(posted.map((c) => c.seq)).size, posted.length, 'each checkpoint posted once');
  assert.equal(t.checkpointTries.filter((q) => q === last.seq).length, 1, 'the co-signed 402 checkpoint is sent once: the buyer does not post what the seller took');
  assert.equal(t.statements.length, 1, 'the zero-balance statement is posted');
  assert.equal(t.statements[0].id, t.id);
});

test('every pause resolution reaches its state', async () => {
  const t = await activeWorld();
  t.tamperMsg = inflate(500);
  await call(t, 'hi there');
  assert.equal(t.w.records.get(t.id).state, 'paused');
  t.tamperMsg = shift(500); // the seller goes on from the total it over-counted
  // Fable fix A2: past the buyer's own count, the owner takes the seller's count by name.
  await t.engine.pauseResolution(t.localId, 'resume', { acceptSellerCount: true });
  assert.equal(t.w.records.get(t.id).state, 'active');
  assert.equal((await call(t, 'after resume')).status, 200, 'calls flow again, measured from the resumed baseline');
  assert.equal(paused(t), 1);

  t.tamperMsg = both(shift(500), inflate(500));
  await call(t, 'hi there');
  assert.equal(paused(t), 2);
  t.tamperMsg = null; // the checkpoint takes the seller's own ledger: what it truly holds from here on
  // Fable fix A2: past the buyer's own count, resuming from the seller's checkpoint is the owner's explicit choice.
  await t.engine.pauseResolution(t.localId, 'resume_checkpoint', { acceptSellerCount: true });
  assert.equal(t.w.records.get(t.id).state, 'active');
  const cp = t.checkpoints[t.checkpoints.length - 1];
  assert.match(cp.text, new RegExp(`\\|Units:${rec(t).ledger.acc.units}\\|`), 'the checkpoint takes the seller\'s numbers');
  assert.equal((await call(t, 'after checkpoint')).status, 200);

  t.tamperMsg = inflate(500);
  await call(t, 'hi there');
  t.tamperMsg = null;
  await t.engine.pauseResolution(t.localId, 'end');
  assert.equal(t.w.records.get(t.id).state, 'ended');
  assert.match(t.checkpoints[t.checkpoints.length - 1].text, /\|Final:1\|/, 'the closing checkpoint follows the end');
  assert.match(t.ends[0].text, /^J41-CONTRACT-END\|v:1\|Nonce:[0-9a-f]{64}\|By:buyer\|Reason:buyer\|Ts:[0-9]+$/);
  await assert.rejects(t.engine.pauseResolution(t.localId, 'dispute'), (e) => e.code === 'not_paused', 'an ended contract is not disputed');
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

for (const [name, set] of [
  ['a frame sealed under another request id', (t) => { t.tamperHeader = (h) => ({ ...h, requestId: 'ffffffffffffffff' }); }],
  ['a frame whose message names another request', (t) => { t.tamperMsg = (m) => (m.part === 0 ? { ...m, reqId: 'ffffffffffffffff' } : null); }],
  ['a seller key confirmation that is wrong', (t) => { t.tamperMsg = (m) => (m.part === 0 ? { ...m, kc: 'ff'.repeat(32) } : null); }],
  ['a receipt bound to another commitment', (t) => { t.tamperMsg = (m) => (m.receipt ? { ...m, reqCommit: 'ab'.repeat(32) } : null); }],
]) {
  test(`${name} is refused as bad_response`, async () => {
    const t = await activeWorld();
    set(t);
    await assert.rejects(call(t, 'hi'), (e) => e.code === 'bad_response');
    assert.equal(rec(t).ledger.faults, 1);
  });
}

for (const [name, change, reason] of [
  // 1F: a signed price that is not units × the unit price is a proof (contradiction), which outranks receipt_price.
  ['a price that is not units × the unit price', (r) => ({ ...r, price: '0.5' }), 'contradiction'],
  ['a balance no deposit explains', (r) => ({ ...r, balance: amt(sats(r.balance) - 1n) }), 'receipt_balance'],
]) {
  test(`a receipt with ${name} pauses (${reason})`, async () => {
    const t = await activeWorld();
    t.tamperMsg = (m) => (m.receipt ? { ...m, receipt: change(m.receipt) } : null);
    await call(t, 'hi there');
    assert.equal(pauseReason(t), reason);
  });
}

test('two concurrent over-counted calls pause once', async () => {
  const t = await activeWorld();
  t.tamperMsg = inflate(500);
  await Promise.all([call(t, 'a'), call(t, 'b')]);
  assert.equal(paused(t), 1);
  assert.equal(t.pauses.length, 1);
});

test('a 402 proposal whose seller signature does not verify is not co-signed', async () => {
  const t = await activeWorld({}, { deposit: '0.001' });
  t.tamperMsg = (m) => (m.status === 402 && m.checkpoint ? { ...m, checkpoint: { ...m.checkpoint, sellerSig: 'ab'.repeat(64) } } : null);
  let r;
  for (let i = 0; i < 8; i += 1) {
    r = await call(t, 'hi there', { max_tokens: 1 });
    if (r.status === 402) break;
  }
  assert.equal(r.status, 402);
  assert.ok(!t.checkpoints.some((c) => c.sellerSig === 'ab'.repeat(64)), 'never posted');
});

test('a checkpoint countersignature that does not verify is a fault, and the buyer keeps no checkpoint', async () => {
  const t = await activeWorld({}, { deposit: '0.003' });
  assert.equal((await call(t, 'hi there', { max_tokens: 1 })).status, 200);
  t.tamperMsg = (m) => {
    if (typeof m.chunk !== 'string' || !m.chunk.includes('sellerSig')) return null;
    const a = JSON.parse(m.chunk);
    return { ...m, chunk: JSON.stringify({ ...a, sellerSig: 'cd'.repeat(64) }) };
  };
  await call(t, 'hi there', { max_tokens: 1 });
  assert.equal(rec(t).ledger.cp.seq, 0);
  assert.equal(rec(t).ledger.faults, 1);
});

test('a checkpoint the seller answers with totals far over the buyer\'s own count pauses instead of following them', async () => {
  const t = await activeWorld();
  for (let i = 0; i < 3; i += 1) await call(t, `call ${i}`);
  // The buyer's ledger was restored from an old copy: it has seen none of the seller's 21 units.
  t.store.update(t.localId, (r) => { r.ledger.acc = { units: 0, priceSats: '0' }; r.ledger.own = { units: 0 }; r.ledger.cp.calls = 100; });
  await assert.rejects(call(t, 'next'), (e) => e.code === 'contract_paused');
  assert.equal(pauseReason(t), 'divergence');
});

test('a resync floor above the next seq: the buyer jumps to it', async () => {
  const t = await activeWorld();
  for (let i = 0; i < 5; i += 1) assert.equal((await call(t, `call ${i}`)).status, 200);
  t.store.update(t.localId, (r) => { r.ceilings = {}; });
  t.store.flush();
  t.restart();
  const before = t.relays.length;
  assert.equal((await call(t, 'after')).status, 200);
  assert.equal(t.relays.length - before, 3, 'refused, one resync, resent: no walk up through used seqs');
  assert.ok(seqsOf(t.relays[t.relays.length - 1])[0] >= 5);
});

test('a resync brings the seller\'s cumulative into the buyer\'s view (a receipt the buyer lost)', async () => {
  const t = await activeWorld();
  t.upstream = async () => chatAnswer('x'.repeat(3992));
  await call(t, 'hi there'); // 1000 units
  t.upstream = async () => chatAnswer();
  await call(t, 'hi there'); // 7 more
  // Restored from a copy taken between the two calls, but holding the last receipt frame.
  t.store.update(t.localId, (r) => { r.ledger.acc = { units: 1000, priceSats: '10000000' }; r.ledger.own = { units: 1000 }; r.ceilings = {}; });
  t.store.flush();
  t.restart();
  assert.equal((await call(t, 'hi there')).status, 200);
  assert.equal(paused(t), 0, 'the next receipt follows the seller\'s cumulative');
  assert.equal(rec(t).ledger.acc.units, 1014);
});

/** Review C1: a seller that adds k sats to its own cumulative price and keeps its units; everything it signs carries it. */
const overcharge = (t, k) => t.w.store.update(t.localId, (r) => { r.ledger.cumPriceSats = String(BigInt(r.ledger.cumPriceSats || '0') + BigInt(k)); });

test('review C1: a 402 proposal priced above what its units make is not co-signed, and the contract pauses', async () => {
  const t = await activeWorld({}, { deposit: '0.001' });
  assert.equal((await call(t, 'hi there', { max_tokens: 1 })).status, 200);
  const L = t.w.store.get(t.localId).ledger;
  overcharge(t, BigInt(L.creditedSats) - BigInt(L.cumPriceSats)); // the rest of the deposit, no more units
  const before = t.checkpoints.length;
  assert.equal((await call(t, 'hi there', { max_tokens: 1 })).status, 402);
  assert.equal(t.checkpoints.length, before, 'nothing co-signed');
  assert.equal(pauseReason(t), 'checkpoint_price');
});

test('review C1: resume_checkpoint takes the seller\'s units, never a price those units do not make', async () => {
  const t = await activeWorld();
  assert.equal((await call(t, 'hi there')).status, 200);
  await t.engine.pauseContract(t.localId, 'canary');
  overcharge(t, 5000);
  const before = t.checkpoints.length;
  await assert.rejects(t.engine.pauseResolution(t.localId, 'resume_checkpoint'), /checkpoint/);
  assert.equal(t.checkpoints.length, before, 'nothing co-signed');
  assert.ok(rec(t).paused, 'still paused');
});

test('review C1: a resync answer priced above what its units make is not adopted, and the contract pauses', async () => {
  const t = await activeWorld();
  t.upstream = async () => chatAnswer('x'.repeat(3992));
  await call(t, 'hi there'); // 1000 units
  t.upstream = async () => chatAnswer();
  await call(t, 'hi there');
  t.store.update(t.localId, (r) => { r.ledger.acc = { units: 1000, priceSats: '10000000' }; r.ledger.own = { units: 1000 }; r.ceilings = {}; });
  t.store.flush();
  overcharge(t, 3000000);
  t.restart();
  // 2B Task 4 fix round 3: the call is not sent again on the contract its resync paused.
  await assert.rejects(call(t, 'hi there'), (e) => e.code === 'contract_paused');
  assert.equal(rec(t).ledger.acc.priceSats, '10000000', 'the seller\'s total was not taken');
  assert.equal(pauseReason(t), 'checkpoint_price');
});

test('review C1: a resync answer with more units than the divergence bound is not adopted', async () => {
  const t = await activeWorld();
  t.upstream = async () => chatAnswer('x'.repeat(3992));
  await call(t, 'hi there'); // 1000 units
  await call(t, 'hi there'); // 2000
  t.store.update(t.localId, (r) => { r.ledger.acc = { units: 1000, priceSats: '10000000' }; r.ledger.own = { units: 1000 }; r.ceilings = {}; });
  t.store.flush();
  t.restart();
  t.upstream = async () => chatAnswer();
  // 2B Task 4 fix round 3: the call is not sent again on the contract its resync paused.
  await assert.rejects(call(t, 'hi there'), (e) => e.code === 'contract_paused');
  assert.equal(rec(t).ledger.acc.units, 1000, 'the seller\'s total was not taken');
  assert.equal(pauseReason(t), 'divergence');
});

test('review C1: the buyer never signs a total it does not stand behind, even its own', async () => {
  const t = await activeWorld();
  assert.equal((await call(t, 'hi there')).status, 200);
  await t.engine.pauseContract(t.localId, 'canary');
  t.store.update(t.localId, (r) => { r.ledger.acc = { ...r.ledger.acc, priceSats: String(BigInt(r.ledger.acc.priceSats) + 1n) }; });
  const { ed25519 } = require('@noble/curves/ed25519');
  const sign = ed25519.sign;
  const signed = [];
  ed25519.sign = (msg, sk) => { signed.push(Buffer.from(msg).toString('utf8')); return sign(msg, sk); };
  try {
    await t.engine.pauseResolution(t.localId, 'resume_checkpoint');
  } finally { ed25519.sign = sign; }
  const cps = signed.map((x) => /\|Units:([0-9]+)\|Price:([0-9.]+)\|/.exec(x)).filter(Boolean);
  assert.ok(cps.length > 0, 'a checkpoint was signed');
  for (const [, units, price] of cps) assert.equal(sats(price), BigInt(units) * sats('0.0001'), 'every signed price is what its units make');
  assert.equal(t.w.records.get(t.id).state, 'active');
});

test('review C1: ending a contract paused for divergence never signs the seller\'s totals past the bound', async () => {
  const t = await activeWorld();
  t.tamperMsg = inflate(500);
  await call(t, 'hi there');
  assert.equal(pauseReason(t), 'divergence');
  t.tamperMsg = null;
  const own = rec(t).ledger.own.units;
  const { ed25519 } = require('@noble/curves/ed25519');
  const sign = ed25519.sign;
  const signed = [];
  ed25519.sign = (msg, sk) => { signed.push(Buffer.from(msg).toString('utf8')); return sign(msg, sk); };
  try {
    await t.engine.pauseResolution(t.localId, 'end');
  } finally { ed25519.sign = sign; }
  const units = signed.map((x) => /\|Units:([0-9]+)\|/.exec(x)).filter(Boolean).map((m) => Number(m[1]));
  assert.ok(units.length > 0, 'a checkpoint was signed');
  for (const u of units) assert.ok(u * 100 <= own * 102, `signed ${u} units against the buyer's own ${own}`);
  assert.equal(t.w.records.get(t.id).state, 'ended');
});

// ── 1F Task 1: the buyer keeps revealable receipts ─────────────────────────────────────────────────────────────────
const sha256hex1F = (b) => require('node:crypto').createHash('sha256').update(b).digest('hex');
const receiptIn = (p) => JSON.parse(Buffer.from(p.plaintext, 'base64').toString('utf8')).receipt;

test('1F: the buyer keeps the last 64 receipts as revealable packs', async () => {
  const { verifyFrank } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
  const t = await activeWorld();
  for (let i = 0; i < 70; i++) assert.equal((await call(t, `call ${i}`)).status, 200);
  const kept = t.store.evidence(t.localId).packs;
  assert.equal(rec(t).ledger.receipts, undefined, 'owner round: not in the record (copied on every read)');
  assert.equal(kept.length, 64);
  assert.equal(receiptIn(kept[0]).calls, 7, 'oldest first, the six oldest dropped');
  const pub = new Uint8Array(Buffer.from(rec(t).sellerSigPk, 'hex'));
  for (const p of kept) verifyFrank(decodeFrame(p.frame), pub, new Uint8Array(Buffer.from(p.kf, 'hex')), new Uint8Array(Buffer.from(p.plaintext, 'base64')));
});

test('1F: concurrent calls chain in settle order', async () => {
  const t = await activeWorld();
  t.upstream = async (c) => {
    await new Promise((r) => setTimeout(r, 1 + Math.floor(Math.random() * 6)));
    return chatAnswer(`echo:${JSON.parse(c.body.toString()).messages[0].content}`);
  };
  await Promise.all([1, 2, 3, 4].map((i) => call(t, `c${i}`)));
  const kept = [...t.store.evidence(t.localId).packs].sort((x, y) => receiptIn(x).calls - receiptIn(y).calls);
  assert.deepEqual(kept.map((p) => receiptIn(p).calls), [1, 2, 3, 4]);
  assert.equal(receiptIn(kept[0]).prev, '0'.repeat(64));
  for (let i = 1; i < 4; i++) assert.equal(receiptIn(kept[i]).prev, sha256hex1F(Buffer.from(kept[i - 1].plaintext, 'base64')));
});

// ── 1F Task 9: each call measured; the review sent once ─────────────────────────────────────────────────────────────
const { measureCall, measureSummary, freshMeasure } = require('../src/access-contract-buyer');
const answerIn = (t, ms, status = 200) => async () => {
  t.ms += ms; // the seller's upstream takes `ms` before its first byte
  return status === 200 ? chatAnswer() : { status, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: 'x' }) };
};

test('each call is measured: errors, timeouts and first-byte time', async () => {
  const t = await activeWorld();
  t.ms = 1_000_000;
  t.upstream = answerIn(t, 300);
  assert.equal((await call(t, 'one')).status, 200);
  t.upstream = answerIn(t, 3000, 500);
  assert.equal((await call(t, 'two')).status, 500);
  t.upstream = answerIn(t, 70_000, 504);
  assert.equal((await call(t, 'three')).status, 504);
  const m = rec(t).ledger.measure;
  assert.deepEqual({ calls: m.calls, errors: m.errors, timeouts: m.timeouts }, { calls: 3, errors: 1, timeouts: 1 });
  assert.equal(m.hist.length, 24);
  const at = (ms) => Math.floor(Math.log2(ms));
  assert.equal(m.hist[at(300)], 1, '300 ms in [256, 512)');
  assert.equal(m.hist[at(3000)], 1);
  assert.equal(m.hist[at(70_000)], 1);
  assert.equal(m.hist.reduce((a, b) => a + b, 0), 3);
});

test('the measure record stays the same size after 10,000 calls; p50 and p95 are bucket upper bounds', () => {
  const m = freshMeasure();
  const size0 = JSON.stringify(m).length;
  for (let i = 0; i < 10_000; i += 1) {
    const ms = i % 100 < 50 ? 100 : i % 100 < 95 ? 300 : 5000;
    measureCall(m, { outcome: i % 1000 === 0 ? 'timeout' : i % 500 === 0 ? 'error' : 'ok', firstByteMs: ms });
  }
  assert.deepEqual(Object.keys(m).sort(), ['calls', 'errors', 'hist', 'timeouts']);
  assert.equal(m.hist.length, 24);
  assert.ok(JSON.stringify(m).length < size0 + 40, `${JSON.stringify(m).length} bytes: only the digits of the counts grew`);
  assert.deepEqual(measureSummary(m), { calls: 10_000, p50Ms: 128, p95Ms: 512, errors: 10, timeouts: 10 });
  measureCall(m, { outcome: 'error', firstByteMs: null }); // no first byte: counted, not timed
  assert.equal(m.hist.reduce((a, b) => a + b, 0), 10_000);
  measureCall(m, { outcome: 'ok', firstByteMs: 0 });
  measureCall(m, { outcome: 'ok', firstByteMs: 2 ** 30 });
  assert.equal(m.hist[0], 1, 'under 1 ms is the first bucket');
  assert.equal(m.hist[23], 1, 'past 2^24 ms is the last bucket');
  assert.deepEqual(measureSummary(freshMeasure()), { calls: 0, p50Ms: 0, p95Ms: 0, errors: 0, timeouts: 0 });
});

test('owner round: with public reviews off nothing is sent, rated or not; turned on later, it stays unsent', async () => {
  const t = await activeWorld();
  t.publicReviews = false;
  await call(t, 'one');
  await t.engine.endContract(t.localId, 'buyer');
  const out = await t.engine.rateContract(t.localId, 4);
  assert.deepEqual(out, { localId: t.localId, rating: 4, sent: false, optedOut: true });
  assert.equal(t.reviewPosts, 0, 'nothing posted');
  assert.equal(t.signed.filter((s) => /^J41-CONTRACT-REVIEW/.test(s)).length, 0, 'nor signed');
  assert.equal(rec(t).review.optedOut, true);
  t.publicReviews = true;
  await assert.rejects(t.engine.rateContract(t.localId, 5), (e) => e.code === 'rating_closed', 'its review is settled: not sent');
  t.clock += 86_400;
  await t.engine.sendReviewsDue();
  assert.equal(t.reviewPosts, 0, 'a review that came due while off is never sent later');
  // An unrated one, due at the end of the window while off.
  const u = await activeWorld();
  u.publicReviews = false;
  await call(u, 'one');
  await u.engine.endContract(u.localId, 'buyer');
  u.clock += 3600;
  await u.engine.sendReviewsDue();
  assert.equal(u.reviewPosts, 0);
  assert.equal(rec(u).review.optedOut, true);
});

test('without a rating the review is sent after the window, rating 0', async () => {
  const t = await activeWorld();
  t.ms = 1_000_000;
  t.upstream = answerIn(t, 300);
  await call(t, 'one');
  await t.engine.endContract(t.localId, 'buyer');
  assert.equal(rec(t).state, 'ended');
  await t.engine.sendReviewsDue();
  assert.equal(t.reviews.length, 0, 'the harness may still rate it');
  t.clock += 3599;
  await t.engine.sendReviewsDue();
  assert.equal(t.reviews.length, 0);
  t.clock += 1;
  t.reviewFails = 1;
  await t.engine.sendReviewsDue();
  assert.equal(t.reviews.length, 0, 'a failure is tried again');
  assert.equal(rec(t).review.sent, false);
  await t.engine.sendReviewsDue();
  assert.equal(t.reviews.length, 0, 'not before its backoff');
  t.clock += 300;
  await t.engine.sendReviewsDue();
  assert.equal(t.reviews.length, 1);
  assert.deepEqual({ calls: t.reviews[0].calls, p50: t.reviews[0].p50, p95: t.reviews[0].p95, errors: t.reviews[0].errors, timeouts: t.reviews[0].timeouts, rating: t.reviews[0].rating },
    { calls: 1, p50: 512, p95: 512, errors: 0, timeouts: 0, rating: 0 });
  assert.match(t.reviews[0].body.text, new RegExp(`^J41-CONTRACT-REVIEW\\|v:1\\|Nonce:${t.localId}\\|`));
  assert.equal(rec(t).review.sent, true);
  const posts = t.reviewPosts;
  t.clock += 86_400;
  await t.engine.sendReviewsDue();
  assert.equal(t.reviews.length, 1, 'sent once');
  assert.equal(t.reviewPosts, posts, 'and never posted again');
  await assert.rejects(t.engine.rateContract(t.localId, 5), (e) => e.code === 'rating_closed');
});

test('a review Junction41 already holds counts as sent', async () => {
  const t = await activeWorld();
  await call(t, 'one');
  await t.engine.endContract(t.localId, 'buyer');
  t.reviews.push({ id: t.id, body: { text: 'earlier' } }); // sent before a crash lost the answer
  await t.engine.rateContract(t.localId, 3);
  assert.equal(rec(t).review.sent, true);
  assert.equal(t.reviews.length, 1);
});

test('a rating is 1 to 5, the last one wins, and it closes an hour after the end', async () => {
  const t = await activeWorld();
  await assert.rejects(t.engine.rateContract(t.localId, 0), (e) => e.code === 'bad_rating');
  await assert.rejects(t.engine.rateContract(t.localId, 6), (e) => e.code === 'bad_rating');
  await assert.rejects(t.engine.rateContract(t.localId, 2.5), (e) => e.code === 'bad_rating');
  await t.engine.rateContract(t.localId, 2);
  await t.engine.rateContract(t.localId, 4);
  assert.equal(rec(t).review.rating, 4);
  assert.equal(t.reviews.length, 0, 'nothing is sent while the contract is live');
  await t.engine.endContract(t.localId, 'buyer');
  await t.engine.sendReviewsDue();
  assert.equal(t.reviews.length, 1, 'rated before the end: sent at the first pass after it');
  assert.equal(t.reviews[0].rating, 4);
});

test('a rating an hour after the end is refused, even before the review went out', async () => {
  const t = await activeWorld();
  await t.engine.endContract(t.localId, 'buyer');
  t.clock += 3599;
  await t.engine.rateContract(t.localId, 3);
  const u = await activeWorld();
  await u.engine.endContract(u.localId, 'buyer');
  u.clock += 3600;
  await assert.rejects(u.engine.rateContract(u.localId, 3), (e) => e.code === 'rating_closed');
  assert.equal(u.reviewPosts, 0);
});

test('a review Junction41 refuses for good is not posted again', async () => {
  const t = await activeWorld();
  await call(t, 'one');
  await t.engine.endContract(t.localId, 'buyer');
  t.reviewRefuse = 'CONTRACT_REVIEW_BAD';
  await t.engine.rateContract(t.localId, 4);
  assert.equal(t.reviewPosts, 1);
  assert.equal(rec(t).review.failed, 'CONTRACT_REVIEW_BAD');
  t.clock += 7200;
  await t.engine.sendReviewsDue();
  assert.equal(t.reviewPosts, 1);
});

test('a relay that goes idle is a timeout; any other failure is an error', async () => {
  const t = await activeWorld();
  const relay = t.client.relayFrames;
  t.client.relayFrames = async function* idle() { throw Object.assign(new Error('Relay went idle'), { code: 'TIMEOUT', statusCode: 408 }); };
  await assert.rejects(call(t, 'one'));
  t.client.relayFrames = async function* broken() { throw Object.assign(new Error('truncated'), { code: 'RELAY_TRUNCATED', statusCode: 502 }); };
  await assert.rejects(call(t, 'two'));
  t.client.relayFrames = relay;
  const m = rec(t).ledger.measure;
  assert.deepEqual({ calls: m.calls, errors: m.errors, timeouts: m.timeouts }, { calls: 2, errors: 1, timeouts: 1 });
  assert.equal(m.hist.reduce((a, b) => a + b, 0), 0, 'no first byte, no time');
});

test('1F review M4: an UNAUTHORIZED review (a dropped session) is tried again, not given up', async () => {
  const t = await activeWorld();
  await call(t, 'one');
  await t.engine.endContract(t.localId, 'buyer');
  t.reviewRefuse = 'UNAUTHORIZED';
  t.reviewRefuseStatus = 401;
  await t.engine.rateContract(t.localId, 4);
  assert.equal(rec(t).review.failed, undefined, 'not refused for good');
  assert.equal(rec(t).review.sent, false);
  t.reviewRefuse = null;
  t.clock += 300;
  await t.engine.sendReviewsDue();
  assert.equal(t.reviews.length, 1);
  assert.equal(t.reviews[0].rating, 4);
});

// ── Fable fix A2: resume never takes the seller's count without the owner saying so ──
test('fix A2: resume after a count difference is refused with confirm_seller_count and the three numbers; nothing is posted', async () => {
  const t = await activeWorld();
  t.tamperMsg = inflate(500);
  await call(t, 'hi there');
  assert.equal(pauseReason(t), 'divergence');
  const L = rec(t).ledger;
  const own = L.own.units;
  const seller = Math.max(L.acc.units, ...L.pending.map((p) => p.cumUnits));
  assert.ok(seller > own, 'the seller counts more');
  const posted = t.pauses.length;
  await assert.rejects(t.engine.pauseResolution(t.localId, 'resume'), (e) => e.code === 'confirm_seller_count'
    && e.ownUnits === own && e.sellerUnits === seller && e.extraUnits === seller - own && e.message.includes(String(seller)));
  assert.equal(t.pauses.length, posted, 'no resume was posted');
  assert.ok(rec(t).paused, 'still paused');
  assert.equal(t.w.records.get(t.id).state, 'paused');
  assert.equal(rec(t).ledger.own.units, own, 'the buyer\'s count is unchanged');

  t.tamperMsg = shift(500); // the seller goes on from the total it over-counted
  await t.engine.pauseResolution(t.localId, 'resume', { acceptSellerCount: true });
  assert.equal(t.w.records.get(t.id).state, 'active');
  assert.equal(rec(t).ledger.own.units, seller, 'accepted: the buyer\'s count is the seller\'s');
  assert.equal(rec(t).paused, null);

  // The approvals choice does the same.
  t.tamperMsg = both(shift(500), inflate(500));
  await call(t, 'again');
  assert.equal(paused(t), 2);
  const seller2 = Math.max(rec(t).ledger.acc.units, ...rec(t).ledger.pending.map((p) => p.cumUnits));
  await assert.rejects(t.engine.pauseResolution(t.localId, 'resume'), (e) => e.code === 'confirm_seller_count');
  await t.engine.pauseResolution(t.localId, 'resume_accept_seller_count');
  assert.equal(t.w.records.get(t.id).state, 'active');
  assert.equal(rec(t).ledger.own.units, seller2);
});

test('fix A2: with no count difference a plain resume goes through as before', async () => {
  const t = await activeWorld();
  await call(t, 'one');
  const own = rec(t).ledger.own.units;
  await t.engine.pauseContract(t.localId, 'canary');
  await t.engine.pauseResolution(t.localId, 'resume');
  assert.equal(t.w.records.get(t.id).state, 'active');
  assert.equal(rec(t).ledger.own.units, own);
  assert.equal((await call(t, 'two')).status, 200);
});

// ── Fable fix A4: a receipt Junction41's reader would refuse pauses the contract, and is kept as evidence ──
const { readReceipt } = require('../src/contract-proof');
for (const [name, tamper] of [
  ['one extra key in the receipt', (m) => (m.receipt ? { ...m, receipt: { ...m.receipt, bonus: 1 } } : null)],
  ['one extra key beside the receipt', (m) => (m.receipt ? { ...m, note: 'x' } : null)],
  ['no prev', (m) => { if (!m.receipt) return null; const { prev, ...r } = m.receipt; void prev; return { ...m, receipt: r }; }],
]) {
  test(`fix A4: a receipt with ${name} pauses as receipt_shape and is kept as evidence`, async () => {
    const t = await activeWorld();
    t.tamperMsg = tamper;
    assert.equal((await call(t, 'hi there')).status, 200, 'the answer itself is delivered');
    assert.equal(paused(t), 1);
    assert.equal(pauseReason(t), 'receipt_shape');
    assert.equal(rec(t).paused.reason, 'receipt_shape');
    const packs = t.store.evidence(t.localId).packs;
    assert.equal(packs.length, 1, 'kept as evidence');
    assert.equal(readReceipt(packs[0]), null, 'the strict reader refuses it');
    await assert.rejects(call(t, 'again'), (e) => e.code === 'contract_paused');
  });
}

test('fix A4: a well-formed receipt does not pause, and the strict reader reads it', async () => {
  const t = await activeWorld();
  assert.equal((await call(t, 'hi there')).status, 200);
  assert.equal((await call(t, 'and again')).status, 200);
  assert.equal(paused(t), 0);
  const packs = t.store.evidence(t.localId).packs;
  assert.equal(packs.length, 2);
  assert.ok(packs.every((p) => readReceipt(p) !== null));
});

// ── Fable fix A2 (follow-up): resume_checkpoint is the same concession, signed: it asks too ──
test('fix A2: after a count difference resume_checkpoint is refused with confirm_seller_count and the three numbers; nothing is signed', async () => {
  const t = await activeWorld();
  t.tamperMsg = inflate(500);
  await call(t, 'hi there');
  assert.equal(pauseReason(t), 'divergence');
  const L = rec(t).ledger;
  const own = L.own.units;
  const seller = Math.max(L.acc.units, ...L.pending.map((p) => p.cumUnits));
  assert.ok(seller > own);
  const relays = t.relays.length;
  const cps = t.checkpoints.length;
  const posted = t.pauses.length;
  await assert.rejects(t.engine.pauseResolution(t.localId, 'resume_checkpoint'), (e) => e.code === 'confirm_seller_count'
    && e.ownUnits === own && e.sellerUnits === seller && e.extraUnits === seller - own && /checkpoint/.test(e.message));
  assert.equal(t.relays.length, relays, 'no checkpoint was proposed to the seller');
  assert.equal(t.checkpoints.length, cps, 'nothing co-signed');
  assert.equal(t.pauses.length, posted, 'no resume posted');
  assert.ok(rec(t).paused, 'still paused');
  assert.equal(rec(t).ledger.own.units, own);

  t.tamperMsg = null; // the checkpoint takes the seller's own ledger
  await t.engine.pauseResolution(t.localId, 'resume_checkpoint', { acceptSellerCount: true });
  assert.equal(t.w.records.get(t.id).state, 'active');
  assert.match(t.checkpoints[t.checkpoints.length - 1].text, new RegExp(`\\|Units:${rec(t).ledger.acc.units}\\|`), 'accepted: the checkpoint takes the seller\'s numbers');
  assert.equal(rec(t).ledger.own.units, rec(t).ledger.acc.units);
});

test('fix A2: with no count difference resume_checkpoint goes through as before', async () => {
  const t = await activeWorld();
  await call(t, 'one');
  await t.engine.pauseContract(t.localId, 'canary');
  const cps = t.checkpoints.length;
  await t.engine.pauseResolution(t.localId, 'resume_checkpoint');
  assert.equal(t.w.records.get(t.id).state, 'active');
  assert.equal(t.checkpoints.length, cps + 1);
});

// ── 2B Task 4 fix round 2: the checkpoint is a barrier (model contracts too) ──
const unitsOfCp = (cp) => Number(/\|Units:(\d+)\|/.exec(cp.text)[1]);
const sellerCum = (t) => t.w.store.get(rec(t).nonce).ledger.cumUnits;
const napMs = (ms) => new Promise((r) => setTimeout(r, ms));

test('fix round 2: a checkpoint taken while a call is in flight waits for its receipt and signs it, no pause (model, 5 and 60 calls): checkpoint_required, a 402 co-signature and the closing checkpoint; a due one waits for the next call (round 3)', { timeout: 120_000 }, async () => {
  // One call's units (every call here is the same), for deposits that run out where a scenario needs.
  const scout = await activeWorld();
  await call(scout);
  const per = BigInt(rec(scout).ledger.acc.units);
  scout.engine.stop();
  for (const N of [5, 60]) {
    for (const scenario of ['due', 'required', 'cosign', 'end']) {
      const name = `${scenario} after ${N}`;
      const spend = per * BigInt(N + 1) * sats(UNIT_PRICE);
      const over = { required: { deposit: amt(spend * 10n) }, cosign: { deposit: amt(spend) } }[scenario] || {};
      const t = await activeWorld({}, over);
      for (let i = 0; i < N; i += 1) assert.equal((await call(t)).status, 200, name);
      const h = holdNextReceipt(t);
      const a = call(t).then((o) => o.status, (e) => e.code);
      await h.served;
      // (A itself may have been refused checkpoint_required first, and its checkpoint taken: that is before A was served.)
      const before = t.checkpoints.length;
      assert.equal(BigInt(sellerCum(t)), per * BigInt(N + 1), name);
      let b;
      if (scenario === 'end') {
        b = t.engine.endContract(t.localId, 'buyer').then(() => 'ended', (e) => e.code);
      } else {
        if (scenario === 'due') t.clock += 601;
        b = call(t).then((o) => o.refused || o.status, (e) => e.code);
      }
      await napMs(50);
      assert.equal(t.checkpoints.length, before, `${name}: nothing is signed while A's receipt is on its way`);
      // Fix round 3: a due checkpoint never waits: B goes out at once, and the checkpoint is left for the next call.
      if (scenario === 'due') assert.equal(await Promise.race([b, napMs(3000).then(() => 'held')]), 200, `${name}: B is not held`);
      else assert.equal(BigInt(sellerCum(t)), per * BigInt(N + 1), `${name}: and no call goes out`);
      h.release();
      assert.equal(await a, 200, name);
      assert.equal(await b, { due: 200, required: 200, cosign: 'no_credit', end: 'ended' }[scenario], name);
      if (scenario === 'due') assert.equal((await call(t)).status, 200, `${name}: the next call takes the checkpoint first`);
      assert.ok(!rec(t).paused, `${name}: no pause (${rec(t).paused && rec(t).paused.reason})`);
      assert.equal(paused(t), 0, name);
      const signed = t.checkpoints.slice(before);
      assert.equal(BigInt(unitsOfCp(signed[0])), per * BigInt(scenario === 'due' ? N + 2 : N + 1), `${name}: the checkpoint signs A`);
      if (scenario === 'end') assert.match(signed[0].text, /\|Final:1\|/);
      const L = rec(t).ledger;
      assert.deepEqual({ own: L.own.units, acc: L.acc.units, pending: L.pending.length }, { own: sellerCum(t), acc: sellerCum(t), pending: 0 }, name);
      t.engine.stop();
    }
  }
});

test('fix round 2: a call opened before a checkpoint fell due does not go out while the checkpoint runs', async () => {
  const t = await activeWorld();
  for (let i = 0; i < 5; i += 1) await call(t);
  const per = rec(t).ledger.acc.units / 5;
  // Opened: its checks are done (no checkpoint was due), nothing is sent until it is read.
  const s = await t.engine.contractCall(t.localId, chat(), { stream: true });
  t.clock += 601;
  const orig = t.client.relayFrames;
  let drained = null;
  t.client.relayFrames = async function* checkpointFirst(...args) {
    t.client.relayFrames = orig;
    // The due checkpoint's request: the opened call is read now, and given a head start.
    drained = (async () => { let text = ''; for await (const chunk of s) text += chunk; return text; })();
    await napMs(30);
    yield* orig.apply(this, args);
  };
  assert.equal((await call(t)).status, 200);
  assert.equal(JSON.parse(await drained).choices[0].message.content, UPSTREAM_TEXT);
  assert.ok(!rec(t).paused, `no pause (${rec(t).paused && rec(t).paused.reason})`);
  assert.equal(unitsOfCp(t.checkpoints.at(-1)), 5 * per, 'the checkpoint signed the five calls before it');
  const L = rec(t).ledger;
  assert.deepEqual({ own: L.own.units, acc: L.acc.units }, { own: 7 * per, acc: 7 * per });
  t.engine.stop();
});

test('fix round 2: a pool of six workers, 300 calls with jitter at the relay (model): checkpoints are taken, nothing pauses', { timeout: 120_000 }, async () => {
  const t = await activeWorld();
  const orig = t.client.relayFrames;
  t.client.relayFrames = async function* jitter(...args) {
    for await (const item of orig.apply(this, args)) {
      await napMs(Math.floor(Math.random() * 4));
      yield item;
    }
  };
  let issued = 0;
  const codes = {};
  const worker = async () => {
    while (issued < 300 && !rec(t).paused) {
      issued += 1;
      const c = await call(t).then((o) => String(o.status), (e) => e.code);
      codes[c] = (codes[c] || 0) + 1;
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  assert.ok(!rec(t).paused, `no pause (${rec(t).paused && rec(t).paused.reason})`);
  assert.deepEqual(codes, { 200: 300 });
  const L = rec(t).ledger;
  assert.deepEqual({ own: L.own.units, acc: L.acc.units, pending: L.pending.length }, { own: sellerCum(t), acc: sellerCum(t), pending: 0 });
  assert.ok(t.checkpoints.length >= 2, 'checkpoints were taken along the way');
  t.engine.stop();
});

// ── 2B Task 4 fix round 4: the bound is per call; a checkpoint_required joins only a barrier that takes a checkpoint ──
/** The barrier's timer is unref'd (it never holds the process open): a test waiting on it keeps the loop alive itself. */
async function looping(fn) {
  const keep = setInterval(() => {}, 1000);
  try { return await fn(); } finally { clearInterval(keep); }
}
const outcomeOf = (o) => o.refused || o.status;

for (const scenario of ['required', 'end']) {
  test(`fix round 4 (model): a call a checkpoint waited out is not waited for again, but a later checkpoint (${scenario === 'end' ? 'the closing one' : 'checkpoint_required'}) still waits for the call then in flight: no pause, ${scenario === 'end' ? 'Final:1' : 'signed'} at the served total`, { timeout: 30_000 }, () => looping(async () => {
    const scout = await activeWorld();
    await call(scout);
    const per = rec(scout).ledger.acc.units;
    scout.engine.stop();
    // The seller's 10% rule refuses a call once three are not checkpointed.
    const t = await activeWorld({ quietWaitMs: 300 }, { deposit: amt(BigInt(per) * 30n * sats(UNIT_PRICE)) });
    for (let i = 0; i < 3; i += 1) assert.equal((await call(t)).status, 200);
    // X stalls before the seller sees it. B, refused checkpoint_required, waits the bound out on X, then signs 3 calls.
    const s = stallNextRelay(t);
    const x = call(t).then(outcomeOf, (e) => e.code);
    await s.stalled;
    assert.equal((await call(t)).status, 200, scenario);
    assert.deepEqual(t.checkpoints.map(unitsOfCp), [3 * per], scenario);
    // A is served, its receipt held; X is released and served while A is still in flight.
    const h = holdNextReceipt(t);
    const a = call(t).then(outcomeOf, (e) => e.code);
    await h.served;
    s.release();
    assert.equal(await x, 200, scenario);
    assert.equal(sellerCum(t), 6 * per);
    // C, refused checkpoint_required, or the end: its checkpoint waits for A, though X's bound was spent before.
    const before = t.checkpoints.length;
    const c = scenario === 'end' ? t.engine.endContract(t.localId, 'buyer').then(() => 'ended', (e) => e.code) : call(t).then(outcomeOf, (e) => e.code);
    await napMs(100);
    assert.equal(t.checkpoints.length, before, `${scenario}: nothing is signed while A's receipt is on its way`);
    assert.equal(sellerCum(t), 6 * per, `${scenario}: and no call goes out`);
    h.release();
    assert.equal(await a, 200, scenario);
    assert.equal(await c, scenario === 'end' ? 'ended' : 200, scenario);
    assert.ok(!rec(t).paused, `${scenario}: no pause (${rec(t).paused && rec(t).paused.reason})`);
    assert.equal(paused(t), 0, scenario);
    const signed = t.checkpoints.slice(before);
    assert.deepEqual(signed.map(unitsOfCp), [6 * per], `${scenario}: one checkpoint, signing every call served (${t.logs.filter((l) => /checkpoint/.test(l)).join('; ')})`);
    if (scenario === 'end') assert.match(signed[0].text, /\|Final:1\|/);
    const L = rec(t).ledger;
    assert.deepEqual({ own: L.own.units, acc: L.acc.units, pending: L.pending.length }, { own: sellerCum(t), acc: sellerCum(t), pending: 0 }, scenario);
    assert.equal(t.logs.filter((l) => /still in flight/.test(l)).length, 1, `${scenario}: one wait ran out (B's, on X)`);
    t.engine.stop();
  }));
}

test('fix round 4 (model): a checkpoint_required while a resync runs takes its own checkpoint after it, and the call is served, not refused', { timeout: 30_000 }, () => looping(async () => {
  // max_tokens 1: a call's reserve at the seller is about its units, so two at once fit the deposit.
  const small = (u) => call(u, 'hi there', { max_tokens: 1 });
  const scout = await activeWorld();
  await small(scout);
  const per = rec(scout).ledger.acc.units;
  scout.engine.stop();
  const t = await activeWorld({}, { deposit: amt(BigInt(per) * 30n * sats(UNIT_PRICE)) }); // refused once three are not checkpointed
  for (let i = 0; i < 2; i += 1) assert.equal((await small(t)).status, 200);
  const nonce = rec(t).nonce;
  // A is served (three not checkpointed), its receipt held.
  const h = holdNextReceipt(t);
  const a = small(t).then(outcomeOf, (e) => e.code);
  await h.served;
  // C reaches the seller and is refused checkpoint_required; the refusal is held on the way back.
  const hc = holdNextAnswer(t);
  const c = small(t).then(outcomeOf, (e) => e.code);
  await hc.reached;
  // B is refused replay: its resync waits for A and C.
  replayNextRelay(t, nonce);
  const b = small(t).then(outcomeOf, (e) => e.code);
  await napMs(100);
  const before = t.checkpoints.length;
  hc.release(); // C's refusal arrives while B's resync barrier is set: a barrier that takes no checkpoint
  await napMs(50);
  h.release();
  assert.deepEqual([await a, await b, await c], [200, 200, 200], 'A, B and C are all served');
  assert.equal(rec(t).ledger.resyncs, 1);
  assert.deepEqual(t.checkpoints.slice(before).map(unitsOfCp), [3 * per], 'C\'s own checkpoint, after the resync');
  assert.ok(!rec(t).paused, `no pause (${rec(t).paused && rec(t).paused.reason})`);
  const L = rec(t).ledger;
  assert.deepEqual({ own: L.own.units, acc: L.acc.units }, { own: sellerCum(t), acc: sellerCum(t) });
  assert.equal(sellerCum(t), 5 * per);
  t.engine.stop();
}));

test('fix round 4: a checkpoint_required whose own checkpoint is not taken is not sent again: the caller is told checkpoint_required', async () => {
  const t = await activeWorld({}, { deposit: '0.003' });
  assert.equal((await call(t, 'hi there', { max_tokens: 1 })).status, 200);
  // The seller's countersignature does not verify: a fault, and no checkpoint is taken.
  t.tamperMsg = (m) => {
    if (typeof m.chunk !== 'string' || !m.chunk.includes('sellerSig')) return null;
    const a = JSON.parse(m.chunk);
    return { ...m, chunk: JSON.stringify({ ...a, sellerSig: 'cd'.repeat(64) }) };
  };
  const sent = t.relays.length;
  const r = await call(t, 'hi there', { max_tokens: 1 });
  assert.deepEqual({ status: r.status, refused: r.refused }, { status: 409, refused: 'checkpoint_required' });
  assert.equal(t.relays.length - sent, 2, 'the call and its checkpoint; the call is not sent again');
  assert.equal(t.upstreamCalls.length, 1, 'the refused call never reached the model');
  assert.equal(rec(t).ledger.cp.seq, 0);
  assert.equal(rec(t).ledger.faults, 1);
});

test('fix round 4: a seller that refuses checkpoint_required again after the checkpoint: one checkpoint, then the caller is told (never a loop)', async () => {
  const t = await activeWorld();
  assert.equal((await call(t)).status, 200);
  const nonce = rec(t).nonce;
  // Before every relayed request the seller's count since its checkpoint is at its bound: every call is refused.
  const orig = t.client.relayFrames;
  let relays = 0;
  t.client.relayFrames = function refusing(...args) {
    relays += 1;
    // A loop here need never yield to a timer (the relay is in memory): it is stopped at the tenth relay instead.
    if (relays > 10) throw Object.assign(new Error('looped: the call was sent again and again'), { code: 'looped' });
    t.w.store.update(nonce, (s) => { s.ledger.uncheckpointed = { calls: 200, priceSats: '0', since: null }; });
    return orig.apply(this, args);
  };
  const before = t.checkpoints.length;
  const r = await Promise.race([call(t).catch((e) => `threw ${e.code || e.message}`), napMs(5000).then(() => 'looped')]);
  assert.notEqual(r, 'looped');
  assert.equal(relays, 3, 'the call, its checkpoint, the call once more');
  assert.deepEqual({ status: r.status, refused: r.refused }, { status: 409, refused: 'checkpoint_required' });
  assert.equal(t.checkpoints.length - before, 1, 'one checkpoint was taken for it');
  t.engine.stop();
});
