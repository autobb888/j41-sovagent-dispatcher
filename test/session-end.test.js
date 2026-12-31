'use strict';
// Hire duration (J41 2026-12-06 plan, Task 2): the worker wraps up at the hire's end time, and a
// hire the backend runs without idle pause (lifecycle.idleAutoPause === false) is never paused,
// idled or quiet-closed by the worker.
//
//  - createSessionEndClock: the clock itself, on injected timers (unit).
//  - processJob: the REAL worker loop on node:test mock timers with a fake agent and executor, so
//    the idle gate, the end clock and the session_ending IPC are proven where they are wired.
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { createSessionEndClock, sessionEndVerdict, SESSION_GRACE_MS, MAX_ARM_MS, SESSION_HOLD_PAST_END_MS, SESSION_EXTENSION_WAIT_MS, EXTENSION_WAIT_PAST_END_MS } = require('../src/session-end-clock');

const MIN = 60_000;
const T0 = Date.parse('2026-12-08T10:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

function fakeTimers(start = T0) {
  let now = start;
  const timers = [];
  return {
    now: () => now,
    setTimer: (fn, ms) => { const t = { at: now + ms, fn, ms }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    timers,
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const t = timers[0];
        if (!t || t.at > end) break;
        timers.shift();
        now = t.at;
        t.fn();
        await flush();
      }
      now = end;
      await flush();
    },
  };
}

const quiet = { log() {}, warn() {}, info() {} };

function clockWith(ft, { endsAt, reads, ...rest } = {}) {
  const seen = { reads: 0, ended: [], gone: [], endsAt: [], holds: [] };
  const plan = (reads || []).slice();
  const clock = createSessionEndClock({
    endsAt,
    readJob: async () => {
      seen.reads += 1;
      const next = plan.length > 1 ? plan.shift() : plan[0];
      if (next && next.throws) throw new Error(next.throws);
      return next;
    },
    onEnd: (source) => seen.ended.push(source),
    onGone: (status) => seen.gone.push(status),
    onEndsAt: (ms) => seen.endsAt.push(ms),
    onHold: (ms) => seen.holds.push(ms),
    now: ft.now, setTimer: ft.setTimer, clearTimer: ft.clearTimer, log: quiet,
    ...rest,
  });
  return { clock, seen };
}

const live = (endsAtMs, status = 'in_progress') => ({ status, session: { endsAt: iso(endsAtMs) } });

// ── the clock ──

test('clock: at the end it re-reads; an end that moved later reschedules, the same end wraps up once', async () => {
  const ft = fakeTimers();
  const { clock, seen } = clockWith(ft, {
    endsAt: iso(T0 + 60 * MIN),
    reads: [live(T0 + 90 * MIN), live(T0 + 90 * MIN)],
  });
  clock.start();
  await ft.advance(59 * MIN);
  assert.equal(seen.reads, 0, 'nothing is read before the end');
  await ft.advance(1 * MIN);
  assert.equal(seen.reads, 1, 'read at the end');
  assert.deepEqual(seen.ended, [], 'the end moved later: no wrap-up');
  assert.deepEqual(seen.endsAt, [T0 + 60 * MIN, T0 + 90 * MIN], 'the later end is reported');
  await ft.advance(29 * MIN);
  assert.equal(seen.reads, 1);
  await ft.advance(1 * MIN);
  assert.equal(seen.reads, 2);
  assert.deepEqual(seen.ended, ['timer'], 'wrapped up once, at the new end');
  await ft.advance(600 * MIN);
  assert.deepEqual(seen.ended, ['timer'], 'and never again');
  assert.equal(ft.timers.length, 0);
});

test('clock: the session_ending check (IPC) wraps up at once when the end has not moved and has come', async () => {
  // The backend warns at the end, on its tick: the IPC arrives at or after it.
  const ft = fakeTimers(T0 + 60 * MIN + 2000);
  const { clock, seen } = clockWith(ft, { endsAt: iso(T0 + 60 * MIN), reads: [live(T0 + 60 * MIN)] });
  clock.start();
  await clock.check('ipc');
  assert.deepEqual(seen.ended, ['ipc']);
  assert.equal(ft.timers.length, 0, 'the timer is gone');
});

// ── Final review B-I1: a late or duplicate session_ending never ends a hire early ──
//
// The backend retries a webhook (5 attempts with backoff) and the dispatcher does not dedup. The
// warning for E1 fails once; the worker's own timer at E1 waits on an approved extension; the buyer
// pays and the end moves to E2 (hours on); the retried warning arrives. The re-read end equalled
// the end the clock knew (E2), which read as "not moved" and delivered at once.

test('B-I1 clock: the reviewer\'s probe — the clock knows E2 three hours ahead; an IPC reading E2 does not wrap up', async () => {
  const ft = fakeTimers();
  const e2 = T0 + 3 * 60 * MIN;
  const { clock, seen } = clockWith(ft, { endsAt: iso(e2), reads: [live(e2)] });
  clock.start();
  await clock.check('ipc');
  assert.deepEqual(seen.ended, [], 'not before its end');
  assert.equal(seen.reads, 1, 'the job was re-read');
  assert.equal(ft.timers.length, 1, 're-armed');
  assert.equal(ft.timers[0].at, T0 + Math.min(3 * 60 * MIN, MAX_ARM_MS), 'at the end (in capped steps)');
  await ft.advance(3 * 60 * MIN - 1000);
  assert.deepEqual(seen.ended, []);
  await ft.advance(1000);
  assert.deepEqual(seen.ended, ['timer'], 'wrapped up at the end, once');
});

test('B-I1 clock: a duplicate warning after a paid extension moved the end hours ahead — no delivery until the new end', async () => {
  const ft = fakeTimers();
  const e1 = T0 + 60 * MIN;
  const e2 = e1 + 4 * 60 * MIN;
  const { clock, seen } = extClock(ft, {
    endsAt: iso(e1),
    // E1: unmoved, an approved extension waits; E1 + 4 min: paid, the end is E2; then E2 throughout
    reads: [live(e1), live(e1), live(e1), live(e1), live(e1), live(e1), live(e1), live(e1), live(e1), live(e2)],
    exts: [APPROVED, APPROVED, APPROVED, APPROVED, APPROVED, APPROVED, APPROVED, APPROVED, APPROVED, []],
  });
  clock.start();
  await ft.advance(60 * MIN + 4 * MIN + 30_000);
  assert.deepEqual(seen.ended, []);
  assert.equal(clock.endsAtMs, e2, 'the paid extension moved the end');
  const readsBefore = seen.reads;
  // the retried warning for E1 arrives at E1 + 6 min
  await ft.advance(90_000);
  await clock.check('ipc');
  await clock.check('ipc'); // and once more
  assert.deepEqual(seen.ended, [], 'the late warning does not end the paid hire');
  assert.equal(seen.reads, readsBefore + 2, 'each warning re-read the job');
  await ft.advance(e2 - ft.now() - 1000);
  assert.deepEqual(seen.ended, [], 'not before E2');
  await ft.advance(1000);
  assert.deepEqual(seen.ended, ['timer'], 'at E2, once');
});

test('B-I1 clock: an IPC whose read fails keeps the known end — re-armed there, not delivered; the full retries at the end', async () => {
  const ft = fakeTimers();
  const end = T0 + 2 * 60 * MIN;
  const { clock, seen } = clockWith(ft, {
    endsAt: iso(end),
    reads: [{ throws: 'a' }, { throws: 'b' }, { throws: 'c' }, { throws: 'd' }, live(end)],
    retryMs: 20_000, maxReadFailures: 3,
  });
  clock.start();
  await clock.check('ipc');
  await ft.advance(40_000);
  assert.equal(seen.reads, 3, 'asked the usual number of times');
  assert.deepEqual(seen.ended, [], 'the end already known is two hours on: not delivered');
  assert.equal(ft.timers.length, 1);
  await ft.advance(end - ft.now());
  assert.equal(seen.reads, 4, 'read at the end');
  assert.deepEqual(seen.ended, [], 'one failure at the end is asked again (the count started over)');
  await ft.advance(20_000);
  assert.deepEqual(seen.ended, ['timer']);
});

