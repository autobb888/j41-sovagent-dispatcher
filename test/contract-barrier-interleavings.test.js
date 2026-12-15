'use strict';
// 2B Task 4 fix round 4: every interleaving of the buyer's checkpoint barrier, at small N.
//
// The barrier is the engine's own (createCheckpointBarrier in src/access-contract-buyer.js: the engine calls nothing
// else for these rules), driven under a deterministic scheduler and a fake clock. Around it, a small model of one data
// contract (one unit an answered query, no band), with the engine's paths into the barrier:
//   - three content calls, each:  start (bar.enter, with the engine's paused/live check) → seller-settle (the seller
//     serves it: its count + 1) → receipt-arrive (bar.leave, then the buyer settles the receipt, no await between, as
//     callAttempts does). Or it ends without a receipt (2B final fix wave, I3): its receipt is lost after the seller
//     served it (lose), or the seller never served it (fail). The buyer cannot tell the two apart, so each adds one to
//     its unreceipted allowance (then bar.leave, no await between, as callAttempts does);
//   - two barriers, each one of checkpoint_required (bar.required), 402 (bar.joinAny 'cosign', the seller's proposal at
//     its totals when it refused), close (the contract ends, its pause is cleared, then bar.exclusive 'checkpoint',
//     Final:1), due (bar.due) or resync (bar.exclusive 'resync'); each barrier's answer from the seller is an event;
//   - the expiry of the bound: the fake timer a waiting barrier armed (the clock moves to its end when it fires).
// Every ordering of these events is run (each from a fresh barrier and model, replaying a prefix: a depth-first search of
// the schedule tree), up to the calls being alike: the calls start in order, two barriers of one kind are triggered in
// order, and of the calls in flight not yet served with the same mark only the first is served (or fails) next; any
// other choice is the same ordering with the calls' names swapped. Once the contract is paused or ended, a call not yet
// started is started at once (its check refuses it whenever it passes the gate, and it touches nothing else).
// After every event (once all promises have run) and at the end of each ordering, it checks:
//   - no call starts while a barrier is set;
//   - no barrier waits when every call in flight is one a barrier waited out (or none is in flight);
//   - a barrier goes ahead with a call in flight that it waits for only after its own bound passed (no stale bound);
//     every bound is armed whole (quietWaitMs);
//   - a due checkpoint never waits: taken at once, or left to the next call when anything is in flight or a barrier set;
//   - nothing is signed above the units the seller served, or above the buyer's own count + its unreceipted allowance
//     (the engine's own dataCeiling and spendUnreceipted); the two together are always the calls that have ended;
//   - an honest seller is never refused at a checkpoint or a 402, and the closing checkpoint is always made, unless a call
//     a barrier waited out had been served with its receipt still on its way when the comparison was made (the bound's
//     accepted risk). With no expiry in an ordering, whatever was lost, the closing checkpoint signs Final:1 at the served
//     total; and nothing pauses, but for a lost receipt found by the receipt after it (receipt_skipped) or by a resync,
//     which signs nothing and keeps to the buyer's own count;
//   - a checkpoint_required has a checkpoint taken for it (after its refusal), unless the contract was paused or ended;
//   - no receipt goes backwards, unless it was waited out and its unit already paid for out of the allowance; none is
//     skipped, unless one before it was lost; the barrier's count in flight is the model's;
//   - every ordering ends: every call and barrier done, no barrier set, no timer armed (no deadlock).
//
// How many calls (2B final fix wave, M14): `npm test` runs TWO content calls with the two barriers (every ordering, a few
// CPU-seconds; it kills every barrier mutant the three-call run kills). Set J41_BARRIER_THREE_CALLS=1 to run THREE (about
// 2.3 million orderings, several CPU-minutes), e.g. before changing createCheckpointBarrier:
//   J41_BARRIER_THREE_CALLS=1 node --test test/contract-barrier-interleavings.test.js
const os = require('node:os');
const assert = require('node:assert/strict');
const { Worker, isMainThread, parentPort } = require('node:worker_threads');
// The orderings run in worker threads (this file, loaded again): only the main thread declares the test.
const test = isMainThread ? require('node:test') : null;

const { createCheckpointBarrier, signsUnlessStopped, dataCeiling, spendUnreceipted } = require('../src/access-contract-buyer');

const N = 'ab'.repeat(32); // the contract's nonce
const Q = 60_000; // the bound (QUIET_WAIT_MS)
/** Two content calls by default; three with J41_BARRIER_THREE_CALLS=1 (the header). Worker threads inherit the env. */
const THREE_CALLS = process.env.J41_BARRIER_THREE_CALLS === '1';
const CALLS = THREE_CALLS ? 3 : 2;
const KINDS = ['required', '402', 'close', 'due', 'resync'];
const flush = () => new Promise((resolve) => setImmediate(resolve));

class Violation extends Error {}

/** One ordering's world: the barrier, the seller, the buyer's ledger, and the actors. */
function world(kinds) {
  const m = {
    step: 0, tick: 0, clock: 0,
    seller: { served: 0, seq: 0 }, // the seller's count and its last checkpoint
    // The buyer's ledger: its own count and allowance (as the engine keeps them), the seller's settled totals, its checkpoint.
    L: { own: { units: 0 }, unreceipted: 0, unreceiptedPaid: 0 }, acc: 0, pending: [], cpSeq: 0,
    paused: null, ended: false, final: null, finalFailed: false, signed: [],
    running: 0, lastFireTick: -1, lastFinishTick: -1, expiries: 0,
    timers: [], answers: [],
    calls: Array.from({ length: CALLS }, (_, i) => ({ i, state: 'idle', token: null, served: false, cum: null, waitedOut: false })),
    barriers: kinds.map((kind, j) => ({ j, kind, state: 'idle', signedBefore: null, busy: null, invokedAt: null, result: undefined })),
  };
  const fail = (why) => { throw new Violation(why); };
  const bar = createCheckpointBarrier({
    quietWaitMs: Q,
    nowMs: () => m.clock,
    log: () => {},
    setTimer(fn, ms) {
      if (ms !== Q) fail(`a bound armed for ${ms} ms, not the whole ${Q} ms`);
      const tm = { fn, ms, at: m.clock, cleared: false, fired: false };
      m.timers.push(tm);
      return tm;
    },
    clearTimer(tm) { if (tm) tm.cleared = true; },
  });
  const armed = () => m.timers.filter((tm) => !tm.cleared && !tm.fired);
  const flying = () => m.calls.filter((c) => c.state === 'flying');
  /** The calls a barrier waits for: in flight and not waited out (the model's own marks, set as each bound fires). */
  const owed = () => flying().filter((c) => !c.waitedOut);

  // ── the seller's answers and the buyer's checks (the engine's checkpointNow, cosignNow, resyncNow, totalsFault) ──
  const answer = () => new Promise((resolve) => { m.answers.push(resolve); });
  const lost = () => m.calls.filter((c) => c.state === 'lost');
  /** pause() leaves an ended contract as it is, and one already paused. */
  const pause = (why) => { if (!m.ended && !m.paused) m.paused = why; };
  /**
   * A data total above what the buyer stands behind: a divergence. At a checkpoint or a 402 only allowed when a
   * waited-out call's receipt is on its way; at a resync, which keeps to the buyer's own count, also after a loss.
   */
  function divergence(what, { final = false, atResync = false } = {}) {
    const late = flying().filter((c) => c.waitedOut && c.served);
    if (!late.length && !(atResync && lost().length)) {
      fail(`an honest seller refused: ${what} (seller ${m.seller.served}, own ${m.L.own.units}, unreceipted ${m.L.unreceipted})`);
    }
    if (final) m.finalFailed = true; // the closing checkpoint is not made
    pause('divergence');
    return false;
  }
  /** What the buyer signs, it stands behind; above its own count, it spends the allowance. Returns what it spent. */
  function buyerSigned(units) {
    const most = m.L.own.units + m.L.unreceipted;
    if (units > most) fail(`signed ${units}, above the buyer's own count and allowance ${most}`);
    const paid = spendUnreceipted(m.L, units);
    if (m.L.own.units < units) fail(`signed ${units}, and the buyer's own count stayed at ${m.L.own.units}`);
    if (m.L.own.units + m.L.unreceipted !== most) fail('spending the allowance changed what the buyer stands behind');
    return paid;
  }
  function sign(units, final) {
    if (units > m.seller.served) fail(`signed ${units}, above the ${m.seller.served} units served`);
    buyerSigned(units);
    m.cpSeq = Math.max(m.cpSeq, m.seller.seq) + 1;
    m.seller.seq = m.cpSeq;
    m.acc = units;
    m.pending = [];
    m.signed.push({ units, final, tick: m.tick });
    if (final) m.final = units;
    return true;
  }
  /** The buyer proposes its settled totals; the seller answers at its count then (a mismatch: its count, checked). */
  const checkpoint = (final) => async () => {
    // 2B final fix wave (M2): once the contract has ended, only its closing checkpoint begins (no Final:0 on an ended
    // contract). One begun before the end may finish after it: it signs a count the buyer agrees with.
    if (m.ended && !final) fail('a Final:0 checkpoint begun after the end');
    if (m.acc > m.L.own.units) fail('the settled totals passed the buyer\'s own count');
    const proposed = m.acc;
    await answer();
    const s = m.seller.served;
    if (s !== proposed && s > dataCeiling(m.L)) return divergence(final ? 'the closing checkpoint' : 'a checkpoint', { final });
    return sign(s, final);
  };
  const cosign = (proposal) => async () => {
    if (m.ended) fail('a 402 co-signature begun after the end');
    if (proposal.seq <= m.cpSeq) return false; // a checkpoint was taken since the seller refused: not co-signed
    if (proposal.units > dataCeiling(m.L)) return divergence('a 402 proposal');
    if (proposal.units > m.seller.served) fail('a proposal above the units served');
    m.cpSeq = proposal.seq;
    if (buyerSigned(proposal.units) > 0) { m.acc = proposal.units; m.pending = []; }
    await answer(); // the countersignature reaches the seller
    m.seller.seq = Math.max(m.seller.seq, proposal.seq);
    m.signed.push({ units: proposal.units, final: false, tick: m.tick, cosign: true });
    return true;
  };
  const resync = () => async () => {
    await answer();
    const s = m.seller.served;
    if (s > m.L.own.units) return divergence('a resync', { atResync: true });
    m.acc = s;
    m.pending = [];
    return undefined;
  };
  /**
   * The engine's own guard (checkpoint_required, 402: signsUnlessStopped, 2B final fix wave M2), read against the model's
   * contract: paused, or ended (no longer live).
   */
  const unlessPaused = (fn) => signsUnlessStopped(() => ({ paused: m.paused, state: m.ended ? 'ended' : 'active' }), fn);

  /** Every barrier's fn, as the barrier runs it: the moment it goes ahead is checked. */
  const proceeds = (b, fn) => async () => {
    if (m.running) fail('two barriers at once on one contract');
    if (b.invokedAt === null) b.invokedAt = m.step;
    if (owed().length && !(m.lastFireTick > m.lastFinishTick)) {
      fail(`barrier ${b.j} (${b.kind}) went ahead with call(s) ${owed().map((c) => c.i)} in flight, before its own bound passed`);
    }
    m.running += 1;
    try {
      return await fn();
    } finally {
      m.running -= 1;
      m.tick += 1;
      m.lastFinishTick = m.tick;
    }
  };

  // ── the buyer settles a receipt (the engine's settleCounts, for data) ──
  function settle(c) {
    m.L.own = { units: m.L.own.units + 1 };
    if (c.cum - 1 < m.acc) {
      // Waited out by a barrier, and a query never served was taken for it: its unit is signed already.
      if (!(c.waitedOut && m.L.unreceiptedPaid > 0)) fail(`call ${c.i}'s receipt goes backwards (${c.cum} after ${m.acc})`);
      pause('receipt_backwards');
    } else {
      m.pending.push(c.cum);
      for (let i; (i = m.pending.indexOf(m.acc + 1)) >= 0;) { m.acc += 1; m.pending.splice(i, 1); }
    }
    skipped();
  }
  /** The engine: a receipt still waiting for its predecessor once nothing is in flight. Only after a lost receipt. */
  function skipped() {
    if (bar.inFlight(N) || !m.pending.length || m.paused) return;
    if (!lost().length) fail('receipt_skipped');
    pause('receipt_skipped');
  }
  /** The call ended without its receipt: counted before it leaves the barrier, no await between (callAttempts). */
  function unreceipted(c, state) {
    m.L.unreceipted += 1;
    c.state = state;
    bar.leave(N, c.token);
    skipped();
  }

  // ── the events ──
  function enabled() {
    const ev = [];
    for (const c of m.calls) {
      if (c.state === 'idle' && m.calls.slice(0, c.i).every((x) => x.state !== 'idle')) {
        // Paused or ended: it can only be stopped, whenever it starts; started at once, the one choice.
        const inert = Boolean(m.paused || m.ended);
        ev.push({ name: `${inert ? 'stop' : 'start'}${c.i}`, inert, run: () => {
          c.state = 'entering';
          bar.enter(N, () => {
            if (bar.isSet(N)) fail(`call ${c.i} started while a barrier is set`);
            if (m.paused || m.ended) throw Object.assign(new Error('stopped'), { stopped: true });
          }).then((token) => { c.token = token; c.state = 'flying'; }, (e) => {
            if (e instanceof Violation) throw e;
            c.state = 'stopped';
          }).catch((e) => { m.violation = m.violation || e; });
        } });
      }
      // Calls in flight, not served, with the same mark are alike: only the first of them is served (or fails) next.
      const first = !m.calls.some((x) => x.i < c.i && x.state === 'flying' && !x.served && x.waitedOut === c.waitedOut);
      if (c.state === 'flying' && !c.served && m.final === null && first) {
        ev.push({ name: `serve${c.i}`, sync: true, run: () => { m.seller.served += 1; c.cum = m.seller.served; c.served = true; } });
      }
      if (c.state === 'flying' && c.served) {
        ev.push({ name: `recv${c.i}`, run: () => { c.state = 'done'; bar.leave(N, c.token); settle(c); } });
        ev.push({ name: `lose${c.i}`, run: () => unreceipted(c, 'lost') });
      }
      if (c.state === 'flying' && !c.served && first) ev.push({ name: `fail${c.i}`, run: () => unreceipted(c, 'failed') });
    }
    for (const b of m.barriers) {
      const earlier = m.barriers.slice(0, b.j).filter((x) => x.kind === b.kind);
      if (b.state !== 'idle' || earlier.some((x) => x.state === 'idle')) continue;
      ev.push({ name: `${b.kind}${b.j}`, run: () => trigger(b) });
    }
    if (m.answers.length > 1) fail('two barriers waiting for the seller at once');
    if (m.answers.length) ev.push({ name: 'answer', run: () => m.answers.shift()() });
    const tms = armed();
    if (tms.length > 1) fail('two bounds armed at once');
    if (tms.length) {
      ev.push({ name: 'expire', run: () => {
        const tm = tms[0];
        tm.fired = true;
        m.clock = Math.max(m.clock, tm.at + tm.ms);
        for (const c of flying()) c.waitedOut = true;
        m.expiries += 1;
        m.tick += 1;
        m.lastFireTick = m.tick;
        tm.fn();
      } });
    }
    return ev;
  }

  function trigger(b) {
    b.state = 'waiting';
    b.signedBefore = m.signed.length;
    let p;
    if (b.kind === 'required') {
      p = bar.required(N, proceeds(b, unlessPaused(checkpoint(false)))).then((took) => {
        if (took !== true && !m.paused && !m.ended) fail(`checkpoint_required ${b.j} got no checkpoint (${took})`);
        if (took === true && m.signed.length === b.signedBefore) fail(`checkpoint_required ${b.j} counted a checkpoint that was not taken for it`);
        return took;
      });
    } else if (b.kind === '402') {
      const proposal = { seq: m.seller.seq + 1, units: m.seller.served };
      p = bar.joinAny(N, 'cosign', proceeds(b, unlessPaused(cosign(proposal))));
    } else if (b.kind === 'close') {
      m.ended = true;
      m.paused = null; // endContract clears the pause, then the closing checkpoint
      p = bar.exclusive(N, 'checkpoint', proceeds(b, checkpoint(true)));
    } else if (b.kind === 'due') {
      if (m.paused || m.ended) { b.state = 'done'; b.result = 'not_open'; return; } // openCall refuses first
      b.busy = bar.inFlight(N) > 0 || bar.isSet(N);
      p = bar.due(N, proceeds(b, checkpoint(false)));
    } else {
      p = bar.exclusive(N, 'resync', proceeds(b, resync()));
    }
    p.then((r) => { b.state = 'done'; b.result = r; }).catch((e) => { m.violation = m.violation || e; });
  }

  /** After every event, once every promise has run. */
  function check() {
    if (m.violation) throw m.violation;
    const ended = m.calls.filter((c) => ['done', 'lost', 'failed'].includes(c.state)).length;
    if (m.L.own.units + m.L.unreceipted !== ended) fail(`the buyer stands behind ${m.L.own.units} + ${m.L.unreceipted}, and ${ended} call(s) have ended`);
    if (bar.inFlight(N) !== flying().length) fail(`the barrier counts ${bar.inFlight(N)} in flight, the model ${flying().length}`);
    const waiting = bar.isSet(N) && !m.running;
    if (waiting && !owed().length) fail('a barrier waits with no call in flight that it waits for (only waited-out ones, or none)');
    if (waiting && !armed().length) fail('a barrier waits with no bound armed');
    for (const b of m.barriers) {
      if (b.kind !== 'due' || b.busy === null) continue;
      if (b.busy && b.invokedAt !== null) fail('a due checkpoint taken while something was in flight or a barrier set');
      if (!b.busy && b.state !== 'idle' && b.invokedAt === null) fail('a due checkpoint waited');
    }
  }

  /** The end of an ordering: nothing left to happen. */
  function end() {
    check();
    const stuck = m.calls.filter((c) => !['done', 'lost', 'failed', 'stopped'].includes(c.state)).map((c) => `call ${c.i} ${c.state}`)
      .concat(m.barriers.filter((b) => b.state !== 'done').map((b) => `barrier ${b.j} ${b.kind} ${b.state}`));
    if (stuck.length || bar.isSet(N) || bar.inFlight(N) || armed().length || m.answers.length) fail(`deadlock: ${stuck.join(', ') || 'a barrier set'}`);
    const close = m.barriers.find((b) => b.kind === 'close');
    if (close && m.final === null && !m.finalFailed) fail('the closing checkpoint neither made nor refused');
    if (m.final !== null && m.final !== m.seller.served) fail(`Final:1 at ${m.final}, the seller served ${m.seller.served}`);
    if (!m.expiries) {
      if (m.paused && !lost().length) fail(`paused ${m.paused} with every receipt within the bound`);
      // I3: whatever was lost, the seller is paid for what it served.
      if (close && m.final !== m.seller.served) fail(`the closing checkpoint at ${m.final}, not the ${m.seller.served} served`);
      if (close && m.L.own.units !== m.seller.served) fail('the buyer\'s own count is not the served total');
    }
    return { expiries: m.expiries, paused: m.paused, final: m.final, finalFailed: m.finalFailed, spent: m.L.unreceiptedPaid };
  }

  return { m, enabled, check, end, step() { m.step += 1; } };
}