test('B-I1 clock: a worker clock a little behind the backend\'s — the IPC re-arms at the end and wraps up there', async () => {
  const ft = fakeTimers();
  const end = T0 + 60 * MIN;
  const { clock, seen } = clockWith(ft, { endsAt: iso(end), reads: [live(end)] });
  clock.start();
  await ft.advance(60 * MIN - 10_000); // the backend's warning arrives 10 s before this clock's end
  await clock.check('ipc');
  assert.deepEqual(seen.ended, [], 'not before the end by this clock');
  await ft.advance(10_000);
  assert.deepEqual(seen.ended, ['timer'], 'at the end, 10 s later (the backend closes at end + 10 min)');
});

test('clock: the session_ending check reschedules when the re-read end moved later', async () => {
  const ft = fakeTimers();
  const { clock, seen } = clockWith(ft, {
    endsAt: iso(T0 + 60 * MIN),
    reads: [live(T0 + 120 * MIN), live(T0 + 120 * MIN)],
  });
  clock.start();
  await ft.advance(60 * MIN - 1000);
  await clock.check('ipc');
  assert.deepEqual(seen.ended, []);
  await ft.advance(60 * MIN);
  assert.deepEqual(seen.ended, [], 'not before the new end');
  await ft.advance(1000);
  assert.deepEqual(seen.ended, ['timer']);
});

test('clock: a job the backend already closed is gone, not wrapped up', async () => {
  const ft = fakeTimers();
  const { clock, seen } = clockWith(ft, { endsAt: iso(T0 + 60 * MIN), reads: [{ status: 'delivered', session: { endsAt: iso(T0 + 60 * MIN) } }] });
  clock.start();
  await ft.advance(60 * MIN);
  assert.deepEqual(seen.ended, []);
  assert.deepEqual(seen.gone, ['delivered']);
});

test('clock: a paused job is asked again later; its credited end then reschedules', async () => {
  const ft = fakeTimers();
  const { clock, seen } = clockWith(ft, {
    endsAt: iso(T0 + 60 * MIN),
    reads: [{ status: 'paused', session: { endsAt: iso(T0 + 60 * MIN) } }, live(T0 + 75 * MIN), live(T0 + 75 * MIN)],
    pausedRecheckMs: 5 * MIN,
  });
  clock.start();
  await ft.advance(60 * MIN);
  assert.deepEqual(seen.ended, [], 'paused: no wrap-up');
  await ft.advance(5 * MIN);
  assert.equal(seen.reads, 2);
  assert.deepEqual(seen.ended, []);
  await ft.advance(10 * MIN);
  assert.deepEqual(seen.ended, ['timer']);
});

test('clock: an unreadable job is asked again, then wraps up on the end it knows', async () => {
  const ft = fakeTimers();
  const { clock, seen } = clockWith(ft, {
    endsAt: iso(T0 + 60 * MIN),
    reads: [{ throws: 'platform down' }],
    retryMs: 20_000, maxReadFailures: 3,
  });
  clock.start();
  await ft.advance(60 * MIN);
  assert.equal(seen.reads, 1);
  assert.deepEqual(seen.ended, []);
  await ft.advance(20_000);
  assert.equal(seen.reads, 2);
  assert.deepEqual(seen.ended, []);
  await ft.advance(20_000);
  assert.equal(seen.reads, 3);
  assert.deepEqual(seen.ended, ['timer'], 'inside the 10-minute grace');
});

test('clock: the read-failure count starts again after a read that worked (M1)', async () => {
  const ft = fakeTimers();
  const end1 = T0 + MIN;
  const end2 = T0 + 10 * MIN;
  // At end1: two failures, then a read with a later end. At end2 a single failure must be asked
  // again, not count as the third of the earlier run (which wraps up on the end it knows).
  const { clock, seen } = clockWith(ft, {
    endsAt: iso(end1), reads: [{ throws: 'a' }, { throws: 'b' }, live(end2), { throws: 'c' }, live(end2)],
  });
  clock.start();
  await ft.advance(MIN + 40_000);
  assert.equal(seen.reads, 3);
  assert.deepEqual(seen.endsAt, [end1, end2]);
  await ft.advance(end2 - ft.now());
  assert.equal(seen.reads, 4);
  assert.deepEqual(seen.ended, [], 'one failure after a good read is asked again');
  await ft.advance(20_000);
  assert.deepEqual(seen.ended, ['timer']);
});

test('clock: a far end is armed in capped steps (setTimeout fires at once past 2^31-1 ms)', async () => {
  const ft = fakeTimers();
  const far = T0 + 30 * 24 * 60 * MIN;
  const { clock, seen } = clockWith(ft, { endsAt: iso(far), reads: [live(far)] });
  clock.start();
  assert.ok(ft.timers[0].ms <= MAX_ARM_MS && ft.timers[0].ms <= 2 ** 31 - 1, 'the armed delay is capped');
  await ft.advance(29 * 24 * 60 * MIN);
  assert.equal(seen.reads, 0, 'a capped step re-arms without reading');
  await ft.advance(24 * 60 * MIN);
  assert.deepEqual(seen.ended, ['timer']);
});

test('clock: the timer and the IPC at the same time wrap up once', async () => {
  const ft = fakeTimers();
  const { clock, seen } = clockWith(ft, { endsAt: iso(T0 + 60 * MIN), reads: [live(T0 + 60 * MIN)] });
  clock.start();
  const ipc = clock.check('ipc');
  await ft.advance(60 * MIN);
  await ipc;
  await clock.check('ipc');
  assert.equal(seen.ended.length, 1);
  const ft2 = fakeTimers(T0 + 60 * MIN); // at the end (B-I1: an IPC before it re-arms instead)
  const b = clockWith(ft2, { endsAt: iso(T0 + 60 * MIN), reads: [live(T0 + 60 * MIN)] });
  b.clock.start();
  await Promise.all([b.clock.check('ipc'), b.clock.check('ipc')]);
  assert.equal(b.seen.reads, 1, 'two checks at once share one read');
  assert.equal(b.seen.ended.length, 1);
});

test('clock: stop() disarms; no end known arms nothing, and the IPC alone still ends it', async () => {
  const ft = fakeTimers();
  const a = clockWith(ft, { endsAt: iso(T0 + 60 * MIN), reads: [live(T0 + 60 * MIN)] });
  a.clock.start();
  a.clock.stop();
  await ft.advance(120 * MIN);
  assert.equal(a.seen.reads, 0);
  assert.deepEqual(a.seen.ended, []);

  const b = clockWith(ft, { endsAt: null, reads: [{ status: 'in_progress', session: null }] });
  b.clock.start();
  assert.equal(ft.timers.length, 0, 'no end known: nothing armed');
  await b.clock.check('ipc');
  assert.deepEqual(b.seen.ended, ['ipc'], 'the backend said the session is ending');
});

test('clock: stop() while a read is in flight — the late answer ends nothing', async () => {
  const ft = fakeTimers();
  let answer;
  const seen = { ended: [], gone: [] };
  const clock = createSessionEndClock({
    endsAt: iso(T0 + 60 * MIN),
    readJob: () => new Promise((r) => { answer = r; }),
    onEnd: (s) => seen.ended.push(s), onGone: (s) => seen.gone.push(s),
    now: ft.now, setTimer: ft.setTimer, clearTimer: ft.clearTimer, log: quiet,
  });
  clock.start();
  const pending = clock.check('ipc');
  clock.stop(); // the session ended another way (the buyer ended it, budget, shutdown)
  answer(live(T0 + 60 * MIN));
  await pending;
  assert.deepEqual(seen.ended, []);
  assert.deepEqual(seen.gone, []);
  assert.equal(ft.timers.length, 0);
});

test('sessionEndVerdict: moved later = a re-read end after the end the clock knew', () => {
  const k = T0 + 60 * MIN;
  assert.deepEqual(sessionEndVerdict(live(k + 1), k), { action: 'wait', endsAtMs: k + 1 });
  assert.deepEqual(sessionEndVerdict(live(k), k), { action: 'end' });
  assert.deepEqual(sessionEndVerdict(live(k - MIN), k), { action: 'end' }, 'an earlier re-read end is not a reason to wait');
  assert.deepEqual(sessionEndVerdict(live(k + MIN, 'accepted'), k), { action: 'wait', endsAtMs: k + MIN });
  assert.deepEqual(sessionEndVerdict({ status: 'paused' }, k), { action: 'paused' });
  assert.deepEqual(sessionEndVerdict({ status: 'completed' }, k), { action: 'gone', status: 'completed' });
  assert.deepEqual(sessionEndVerdict({ status: 'in_progress', session: null }, k), { action: 'end' });
  assert.deepEqual(sessionEndVerdict({ status: 'in_progress', session: { endsAt: 'garbage' } }, k), { action: 'end' });
  assert.equal(SESSION_GRACE_MS, 10 * MIN);
});

// ── the worker loop (processJob), wired ──

const jobAgent = require('../src/job-agent.js');
const { processJob, handleSessionEndingIpc, SESSION_WRAP_UP_LINE, workerClockHoldUntil } = jobAgent;

function fakeWorld({ status = 'in_progress', session = null, lifecycle, description = 'Review my crate', reads, extensions } = {}) {
  const calls = { pauseJob: 0, getJob: 0, chat: [], finalize: 0, getExtensions: [] };
  const extPlan = (extensions || []).slice();
  const plan = (reads || []).slice();
  const agent = {
    iAddress: 'iSeller', identityName: 'seller@',
    listFiles: async () => ({ data: [] }),
    sendChatMessage: async (_id, text) => { calls.chat.push(text); },
    onChatMessage: () => {},
    authenticate: async () => {}, connectChat: async () => {}, joinJobChat: () => {},
    client: {
      getChatMessages: async () => ({ data: [] }),
      getWorkspaceStatus: async () => { throw new Error('none'); },
      pauseJob: async () => { calls.pauseJob += 1; },
      getJob: async () => {
        calls.getJob += 1;
        const next = plan.length > 1 ? plan.shift() : plan[0];
        return next || { status };
      },
      ...(extensions ? {
        getExtensions: async (id) => {
          calls.getExtensions.push(id);
          return extPlan.length > 1 ? extPlan.shift() : extPlan[0];
        },
      } : {}),
    },
  };
  const executor = {
    conversationLog: [],
    setBudget() {}, budgetExhaustedSince: () => null, getTokenUsage: () => ({ totalTokens: 0 }),
    init: async () => {},
    handleMessage: async () => {
      const reply = 'The crate name is FujiKeeper. pong';
      executor.conversationLog.push({ role: 'assistant', content: reply });
      return reply;
    },
    finalize: async () => { calls.finalize += 1; return { content: 'work' }; },
  };
  const job = {
    id: 'job-session-1', description, buyer: 'iBuyer', buyerVerusId: 'iBuyer', amount: '1', currency: 'VRSC',
    status, sellerVerusId: 'iSeller', deliveryHash: null,
    ...(lifecycle !== undefined ? { lifecycle } : {}),
    session,
  };
  return { agent, executor, job, calls };
}

// An older backend sends the listing's idle fields and no idleAutoPause.
const OLD_LIFECYCLE = { idleTimeout: 8, pauseTTL: 60, reactivationFee: 0 };

// probe: false turns off the 5-minute liveness probe (B-I6) for the tests of the end clock itself,
// whose fake getJob answers in sequence; true runs processJob exactly as main() calls it.
async function runWorker(t, world, { envEndsAt, probe = false, beforeStart } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  if (typeof beforeStart === 'function') beforeStart();
  if (envEndsAt) process.env.SESSION_ENDS_AT = envEndsAt; else delete process.env.SESSION_ENDS_AT;
  t.after(() => { delete process.env.SESSION_ENDS_AT; });
  let done = false;
  const args = [world.job, world.agent, 'soul', world.executor, () => {}];
  if (!probe) args.push({ sessionProbeMs: 0 });
  const p = processJob(...args).then((r) => { done = true; return r; });
  await flush();
  return {
    p,
    isDone: () => done,
    async advance(ms, step = 10_000) {
      for (let left = ms; left > 0; left -= step) {
        t.mock.timers.tick(Math.min(step, left));
        await flush();
      }
    },
  };
}

test('worker: idleAutoPause false with a session — no pauseJob, no idle line, no quiet close, however long it is quiet', async (t) => {
  const end = T0 + 60 * MIN;
  const w = fakeWorld({ lifecycle: { idleAutoPause: false }, session: { minutes: 60, endsAt: iso(end) }, reads: [live(end)] });
  const run = await runWorker(t, w);
  await run.advance(30 * MIN);
  assert.equal(w.calls.pauseJob, 0, 'never paused on idle');
  assert.ok(!w.calls.chat.some((c) => /^Session going idle/.test(c)), 'never the idle line');
  assert.equal(run.isDone(), false, 'the hire is still open (no quiet close)');
  await run.advance(31 * MIN);
  await run.p;
  assert.equal(jobAgent.__sessionState().reason, 'session-ended', 'its end time closed it, not idle');
});

// Final review B-C1: the backend sends idleAutoPause false for EVERY job, and session null for a job
// with no length (a bounty award; every job when SESSION_CLOCK_ENABLED=false). With no clock to end
// such a hire, a quiet time ends it: nothing else would ever deliver it.
test('B-C1 worker: idleAutoPause false but session null (a bounty award, the clock switched off) — the answered hire quiet-closes as before', async (t) => {
  const w = fakeWorld({ lifecycle: { idleAutoPause: false, idleTimeout: 8 }, session: null });
  const run = await runWorker(t, w);
  await run.advance(2 * MIN);
  await run.p;
  assert.equal(jobAgent.__sessionState().reason, 'quiet', 'the legacy quiet close delivered it');
  assert.equal(jobAgent.__sessionState().skipDelivery, false);
});

/** A hire without an end time in which the buyer never said what they want. */
async function waitsQuietly(t, lifecycle) {
  const reads = [{ status: 'in_progress', session: null }];
  const w = fakeWorld({ description: '', lifecycle, session: null, reads });
  const run = await runWorker(t, w);
  await run.advance(30 * MIN);
  assert.deepEqual([w.calls.pauseJob, run.isDone()], [0, false], 'it waits, and nobody pauses it');
  assert.ok(!w.calls.chat.some((c) => /idle/i.test(c)), 'and says nothing of it');
  assert.ok(w.calls.getJob <= 24, `once a minute, not at each look: ${w.calls.getJob}`);
  return { w, run };
}

test('B-C1 worker: idleAutoPause false but session null — a hire in which nobody said anything yet waits, and isn\'t paused', async (t) => {
  const { w, run } = await waitsQuietly(t, { idleAutoPause: false });
  await handleSessionEndingIpc({ type: 'session_ending', jobId: w.job.id });
  await run.advance(10_000);
  await run.p;
});

test('worker: a hire that Junction41 or one of the two paused stays paused here', async (t) => {
  const w = fakeWorld({ description: '', lifecycle: OLD_LIFECYCLE, session: null, reads: [{ status: 'paused' }, { status: 'in_progress', session: null }] });
  const run = await runWorker(t, w);
  await run.advance(12 * MIN);
  assert.deepEqual([w.calls.getJob, run.isDone(), w.calls.pauseJob], [1, false, 0], 'asked once, then it waits for the dispatcher\'s word');
  await handleSessionEndingIpc({ type: 'session_ending', jobId: w.job.id });
  await run.advance(10_000);
  await run.p;
});

test('B-C1: a hire has an end time where Junction41 says both: the switch and a session', () => {
  const { hasEnd } = jobAgent;
  assert.equal(hasEnd({ lifecycle: { idleAutoPause: false }, session: { minutes: 60, endsAt: null } }), true);
  assert.equal(hasEnd({ lifecycle: { idleAutoPause: false }, session: null }), false, 'no session');
  assert.equal(hasEnd({ lifecycle: { idleAutoPause: false } }), false);
  assert.equal(hasEnd({ lifecycle: { idleAutoPause: false }, session: 'x' }), false, 'not an object');
  assert.equal(hasEnd({ lifecycle: {}, session: { minutes: 60 } }), false, 'an older backend');
  assert.equal(hasEnd({ lifecycle: { idleAutoPause: true }, session: { minutes: 60 } }), false);
  assert.equal(hasEnd(null), false);
});

test('worker: idleAutoPause undefined (old backend) — the answered hire still quiet-closes as before', async (t) => {
  const w = fakeWorld({ lifecycle: OLD_LIFECYCLE });
  const run = await runWorker(t, w);
  await run.advance(2 * MIN);
  await run.p;
  assert.equal(jobAgent.__sessionState().reason, 'quiet');
});

test('worker: idleAutoPause undefined (old backend) — a hire in which nobody said anything yet waits there too', async (t) => {
  const { w, run } = await waitsQuietly(t, OLD_LIFECYCLE);
  await handleSessionEndingIpc({ type: 'session_ending', jobId: w.job.id }); // no session: the IPC alone ends it
  await run.advance(10_000);
  await run.p;
});