/**
 * One ordering: replays the stack's choices, then takes the first event at each new depth, to the end; or, with a
 * depth `cut`, stops when it reaches that depth ({ cut: true }: the stack is then a prefix of the tree, to explore apart).
 */
async function play(kinds, stack, cut = Infinity) {
  const w = world(kinds);
  const trace = [];
  let sync = false;
  try {
    for (let d = 0; ; d += 1) {
      if (!sync) await flush(); // a seller-settle touches no promise: nothing to run before the next look
      w.check();
      const ev = w.enabled();
      if (!ev.length) return w.end();
      const forced = ev.find((x) => x.inert);
      if (forced) { trace.push(forced.name); w.step(); sync = false; forced.run(); d -= 1; continue; }
      if (d === cut) return { cut: true };
      if (d === stack.length) stack.push({ i: 0, n: ev.length });
      else if (stack[d].n !== ev.length) throw new Error(`the replay differs at depth ${d}`);
      const e = ev[stack[d].i];
      trace.push(e.name);
      w.step();
      sync = e.sync === true;
      e.run();
    }
  } catch (e) {
    e.message = `${kinds.join('+')}: ${e.message}\n  ordering: ${trace.join(' ')}`;
    throw e;
  }
}

/**
 * Every ordering under a prefix of the tree (none: the whole tree) for one pair of barrier kinds, depth first:
 * { orderings, withExpiry, paused, finalFailed, spent }. With `cut`, the prefixes at that depth are handed to `onCut` instead
 * (orderings that end before it are counted here).
 */