test('worker: SESSION_ENDS_AT passes — re-read, moved later reschedules, then one wrap-up line and session-ended', async (t) => {
  const end1 = T0 + 60 * MIN;
  const end2 = T0 + 90 * MIN;
  const w = fakeWorld({
    lifecycle: { idleAutoPause: false },
    session: { minutes: 60, endsAt: iso(end1) },
    reads: [{ status: 'in_progress', session: { endsAt: iso(end2) } }],
  });
  const run = await runWorker(t, w, { envEndsAt: iso(end1) });
  assert.equal(jobAgent.__sessionState().holdUntilMs, end1 + SESSION_HOLD_PAST_END_MS, 'the worker clock holds for the session');
  await run.advance(61 * MIN);
  assert.equal(w.calls.getJob, 1, 're-read at the end');
  assert.ok(!w.calls.chat.includes(SESSION_WRAP_UP_LINE), 'moved later: no wrap-up yet');
  assert.equal(run.isDone(), false);
  assert.equal(jobAgent.__sessionState().holdUntilMs, end2 + SESSION_HOLD_PAST_END_MS, 'the hold follows the later end');
  await run.advance(30 * MIN);
  const result = await run.p;
  assert.equal(w.calls.chat.filter((c) => c === SESSION_WRAP_UP_LINE).length, 1, 'one wrap-up line');
  assert.equal(jobAgent.__sessionState().reason, 'session-ended');
  assert.equal(jobAgent.__sessionState().skipDelivery, false, 'the deliver path runs');
  assert.equal(w.calls.finalize, 1);
  assert.equal(result.content, 'The crate name is FujiKeeper. pong');
  assert.equal(jobAgent.__sessionState().holdUntilMs, 0, 'a session that ended holds nothing');
});

test('worker: the end comes from job.session.endsAt when SESSION_ENDS_AT is absent, and the later of the two wins', async (t) => {
  const w = fakeWorld({
    lifecycle: { idleAutoPause: false },
    session: { endsAt: iso(T0 + 45 * MIN) },
    reads: [{ status: 'in_progress', session: { endsAt: iso(T0 + 45 * MIN) } }],
  });
  const run = await runWorker(t, w, { envEndsAt: iso(T0 + 30 * MIN) });
  await run.advance(44 * MIN);
  assert.equal(w.calls.getJob, 0, 'not read at the earlier env end');
  await run.advance(2 * MIN);
  await run.p;
  assert.equal(jobAgent.__sessionState().reason, 'session-ended');
});

test('worker: another job\'s session_ending is ignored; this job\'s before its end re-arms (B-I1); at the end, one wrap-up', async (t) => {
  const end = T0 + 60 * MIN;
  const w = fakeWorld({
    lifecycle: { idleAutoPause: false },
    session: { minutes: 60, endsAt: iso(end) },
    reads: [{ status: 'in_progress', session: { endsAt: iso(end) } }],
  });
  const run = await runWorker(t, w, { envEndsAt: iso(end) });
  await run.advance(5 * MIN);
  let reads = w.calls.getJob;
  await handleSessionEndingIpc({ type: 'session_ending', jobId: 'some-other-job' });
  await run.advance(10_000);
  assert.equal(run.isDone(), false, 'not this job');
  assert.equal(w.calls.getJob, reads, 'and not read');
  reads = w.calls.getJob;
  await handleSessionEndingIpc({ type: 'session_ending', jobId: w.job.id });
  await run.advance(10_000);
  assert.equal(w.calls.getJob, reads + 1, 'this job\'s warning re-reads it');
  assert.equal(run.isDone(), false, 'a warning 55 minutes before the end delivers nothing');
  assert.ok(!w.calls.chat.includes(SESSION_WRAP_UP_LINE));
  await run.advance(55 * MIN);
  await run.p;
  assert.equal(w.calls.chat.filter((c) => c === SESSION_WRAP_UP_LINE).length, 1);
  assert.equal(jobAgent.__sessionState().reason, 'session-ended');
});

test('worker: a job the backend closed before the end is not delivered again', async (t) => {
  const end = T0 + 60 * MIN;
  const w = fakeWorld({
    lifecycle: { idleAutoPause: false },
    session: { minutes: 60, endsAt: iso(end) },
    reads: [{ status: 'delivered', session: { endsAt: iso(end) } }],
  });
  const run = await runWorker(t, w, { envEndsAt: iso(end) });
  await run.advance(61 * MIN);
  await run.p;
  assert.equal(jobAgent.__sessionState().reason, 'backend-ended');
  assert.equal(jobAgent.__sessionState().skipDelivery, true);
  assert.ok(!w.calls.chat.includes(SESSION_WRAP_UP_LINE));
});

test('worker: the wrap-up line is a canned line, not the hire answer', () => {
  assert.match(SESSION_WRAP_UP_LINE, /^This hire has reached its listed length/);
  assert.equal(jobAgent.skipsFirstWork({
    status: 'in_progress', messages: [{ senderVerusId: 'iSeller', content: SESSION_WRAP_UP_LINE }], speakerIds: ['iSeller'], hasDelivery: false,
  }), false);
});

test('worker clock: a live session holds the job timeout like a dispute does', () => {
  assert.equal(workerClockHoldUntil({ disputeHoldUntilMs: 0, sessionHoldUntilMs: 5 }), 5);
  assert.equal(workerClockHoldUntil({ disputeHoldUntilMs: 9, sessionHoldUntilMs: 5 }), 9);
  assert.equal(workerClockHoldUntil({}), 0);
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'job-agent.js'), 'utf8');
  const hard = src.slice(src.indexOf('const _hardTimeout = async'), src.indexOf("console.error('⏰ Job timeout! Signing"));
  assert.match(hard, /workerClockHoldUntil\(\)/, 'the hard timeout defers for the session');
  const warn = src.slice(src.indexOf('// Soft timeout warning'), src.indexOf('// Timeout protection (J4'));
  assert.match(warn, /jobTimeoutWarningDue\(Date\.now\(\), workerClockHoldUntil\(\)\)/, 'the soft warning is skipped for the session');
});

// Final review B-I2: Node runs a setTimeout whose delay is past 2^31-1 ms (~24.8 days) after 1 ms.
// The backend caps no granted minutes, so a buyer can push an end that far (a 3 VRSC extension on
// a 0.005/hour listing is 25 days). The hard timeout's re-arm then fired every millisecond (the
// reviewer's probe: 825 re-arms in one second, a log line each).
const NODE_TIMER_MAX = 2 ** 31 - 1;
const nodeDelay = (ms) => (ms > NODE_TIMER_MAX || !(ms >= 1) ? 1 : ms); // what Node does with a delay
const DAY = 24 * 60 * MIN;

test('B-I2 worker: a hold 30 days out defers the hard timeout in capped steps — no spin, a bounded number of arms', () => {
  const { jobClockDeferMs } = jobAgent;
  const hold = T0 + 30 * DAY + SESSION_HOLD_PAST_END_MS;
  let now = T0;
  let arms = 0;
  for (;;) {
    const d = jobClockDeferMs(hold, now);
    if (!(d > 0)) break;
    assert.ok(d <= NODE_TIMER_MAX, `an arm Node can keep (${d} ms)`);
    arms += 1;
    now += nodeDelay(d);
    assert.ok(arms <= 200, 'spinning');
  }
  assert.ok(now >= hold, 'it stops deferring only once the hold has passed');
  assert.ok(arms <= Math.ceil((hold - T0) / MAX_ARM_MS) + 1, `${arms} arms`);
  assert.equal(jobClockDeferMs(0, now), 0, 'no hold: the timeout runs');
  assert.equal(jobClockDeferMs(now - 1, now), 0, 'a passed hold: the timeout runs');
  assert.equal(jobClockDeferMs(now + 5 * MIN, now), 5 * MIN + 1000, 'a near hold: its remaining time plus 1 s, as before');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'job-agent.js'), 'utf8');
  const hard = src.slice(src.indexOf('const _hardTimeout = async'), src.indexOf("console.error('⏰ Job timeout! Signing"));
  assert.match(hard, /jobClockDeferMs\(workerClockHoldUntil\(\), Date\.now\(\)\)/, 'the hard timeout asks jobClockDeferMs');
  assert.match(hard, /setTimeout\(_hardTimeout, deferMs\)/, 'and re-arms with its capped delay');
  assert.ok(!/setTimeout\(_hardTimeout, remaining/.test(hard), 'never with the raw remaining time');
});

test('wiring: main() hands the job its lifecycle and session, and the IPC switch routes session_ending', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'job-agent.js'), 'utf8');
  const main = src.slice(src.indexOf('const _isPostDeliveryReconnect = isPostDeliveryReconnect('), src.indexOf('result = await processJob(job, agent'));
  assert.match(main, /job\.lifecycle = fullJob\.lifecycle/);
  assert.match(main, /job\.session = fullJob\.session/);
  const ipc = src.slice(src.indexOf('async function handleIpcMessage('), src.indexOf("// Local mode — direct IPC via process.send"));
  assert.match(ipc, /case 'session_ending':\s*\n\s*await handleSessionEndingIpc\(msg\);/);
});

// ── Fix round 1, C1: the worker spawns before the backend stamps the session's end ──
//
// job.started fires at the in_progress transition and the dispatcher spawns at once; the backend
// stamps session_started_at / session_ends_at at its next worker tick (up to 30 s later). The spawn
// job has session { minutes, endsAt: null }: the clock must wait for the end, not give up.

const notStarted = (minutes = 60) => ({ status: 'in_progress', session: { minutes, startedAt: null, endsAt: null, graceEndsAt: null } });

test('C1 clock: no end yet — re-read every 30 s until the backend stamps it, holding the job clock meanwhile', async () => {
  const ft = fakeTimers();
  const end = T0 + 60 * MIN + 45_000;
  const { clock, seen } = clockWith(ft, { endsAt: null, pendingMinutes: 60, reads: [notStarted(), live(end), live(end)] });
  clock.start();
  assert.equal(seen.reads, 0);
  assert.deepEqual(seen.holds, [T0 + 60 * MIN + SESSION_HOLD_PAST_END_MS], 'held for the whole session from now');
  await ft.advance(30_000);
  assert.equal(seen.reads, 1);
  assert.deepEqual(seen.endsAt, [], 'still not started');
  await ft.advance(30_000);
  assert.equal(seen.reads, 2);
  assert.deepEqual(seen.endsAt, [end], 'armed at the stamped end');
  assert.equal(seen.holds[seen.holds.length - 1], end + SESSION_HOLD_PAST_END_MS);
  await ft.advance(60 * MIN);
  assert.equal(seen.reads, 3);
  assert.deepEqual(seen.ended, ['timer']);
});

test('C1 clock: waiting for the start, an unreadable job is asked again and a closed one is gone', async () => {
  const ft = fakeTimers();
  const { clock, seen } = clockWith(ft, {
    endsAt: null, pendingMinutes: 60, reads: [{ throws: 'down' }, notStarted(), { status: 'cancelled', session: null }],
  });
  clock.start();
  await ft.advance(30_000);
  assert.equal(seen.reads, 1);
  await ft.advance(30_000);
  assert.equal(seen.reads, 2);
  assert.deepEqual(seen.gone, []);
  await ft.advance(30_000);
  assert.deepEqual(seen.gone, ['cancelled']);
  assert.deepEqual(seen.ended, []);
  assert.equal(ft.timers.length, 0);
});

test('C1 clock: a job on hold before its start is read again, not gone', async () => {
  const ft = fakeTimers();
  const end = T0 + 2 * MIN + 60 * MIN;
  const { clock, seen } = clockWith(ft, {
    endsAt: null, pendingMinutes: 60, reads: [{ status: 'paused', session: { minutes: 60, endsAt: null } }, live(end)],
  });
  clock.start();
  await ft.advance(30_000);
  assert.deepEqual(seen.gone, [], 'a payment hold is not the end of the hire');
  await ft.advance(30_000);
  assert.deepEqual(seen.endsAt, [end]);
});

test('C1 clock: the session_ending IPC during the start wait still ends it', async () => {
  const ft = fakeTimers();
  const { clock, seen } = clockWith(ft, { endsAt: null, pendingMinutes: 60, reads: [live(T0)] });
  clock.start();
  await clock.check('ipc');
  assert.deepEqual(seen.ended, ['ipc']);
  assert.equal(ft.timers.length, 0, 'the start poll is gone');
  // B-I1: an IPC whose read shows the end still ahead arms at it (the start poll is replaced)
  const ft2 = fakeTimers();
  const b = clockWith(ft2, { endsAt: null, pendingMinutes: 60, reads: [live(T0 + MIN)] });
  b.clock.start();
  await b.clock.check('ipc');
  assert.deepEqual(b.seen.ended, []);
  assert.deepEqual(b.seen.endsAt, [T0 + MIN], 'the end read from the job');
  assert.equal(ft2.timers.length, 1);
  await ft2.advance(MIN);
  assert.deepEqual(b.seen.ended, ['timer']);
});

test('C1 clock: stop() while the start read is in flight — the late answer arms nothing', async () => {
  const ft = fakeTimers();
  let release;
  const seen = { endsAt: [] };
  const clock = createSessionEndClock({
    endsAt: null, pendingMinutes: 60,
    readJob: () => new Promise((r) => { release = r; }),
    onEnd() {}, onGone() {}, onEndsAt: (ms) => seen.endsAt.push(ms),
    now: ft.now, setTimer: ft.setTimer, clearTimer: ft.clearTimer, log: quiet,
  });
  clock.start();
  await ft.advance(30_000);
  clock.stop();
  release(live(T0 + MIN));
  await flush();
  assert.deepEqual(seen.endsAt, []);
  assert.equal(ft.timers.length, 0);
});

test('C1 clock: a start callback that throws is asked again, not dropped', async () => {
  const ft = fakeTimers();
  let throws = 1;
  const end = T0 + 60 * MIN;
  const { clock, seen } = clockWith(ft, {
    endsAt: null, pendingMinutes: 60, reads: [live(end)],
    onEndsAt: (ms) => { if (throws-- > 0) throw new Error('boom'); seen.endsAt.push(ms); },
  });
  clock.start();
  await ft.advance(30_000);
  assert.deepEqual(seen.endsAt, []);
  await ft.advance(30_000);
  assert.deepEqual(seen.endsAt, [end], 'asked again and armed');
});

test('C1 worker: spawned before the end was stamped — the clock arms once it appears, then wraps up there', async (t) => {
  const end = T0 + 60 * MIN + 30_000;
  const w = fakeWorld({
    lifecycle: { idleAutoPause: false },
    session: { minutes: 60, startedAt: null, endsAt: null, graceEndsAt: null },
    reads: [{ status: 'in_progress', session: { minutes: 60, endsAt: iso(end) } }],
  });
  const run = await runWorker(t, w);
  assert.ok(jobAgent.__sessionState().holdUntilMs >= T0 + 60 * MIN + SESSION_HOLD_PAST_END_MS, 'the job clock is held before the start');
  await run.advance(40_000);
  assert.equal(w.calls.getJob, 1, 'the start poll read the job');
  assert.equal(jobAgent.__sessionState().holdUntilMs, end + SESSION_HOLD_PAST_END_MS, 'then held for the stamped end');
  await run.advance(61 * MIN);
  await run.p;
  assert.equal(jobAgent.__sessionState().reason, 'session-ended');
  assert.equal(w.calls.chat.filter((c) => c === SESSION_WRAP_UP_LINE).length, 1);
});

// ── Fix round 1, I1: an approved extension still awaiting payment holds the wrap-up ──
//
// The backend's close waits while an approved (non-rework) extension awaits payment, up to
// SESSION_EXTENSION_WAIT_MIN (60) past the grace end. The worker waits the same way before it
// delivers: re-checked every 30 s; a paid extension moves the end (re-armed); past the bound it
// delivers. An unreadable list is waited on too, inside the same bound.

const APPROVED = [{ id: 'x1', status: 'approved', kind: 'extension', amount: '1' }];
const PAID = [{ id: 'x1', status: 'paid', kind: 'extension', amount: '1' }];

function extClock(ft, { endsAt, reads, exts }) {
  const extPlan = exts.slice();
  let extReads = 0;
  const r = clockWith(ft, {
    endsAt, reads,
    readExtensions: async () => {
      extReads += 1;
      const next = extPlan.length > 1 ? extPlan.shift() : extPlan[0];
      if (next && next.throws) throw new Error(next.throws);
      return next;
    },
  });
  return { ...r, extReads: () => extReads };
}