async function explore(kinds, prefix = [], { cut = Infinity, onCut = null } = {}) {
  const stack = prefix.map((p) => ({ ...p }));
  const tally = { orderings: 0, withExpiry: 0, paused: 0, finalFailed: 0, spent: 0 };
  for (;;) {
    const r = await play(kinds, stack, cut);
    if (r.cut) {
      onCut(stack.map((p) => ({ ...p })));
    } else {
      tally.orderings += 1;
      if (r.expiries) tally.withExpiry += 1;
      if (r.paused) tally.paused += 1;
      if (r.finalFailed) tally.finalFailed += 1;
      if (r.spent) tally.spent += 1;
    }
    while (stack.length > prefix.length && stack[stack.length - 1].i + 1 >= stack[stack.length - 1].n) stack.pop();
    if (stack.length === prefix.length) return tally;
    stack[stack.length - 1].i += 1;
  }
}

const PAIRS = [];
for (let a = 0; a < KINDS.length; a += 1) {
  for (let b = a; b < KINDS.length; b += 1) if (!(KINDS[a] === 'close' && KINDS[b] === 'close')) PAIRS.push([KINDS[a], KINDS[b]]);
}
/** Each pair's tree is cut at this depth, and the subtrees run in worker threads. */
const SPLIT_DEPTH = 4;
const WORKERS = Math.max(1, Math.min(8, os.availableParallelism() - 1));