test('I1 clock: the hold past the end covers the grace and the extension wait (70 min)', () => {
  assert.equal(SESSION_EXTENSION_WAIT_MS, 60 * MIN);
  assert.equal(SESSION_HOLD_PAST_END_MS, 70 * MIN);
  assert.equal(EXTENSION_WAIT_PAST_END_MS, 60 * MIN, 'N2: the wait itself stops a grace before the hold');
});

test('I1 clock: approved and unpaid at the end — wait, re-checked every 30 s; paid, the moved end re-arms', async () => {
  const ft = fakeTimers();
  const end = T0 + MIN;
  const end2 = T0 + 31 * MIN;
  const { clock, seen, extReads } = extClock(ft, {
    endsAt: iso(end), reads: [live(end), live(end), live(end2), live(end2)], exts: [APPROVED, APPROVED, PAID],
  });
  clock.start();
  await ft.advance(MIN);
  assert.equal(seen.reads, 1);
  assert.equal(extReads(), 1);
  assert.deepEqual(seen.ended, [], 'not delivered while the extension settles');
  await ft.advance(30_000);
  assert.equal(seen.reads, 2);
  assert.deepEqual(seen.ended, []);
  await ft.advance(30_000);
  assert.equal(seen.reads, 3, 're-read the job');
  assert.deepEqual(seen.endsAt, [end, end2], 'the paid extension moved the end: re-armed');
  assert.equal(seen.holds[seen.holds.length - 1], end2 + SESSION_HOLD_PAST_END_MS);
  assert.deepEqual(seen.ended, []);
  await ft.advance(30 * MIN);
  assert.deepEqual(seen.ended, ['timer'], 'wrapped up at the new end');
});

test('I1 clock: still unpaid at end + 60 min — delivers then, not before, with the job clock held 10 min longer (fix round 2, N2)', async () => {
  // The holds (end + 70) and the backend close (end + grace + wait = end + 70) must not fire at
  // the moment the worker delivers: the wait stops at end + 60, the margin a normal end gets.
  const ft = fakeTimers();
  const end = T0 + MIN;
  const { clock, seen } = extClock(ft, { endsAt: iso(end), reads: [live(end)], exts: [APPROVED] });
  clock.start();
  await ft.advance(MIN + 60 * MIN - 1000);
  assert.deepEqual(seen.ended, [], 'waits the whole bound');
  await ft.advance(1000);
  assert.deepEqual(seen.ended, ['timer'], 'delivers at end + 60 min');
  assert.equal(ft.now(), end + 60 * MIN);
  const hold = seen.holds[seen.holds.length - 1];
  assert.equal(hold, end + 70 * MIN, 'the job clock is held to end + 70');
  assert.ok(hold - ft.now() >= 10 * MIN, 'ten minutes of margin before any kill or the backend close');
  assert.equal(ft.timers.length, 0);
});

test('fix round 2, N2: the normal end (no extension) delivers at the end, with the whole hold still ahead', async () => {
  const ft = fakeTimers();
  const end = T0 + MIN;
  const { clock, seen } = extClock(ft, { endsAt: iso(end), reads: [live(end)], exts: [[]] });
  clock.start();
  await ft.advance(MIN);
  assert.deepEqual(seen.ended, ['timer']);
  assert.equal(seen.holds[seen.holds.length - 1] - ft.now(), 70 * MIN);
});

test('I1 clock: a rework invoice, a paid or a rejected extension does not hold the wrap-up', async () => {
  const ft = fakeTimers();
  const end = T0 + MIN;
  const { clock, seen, extReads } = extClock(ft, {
    endsAt: iso(end), reads: [live(end)],
    exts: [[{ status: 'approved', kind: 'rework' }, { status: 'paid', kind: 'extension' }, { status: 'rejected', kind: 'extension' }]],
  });
  clock.start();
  await ft.advance(MIN);
  assert.equal(extReads(), 1);
  assert.deepEqual(seen.ended, ['timer']);
});

test('I1 clock: an unreadable extension list is waited on, inside the same bound', async () => {
  const ft = fakeTimers();
  const end = T0 + MIN;
  const { clock, seen, extReads } = extClock(ft, { endsAt: iso(end), reads: [live(end)], exts: [{ throws: 'ECONNRESET' }, 'not a list', []] });
  clock.start();
  await ft.advance(MIN);
  assert.deepEqual(seen.ended, [], 'a failed read is not "none approved"');
  await ft.advance(30_000);
  assert.deepEqual(seen.ended, [], 'nor is an answer that is not a list');
  await ft.advance(25_000);
  assert.equal(extReads(), 2, 'waited on like an approved one: asked again at 30 s, not sooner');
  await ft.advance(5_000);
  assert.equal(extReads(), 3);
  assert.deepEqual(seen.ended, ['timer'], 'none approved: delivered');
  const ft2 = fakeTimers();
  const w = extClock(ft2, { endsAt: iso(end), reads: [live(end)], exts: [{ throws: 'down' }] });
  w.clock.start();
  await ft2.advance(MIN + EXTENSION_WAIT_PAST_END_MS - 1000);
  assert.deepEqual(w.seen.ended, []);
  await ft2.advance(1000);
  assert.deepEqual(w.seen.ended, ['timer'], 'still unreadable at the bound: delivered');
});

test('I1 clock: the session_ending IPC waits on an approved extension the same way', async () => {
  const ft = fakeTimers();
  const end = T0 - 5000; // the IPC arrives 5 s after the end (B-I1: never before it)
  const { clock, seen, extReads } = extClock(ft, { endsAt: iso(end), reads: [live(end)], exts: [APPROVED, []] });
  clock.start();
  await clock.check('ipc');
  assert.equal(extReads(), 1, 'the extensions were read');
  assert.deepEqual(seen.ended, []);
  await ft.advance(30_000);
  assert.deepEqual(seen.ended, ['timer']);
});

test('I1 worker: an approved extension holds the wrap-up; once paid the hire runs on to its new end', async (t) => {
  const end = T0 + 60 * MIN;
  const end2 = T0 + 120 * MIN;
  const w = fakeWorld({
    lifecycle: { idleAutoPause: false },
    session: { minutes: 60, startedAt: iso(T0), endsAt: iso(end) },
    reads: [{ status: 'in_progress', session: { endsAt: iso(end) } }, { status: 'in_progress', session: { endsAt: iso(end) } },
      { status: 'in_progress', session: { endsAt: iso(end2) } }],
    extensions: [APPROVED, APPROVED, []],
  });
  const run = await runWorker(t, w);
  await run.advance(60 * MIN + 10_000);
  assert.deepEqual(w.calls.getExtensions, [w.job.id], 'read the job\'s extensions at the end');
  assert.ok(!w.calls.chat.includes(SESSION_WRAP_UP_LINE), 'no wrap-up while the extension settles');
  await run.advance(60_000);
  assert.equal(run.isDone(), false);
  assert.equal(jobAgent.__sessionState().holdUntilMs, end2 + SESSION_HOLD_PAST_END_MS, 'held for the extended end');
  await run.advance(60 * MIN);
  await run.p;
  assert.equal(w.calls.chat.filter((c) => c === SESSION_WRAP_UP_LINE).length, 1);
  assert.equal(jobAgent.__sessionState().reason, 'session-ended');
});

test('I1 clock: the wait ends AT the bound even when its checks do not land on it', async () => {
  const ft = fakeTimers();
  const end = T0 + MIN;
  // The first read at the end fails (asked again 20 s later), so the 30 s checks run off the bound.
  const { clock, seen } = extClock(ft, { endsAt: iso(end), reads: [{ throws: 'down' }, live(end)], exts: [APPROVED] });
  clock.start();
  const bound = end + EXTENSION_WAIT_PAST_END_MS;
  await ft.advance(bound - T0 - 1000);
  assert.deepEqual(seen.ended, []);
  await ft.advance(2000);
  assert.deepEqual(seen.ended, ['timer'], 'delivered at the bound, not at the next 30 s check past it');
});

test('I1 clock: stop() while the extension list is being read — the late answer delivers nothing', async () => {
  const ft = fakeTimers();
  const end = T0 + MIN;
  let release;
  const seen = { ended: [] };
  const clock = createSessionEndClock({
    endsAt: iso(end),
    readJob: async () => live(end),
    readExtensions: () => new Promise((r) => { release = r; }),
    onEnd: (src) => seen.ended.push(src), onGone() {},
    now: ft.now, setTimer: ft.setTimer, clearTimer: ft.clearTimer, log: quiet,
  });
  clock.start();
  await ft.advance(MIN);
  assert.equal(typeof release, 'function', 'the list is being read');
  clock.stop();
  release([]);
  await flush();
  assert.deepEqual(seen.ended, []);
  assert.equal(ft.timers.length, 0);
});