if (!isMainThread) {
  // A worker: explores the subtrees it is sent, one at a time.
  parentPort.on('message', async ({ kinds, prefix }) => {
    try {
      parentPort.postMessage({ ok: await explore(kinds, prefix) });
    } catch (e) {
      parentPort.postMessage({ error: e.message });
    }
  });
} else {
  // The model's resync returns nothing, as the engine's resyncNow does, so no ordering above tells a kind check from a
  // result check: this one does. A checkpoint_required joins only a checkpoint or a co-signature, whatever a resync
  // returns; it joins a checkpoint that took one, and takes none of its own.
  test('fix round 4: a checkpoint_required never counts a resync as its checkpoint, whatever the resync returns', async () => {
    for (const [kind, joined] of [['resync', false], ['checkpoint', true], ['cosign', true]]) {
      const bar = createCheckpointBarrier({ quietWaitMs: Q });
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const first = bar.exclusive(N, kind, async () => { await gate; return true; });
      let own = 0;
      const required = bar.required(N, async () => { own += 1; return true; });
      release();
      assert.equal(await first, true);
      assert.equal(await required, true, `${kind}: a checkpoint was taken for it`);
      assert.equal(own, joined ? 0 : 1, joined ? `${kind}: joined, and took none of its own` : `${kind}: its own checkpoint, after it`);
      assert.equal(bar.isSet(N), false);
    }
  });

  // Round 3's rule, now the module's: a 402 joins the barrier set, whatever its kind (its checkpoint, or the next 402's
  // fresh proposal, covers this one), and runs its own co-signature only when none is set. The orderings above allow
  // either (a co-signature after a resync is sound too), so this pins it.
  test('fix round 3 (in the module): a 402 joins the barrier set and co-signs nothing of its own; with none set it co-signs', async () => {
    for (const kind of ['checkpoint', 'cosign', 'resync']) {
      const bar = createCheckpointBarrier({ quietWaitMs: Q });
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const first = bar.exclusive(N, kind, async () => { await gate; return true; });
      let own = 0;
      const joined = bar.joinAny(N, 'cosign', async () => { own += 1; return true; });
      release();
      await first;
      assert.equal(await joined, null, `${kind}: joined`);
      assert.equal(own, 0, `${kind}: no co-signature of its own`);
    }
    const bar = createCheckpointBarrier({ quietWaitMs: Q });
    let own = 0;
    assert.equal(await bar.joinAny(N, 'cosign', async () => { own += 1; return true; }), true);
    assert.equal(own, 1, 'none set: its own');
    assert.equal(bar.isSet(N), false);
  });

  test(`fix round 4: every ordering of ${THREE_CALLS ? 'three' : 'two'} calls and two barriers (checkpoint_required, 402, close, due, resync) with the bound's expiry keeps the barrier's rules`, { timeout: 3_600_000 }, async (t) => {
    const per = new Map(PAIRS.map((kinds) => [kinds.join('+'), { orderings: 0, withExpiry: 0, paused: 0, finalFailed: 0, spent: 0 }]));
    const add = (key, r) => { const x = per.get(key); for (const k of Object.keys(x)) x[k] += r[k]; };
    const jobs = [];
    for (const kinds of PAIRS) {
      add(kinds.join('+'), await explore(kinds, [], { cut: SPLIT_DEPTH, onCut: (prefix) => jobs.push({ kinds, prefix }) }));
    }
    const pool = Array.from({ length: Math.min(WORKERS, jobs.length) }, () => new Worker(__filename));
    let failure = null;
    try {
      await Promise.all(pool.map((worker) => new Promise((resolve, reject) => {
        worker.on('error', reject);
        const next = () => {
          const job = failure ? null : jobs.shift();
          if (!job) { resolve(); return; }
          worker.once('message', (msg) => {
            if (msg.error) failure = failure || msg.error;
            else add(job.kinds.join('+'), msg.ok);
            next();
          });
          worker.postMessage(job);
        };
        next();
      })));
    } finally {
      await Promise.all(pool.map((w) => w.terminate()));
    }
    if (failure) assert.fail(failure);
    const totals = { orderings: 0, withExpiry: 0, paused: 0, finalFailed: 0, spent: 0 };
    for (const [key, r] of per) {
      for (const k of Object.keys(totals)) totals[k] += r[k];
      t.diagnostic(`${key.padEnd(16)} ${String(r.orderings).padStart(8)} orderings, ${r.withExpiry} with an expiry, ${r.paused} paused, ${r.finalFailed} closing not made, ${r.spent} paid for a lost receipt`);
    }
    t.diagnostic(`all: ${totals.orderings} orderings (${totals.withExpiry} with an expiry; ${totals.paused} paused, after a lost receipt or past an expired bound; ${totals.finalFailed} closing not made, only past one; ${totals.spent} signed above the own count, out of the allowance), ${WORKERS} worker(s)`);
    // The closing checkpoint is lost only past an expired bound with a waited-out call's receipt on its way (checked at each
    // one): that it happens, and that the allowance is spent, shows the enumeration reaches both.
    assert.ok(totals.paused > 0 && totals.finalFailed > 0, 'the accepted risk past the bound is reached');
    assert.ok(totals.spent > 0, 'a checkpoint signs for a lost receipt');
  });
}