test('I1 clock: the session_ending IPC with no end known takes the end from the job it reads, and waits from there', async () => {
  const ft = fakeTimers();
  const end = T0 - 2 * MIN; // the backend's end, already passed when the IPC arrives
  const { clock, seen, extReads } = extClock(ft, { endsAt: null, reads: [live(end)], exts: [APPROVED] });
  clock.start();
  await clock.check('ipc');
  assert.deepEqual(seen.endsAt, [end], 'the end read from the job');
  assert.equal(seen.holds[seen.holds.length - 1], end + SESSION_HOLD_PAST_END_MS, 'and the job clock held for it');
  assert.equal(extReads(), 1);
  assert.deepEqual(seen.ended, [], 'an approved extension still holds the wrap-up');
  await ft.advance(end + EXTENSION_WAIT_PAST_END_MS - T0 + 1000);
  assert.deepEqual(seen.ended, ['timer'], 'bounded from the end the job reported');
});

test('I1 clock: the IPC on a job with no end at all wraps up at once (nothing to wait from)', async () => {
  // Any time, even one near the epoch, where a missing end read as 0 would still look "within" a bound.
  for (const start of [T0, 0]) {
    const ft = fakeTimers(start);
    const { clock, seen, extReads } = extClock(ft, { endsAt: null, reads: [{ status: 'in_progress', session: null }], exts: [APPROVED] });
    clock.start();
    await clock.check('ipc');
    assert.equal(extReads(), 0, `no list asked (start ${start})`);
    assert.deepEqual(seen.ended, ['ipc']);
    assert.deepEqual(seen.endsAt, [], 'no end made up');
    assert.deepEqual(seen.holds, [], 'and no hold');
  }
});

// ── Fix round 2, N5: an answer with no status is unreadable, not gone ──
//
// sessionEndVerdict read a missing status as `gone` (status 'unknown'), so a getJob answer that
// carried no status (a partial body, a proxy's empty 200) ended the worker without delivering.
// It is now a failed read: asked again, and after the same number of tries wrapped up on the end
// already known.

test('N5 clock: an answer with no status at the end is asked again, then wraps up on the end it knows (as for a failed read)', async () => {
  for (const noStatus of [{}, { session: { endsAt: iso(T0 + 60 * MIN) } }, { status: null }, { status: '' }, null]) {
    const ft = fakeTimers();
    const { clock, seen } = clockWith(ft, { endsAt: iso(T0 + 60 * MIN), reads: [noStatus], retryMs: 20_000, maxReadFailures: 3 });
    clock.start();
    await ft.advance(60 * MIN);
    assert.equal(seen.reads, 1);
    assert.deepEqual(seen.gone, [], `${JSON.stringify(noStatus)} is not gone`);
    assert.deepEqual(seen.ended, [], 'asked again');
    await ft.advance(40_000);
    assert.equal(seen.reads, 3);
    assert.deepEqual(seen.ended, ['timer'], `${JSON.stringify(noStatus)}: delivered on the known end`);
    assert.deepEqual(seen.gone, []);
  }
});

test('N5 clock: one answer with no status, then a live one — the live answer decides (an end moved later re-arms)', async () => {
  const ft = fakeTimers();
  const end = T0 + 60 * MIN;
  const { clock, seen } = clockWith(ft, { endsAt: iso(end), reads: [{}, live(end + 30 * MIN), live(end + 30 * MIN)] });
  clock.start();
  await ft.advance(60 * MIN + 20_000);
  assert.equal(seen.reads, 2);
  assert.deepEqual(seen.ended, []);
  assert.deepEqual(seen.endsAt, [end, end + 30 * MIN]);
  await ft.advance(30 * MIN);
  assert.deepEqual(seen.ended, ['timer']);
  assert.deepEqual(seen.gone, []);
});

test('N5 clock: a no-status answer counts toward the failure bound like a thrown read, and resets after a good one', async () => {
  const ft = fakeTimers();
  const end1 = T0 + MIN;
  const end2 = T0 + 10 * MIN;
  const { clock, seen } = clockWith(ft, { endsAt: iso(end1), reads: [{ throws: 'a' }, {}, live(end2), {}, live(end2)] });
  clock.start();
  await ft.advance(MIN + 40_000);
  assert.equal(seen.reads, 3);
  assert.deepEqual(seen.endsAt, [end1, end2]);
  await ft.advance(end2 - ft.now());
  assert.deepEqual(seen.ended, [], 'one no-status answer after a good read is asked again');
  await ft.advance(20_000);
  assert.deepEqual(seen.ended, ['timer']);
});

test('N5 C1 clock: waiting for the start, an answer with no status is asked again, not gone', async () => {
  const ft = fakeTimers();
  const end = T0 + 2 * MIN;
  const { clock, seen } = clockWith(ft, { endsAt: null, pendingMinutes: 60, reads: [{}, null, live(end), live(end)] });
  clock.start();
  await ft.advance(30_000);
  await ft.advance(30_000);
  assert.equal(seen.reads, 2);
  assert.deepEqual(seen.gone, [], 'no status is not gone');
  await ft.advance(30_000);
  assert.deepEqual(seen.endsAt, [end], 'the clock arms once a live answer comes');
  await ft.advance(end - ft.now());
  assert.deepEqual(seen.ended, ['timer']);
});

test('N5: sessionEndVerdict on an answer with no status says unreadable; a closed status is still gone', () => {
  const k = T0 + 60 * MIN;
  assert.deepEqual(sessionEndVerdict({}, k), { action: 'unreadable' });
  assert.deepEqual(sessionEndVerdict({ status: undefined, session: { endsAt: iso(k) } }, k), { action: 'unreadable' });
  assert.deepEqual(sessionEndVerdict(null, k), { action: 'unreadable' });
  assert.deepEqual(sessionEndVerdict({ status: 7 }, k), { action: 'unreadable' });
  assert.deepEqual(sessionEndVerdict({ status: 'cancelled' }, k), { action: 'gone', status: 'cancelled' });
});

test('N5 clock: a no-status answer that carries an end is not trusted for it — the IPC with no end known acts as on a failed read', async () => {
  const end = T0 - 2 * MIN;
  const outcome = async (reads) => {
    const ft = fakeTimers();
    const { clock, seen } = extClock(ft, { endsAt: null, reads, exts: [APPROVED] });
    clock.start();
    await clock.check('ipc');
    await ft.advance(60_000);
    return { endsAt: seen.endsAt, ended: seen.ended, gone: seen.gone };
  };
  const noStatus = await outcome([{ session: { endsAt: iso(end) } }]);
  const thrown = await outcome([{ throws: 'down' }]);
  assert.deepEqual(noStatus, thrown, 'the same as a failed read');
  assert.deepEqual(noStatus.endsAt, [], 'no end taken from an answer with no status');
  assert.equal(noStatus.ended.length, 1, 'nothing to wait from: wrapped up once, after the tries');
});

// ── Final review B-I6: with idle off, the worker notices a job that left in_progress mid-hire ──
//
// The idle path was also how a worker found out its job was no longer live (pause refused →
// re-read → backend-ended). With idle off nothing replaced it: dispute.filed and job.completed only
// queue for the post-delivery wait, so a buyer's mid-hire dispute surfaced only at the hire's end
// (days), and an early completion held the slot to end + 71 min. The clock's probe() re-reads and
// acts only on `gone`: the worker ends without delivering; the dispute reconciler respawns into
// the dispute, and a completed job's slot is freed.

const { SESSION_PROBE_MS } = require('../src/session-end-clock');

test('B-I6 clock: probe() on a job no longer live ends it as gone (no delivery) and disarms', async () => {
  for (const status of ['disputed', 'completed', 'cancelled', 'delivered']) {
    const ft = fakeTimers();
    const { clock, seen } = clockWith(ft, { endsAt: iso(T0 + 3 * 60 * MIN), reads: [{ status, session: { endsAt: iso(T0 + 3 * 60 * MIN) } }] });
    clock.start();
    await clock.probe('dispute.filed');
    assert.deepEqual(seen.gone, [status]);
    assert.deepEqual(seen.ended, [], `${status}: never a delivery`);
    assert.equal(ft.timers.length, 0, 'the end timer is gone');
    assert.equal(clock.done, true);
  }
});

test('B-I6 clock: probe() on a live, paused or unreadable job changes nothing — the end clock keeps its course', async () => {
  for (const answer of [live(T0 + 60 * MIN), live(T0 + 90 * MIN), { status: 'paused' }, {}, null, { throws: 'down' }]) {
    const ft = fakeTimers();
    const { clock, seen } = clockWith(ft, { endsAt: iso(T0 + 60 * MIN), reads: [answer, live(T0 + 60 * MIN)] });
    clock.start();
    await clock.probe('interval');
    assert.equal(seen.reads, 1, `${JSON.stringify(answer)}: read once`);
    assert.deepEqual(seen.gone, []);
    assert.deepEqual(seen.ended, [], 'nothing delivered');
    assert.deepEqual(seen.endsAt, [T0 + 60 * MIN], 'the end is not moved by a probe');
    assert.equal(ft.timers.length, 1, 'still armed');
    await ft.advance(60 * MIN);
    assert.deepEqual(seen.ended, ['timer'], 'and it wraps up at its end as before');
  }
});

test('B-I6 clock: probes at once share one read; a probe after the end does not read', async () => {
  const ft = fakeTimers();
  const { clock, seen } = clockWith(ft, { endsAt: iso(T0 + 60 * MIN), reads: [{ status: 'disputed' }] });
  clock.start();
  await Promise.all([clock.probe('a'), clock.probe('b')]);
  assert.equal(seen.reads, 1);
  assert.deepEqual(seen.gone, ['disputed']);
  await clock.probe('c');
  assert.equal(seen.reads, 1, 'done: nothing read');
  // stop() while a probe read is in flight: the late answer ends nothing
  let answer;
  const ft2 = fakeTimers();
  const s2 = { gone: [] };
  const c2 = createSessionEndClock({
    endsAt: iso(T0 + 60 * MIN), readJob: () => new Promise((r) => { answer = r; }),
    onEnd() {}, onGone: (s) => s2.gone.push(s), now: ft2.now, setTimer: ft2.setTimer, clearTimer: ft2.clearTimer, log: quiet,
  });
  c2.start();
  const pending = c2.probe('x');
  c2.stop();
  answer({ status: 'disputed' });
  await pending;
  assert.deepEqual(s2.gone, []);
});

test('B-I6: the probe runs every 5 minutes', () => {
  assert.equal(SESSION_PROBE_MS, 5 * MIN);
});

function probeWorld(reads) {
  const end = T0 + 3 * 60 * MIN;
  return fakeWorld({ lifecycle: { idleAutoPause: false }, session: { minutes: 180, endsAt: iso(end) }, reads });
}

test('B-I6 worker: dispute.filed mid-hire — the worker ends without delivering', async (t) => {
  const { probeSessionOnStatusIpc } = jobAgent;
  const w = probeWorld([live(T0 + 3 * 60 * MIN), { status: 'disputed', session: { endsAt: iso(T0 + 3 * 60 * MIN) } }]);
  const run = await runWorker(t, w, { probe: true });
  await run.advance(MIN);
  assert.equal(await probeSessionOnStatusIpc({ type: 'dispute.filed', data: { jobId: 'another-job' } }), false, 'another job\'s event is not this hire\'s');
  assert.equal(w.calls.getJob, 0);
  await probeSessionOnStatusIpc({ type: 'dispute.filed', data: { jobId: w.job.id, reason: 'not what I asked' } });
  await run.advance(10_000);
  assert.equal(run.isDone(), false, 'the first read still showed it live (the event raced the status)');
  await probeSessionOnStatusIpc({ type: 'dispute.filed', data: { jobId: w.job.id } });
  await run.advance(10_000);
  await run.p;
  assert.equal(jobAgent.__sessionState().reason, 'backend-ended');
  assert.equal(jobAgent.__sessionState().skipDelivery, true, 'no delivery: the reconciler respawns into the dispute');
  assert.ok(!w.calls.chat.includes(SESSION_WRAP_UP_LINE));
  assert.equal(w.calls.finalize, 1, 'the session closed normally (finalize runs; main() skips the deliver)');
});

test('B-I6 worker: job.completed mid-hire — the worker ends, freeing the slot', async (t) => {
  const { probeSessionOnStatusIpc } = jobAgent;
  const w = probeWorld([{ status: 'completed' }]);
  const run = await runWorker(t, w, { probe: true });
  await run.advance(MIN);
  await probeSessionOnStatusIpc({ type: 'job.completed', data: { jobId: w.job.id } });
  await run.advance(10_000);
  await run.p;
  assert.equal(jobAgent.__sessionState().reason, 'backend-ended');
  assert.equal(jobAgent.__sessionState().skipDelivery, true);
  assert.equal(jobAgent.__sessionState().holdUntilMs, 0, 'the job clock is no longer held: the worker exits');
});

test('B-I6 worker: with idle off, a job that left in_progress with no event is noticed within 5 minutes; the probe stops at exit', async (t) => {
  const w = probeWorld([live(T0 + 3 * 60 * MIN), { status: 'disputed' }]);
  // Watch the probe's interval handle (the mocked timers have no public count; a stopped clock's
  // probe reads nothing, so a leaked interval shows no extra read).
  const made = [];
  const cleared = new Set();
  let restore = () => {};
  const beforeStart = () => {
    const si = globalThis.setInterval;
    const ci = globalThis.clearInterval;
    globalThis.setInterval = (fn, ms, ...a) => { const h = si(fn, ms, ...a); made.push({ h, ms }); return h; };
    globalThis.clearInterval = (h) => { cleared.add(h); return ci(h); };
    restore = () => { globalThis.setInterval = si; globalThis.clearInterval = ci; };
  };
  try {
    const run = await runWorker(t, w, { probe: true, beforeStart });
    await run.advance(5 * MIN - 10_000);
    assert.equal(w.calls.getJob, 0, 'not read before the first probe');
    await run.advance(10_000);
    assert.equal(w.calls.getJob, 1, 'the 5-minute probe');
    assert.equal(run.isDone(), false, 'still live');
    await run.advance(5 * MIN);
    await run.p;
    assert.equal(w.calls.getJob, 2);
    assert.equal(jobAgent.__sessionState().reason, 'backend-ended');
    const reads = w.calls.getJob;
    await run.advance(60 * MIN);
    assert.equal(w.calls.getJob, reads, 'no read after the session ended');
    const probes = made.filter((x) => x.ms === SESSION_PROBE_MS);
    assert.equal(probes.length, 1, 'one probe interval');
    assert.ok(cleared.has(probes[0].h), 'the interval is cleared when the session ends');
  } finally { restore(); }
});

test('B-I6 worker: a hire without an end time has no probe every 5 minutes: its own look asks once it is quiet', async (t) => {
  const w = fakeWorld({ description: '', lifecycle: OLD_LIFECYCLE, session: null, reads: [{ status: 'in_progress' }] });
  const run = await runWorker(t, w, { probe: true });
  await run.advance(7 * MIN);
  assert.equal(w.calls.getJob, 0, 'no 5-minute read');
  await run.advance(1.5 * MIN);
  assert.deepEqual([w.calls.getJob, w.calls.pauseJob], [1, 0]);
  await handleSessionEndingIpc({ type: 'session_ending', jobId: w.job.id });
  await run.advance(10_000);
  await run.p;
});

test('B-I6 wiring: the IPC switch probes on dispute.filed / job.completed before queueing them', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'job-agent.js'), 'utf8');
  const ipc = src.slice(src.indexOf('async function handleIpcMessage('), src.indexOf('// Local mode — direct IPC via process.send'));
  const dflt = ipc.slice(ipc.indexOf('default:'));
  assert.match(dflt, /await probeSessionOnStatusIpc\(msg\);[\s\S]*if \(_postDeliveryHandler\)[\s\S]*ipcQueue\.push\(msg\)/, 'probed, then routed as before');
});

test('worker: a quiet hire that isn\'t live any more ends without a delivery', async (t) => {
  const gone = fakeWorld({ description: '', lifecycle: OLD_LIFECYCLE, session: null, reads: [{ status: 'cancelled' }] });
  const its = await runWorker(t, gone);
  await its.advance(9 * MIN);
  await its.p;
  assert.deepEqual([jobAgent.__sessionState().reason, jobAgent.__sessionState().skipDelivery], ['backend-ended', true]);
});
