'use strict';
/** The decisions of src/set-aside.js and src/answer-journal.js, one by one. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sa = require('../src/set-aside');
const aj = require('../src/answer-journal');

const quiet = { log() {}, warn() {}, error() {} };
const worker = (id, over = {}) => [id, { agentId: 'agent-1', job: { id, createdAt: over.createdAt }, startedAt: 1000, ...over }];
const mkState = (active = [], queue = []) => ({ active: new Map(active), reactivationQueue: queue, agents: [{ id: 'agent-1' }], _startingJobs: new Set() });
const entry = (id, over = {}) => ({ job: { id, createdAt: over.createdAt }, agentId: 'agent-1', setAside: true, setAsideAt: 5000, readyToRespawn: true, pausedAt: 5000, startedAt: 1000, ...over });

// ── the stop ──

test('park: every live hire is written before anything else; a rental and one already on its way out are not', () => {
  const s = mkState([worker('a'), worker('r', { kind: 'gpu-rental' }), worker('x', { _stopping: true })]);
  let disk = null;
  const r = sa.parkLiveHires(s, { persist: (q) => { disk = JSON.parse(JSON.stringify(q)); return true; }, now: 9000, log: quiet });
  assert.deepStrictEqual(r, { ids: ['a'], written: true });
  assert.strictEqual(disk.length, 1);
  assert.deepStrictEqual([disk[0].setAside, disk[0].readyToRespawn, disk[0].setAsideAt], [true, true, 9000]);
  assert.strictEqual(s.active.get('a')._setAside, true);
  assert.ok(!s.active.get('r')._setAside);
  assert.deepStrictEqual(sa.parkLiveHires(s, { persist: () => { throw new Error('not again'); }, log: quiet }).ids, []);
});

test('park: stopped again right after a start, the look-back still begins at the first stop', () => {
  const s = mkState([worker('soon', { startedAt: 100000, job: { id: 'soon', setAsideAt: 7000 } }), worker('later', { startedAt: 100000 - sa.WORKER_FINISH_MS - 3600000, job: { id: 'later', setAsideAt: 7000 } })]);
  sa.parkLiveHires(s, { persist: () => true, now: 101000, log: quiet });
  const at = Object.fromEntries(s.reactivationQueue.map((e) => [e.job.id, e.setAsideAt]));
  assert.deepStrictEqual(at, { soon: 7000, later: 101000 });
});

test('park: a hire that is being started again at that moment is on disk too', () => {
  const s = mkState([]);
  s._respawning = new Map([['b', entry('b')]]);
  let disk = [];
  sa.parkLiveHires(s, { persist: (q) => { disk = q; return true; }, log: quiet });
  assert.deepStrictEqual(disk.map((e) => e.job.id), ['b']);
});

function drainDeps(s, over = {}) {
  const calls = [];
  let clock = 0;
  return {
    calls,
    now: () => clock,
    sleep: async (ms) => { clock += ms; await null; },
    tickMs: 1000,
    log: quiet,
    park: () => sa.parkLiveHires(s, { persist: over.persistQueue || (() => true), now: clock, log: quiet }),
    signal: (ids) => sa.signalSetAside(s, ids, { send: (a, m) => { calls.push(['send', m.type, m.jobId]); return true; }, now: clock, log: quiet }),
    workerGone: async () => false,
    killWorker: async (id) => { calls.push(['kill', id, clock]); },
    releaseWorker: async (id, a, { killed }) => { calls.push(['release', id, killed]); },
    persistQueue: () => true,
    persistActive: () => calls.push(['rows']),
    ...over,
  };
}

test('drain: a worker that ignores the message is stopped after the bound, once; the hire stays set aside', async () => {
  const s = mkState([worker('old')]);
  const d = drainDeps(s);
  const r = await sa.drainSetAside(s, d);
  assert.deepStrictEqual(r, { left: [], killed: ['old'] });
  const kills = d.calls.filter((c) => c[0] === 'kill');
  assert.strictEqual(kills.length, 1);
  assert.ok(kills[0][2] >= sa.WORKER_FINISH_MS && kills[0][2] < 60000, 'bounded');
  assert.deepStrictEqual(s.reactivationQueue.map((e) => e.job.id), ['old']);
  assert.strictEqual(s.active.size, 0);
});

test('drain: a hire whose start was under way when the stop came is set aside as well', async () => {
  const s = mkState([]);
  s._startingJobs.add('late');
  let n = 0;
  const d = drainDeps(s, { workerGone: async () => true, sleep: async () => { if (++n === 3) { s.active.set(...worker('late')); s._startingJobs.delete('late'); } } });
  const r = await sa.drainSetAside(s, d);
  assert.deepStrictEqual(r.left, ['late']);
  assert.deepStrictEqual(d.calls[0], ['send', 'set_aside', 'late']);
});

test('drain: the crash rows go only when the queue is on disk', async () => {
  for (const [first, second, rows] of [[true, true, 1], [false, false, 0], [false, true, 1]]) {
    const s = mkState([worker('a')]);
    sa.parkLiveHires(s, { persist: () => first, log: quiet });
    sa.signalSetAside(s, ['a'], { send: () => true, log: quiet });
    const d = drainDeps(s, { workerGone: async () => true, persistQueue: () => second });
    await sa.drainSetAside(s, d);
    assert.strictEqual(d.calls.filter((c) => c[0] === 'rows').length, rows, `first write ${first}, second ${second}`);
  }
});

// ── the next start ──

test('what Junction41 says decides', () => {
  const paid = { payment: { verified: true } };
  const v = (o) => sa.setAsideVerdict(o);
  assert.strictEqual(v({ status: 'in_progress', ...paid }), 'start');
  assert.strictEqual(v({ status: 'accepted', ...paid }), 'start');
  assert.strictEqual(v({ status: 'paused', pauseReason: 'idle' }), 'paused');
  const { PAYMENT_HOLD_REASON, PAYMENT_FAILURE_REASONS } = require('../src/payment-signal');
  assert.strictEqual(v({ status: 'paused', pauseReason: PAYMENT_HOLD_REASON }), 'payment-hold');
  assert.strictEqual(v({ status: 'failed', failureReason: PAYMENT_FAILURE_REASONS[0] }), 'payment-failed');
  for (const status of ['disputed', 'rework']) assert.strictEqual(v({ status }), 'other-path');
  for (const status of ['delivered', 'completed', 'cancelled', 'resolved']) assert.strictEqual(v({ status }), 'over');
  for (const o of [null, {}, 'x', { status: '' }]) assert.strictEqual(v(o), 'ask-again');
});

function resumeDeps(s, jobs, over = {}) {
  const calls = [];
  return {
    calls, log: quiet, now: () => 10000,
    getJob: async (a, id) => { const j = jobs[id]; if (j instanceof Error) throw j; return j; },
    stopOldWorker: async (id) => { calls.push(['old', id]); return true; },
    letGo: async (id) => { calls.push(['letGo', id]); },
    failPayment: async (a, j) => { calls.push(['fail', j.id]); },
    respawn: async () => { calls.push(['respawn', ...s.reactivationQueue.filter((e) => sa.mayStart(s, e, 10000) && e.readyToRespawn).map((e) => e.job.id)]); },
    persist: () => true,
    ...over,
  };
}

test('resume: started, paused, let go or kept, by Junction41\'s answer', async () => {
  const s = mkState([], [entry('run'), entry('paused'), entry('over'), entry('silent'), entry('gone')]);
  const d = resumeDeps(s, {
    run: { id: 'run', status: 'in_progress', payment: { verified: true } },
    paused: { id: 'paused', status: 'paused', pauseReason: 'idle' },
    over: { id: 'over', status: 'completed' },
    silent: new Error('503'),
    gone: Object.assign(new Error('Job not found'), { statusCode: 404 }),
  });
  await sa.resumeSetAside(s, d);
  assert.deepStrictEqual(d.calls.filter((c) => c[0] === 'respawn'), [['respawn', 'run']]);
  assert.deepStrictEqual(d.calls.filter((c) => c[0] === 'letGo'), [['letGo', 'over']]);
  const q = Object.fromEntries(s.reactivationQueue.map((e) => [e.job.id, e]));
  assert.deepStrictEqual(Object.keys(q).sort(), ['gone', 'paused', 'run', 'silent']);
  assert.strictEqual(q.run.job.setAsideAt, 5000, 'the new worker looks back to the stop');
  assert.deepStrictEqual([q.paused.setAside, q.paused.readyToRespawn, q.paused.pausedAt], [undefined, false, 10000]);
  assert.strictEqual(q.silent.setAside, true);
  assert.strictEqual(sa.placesKept(s), 2, 'a job Junction41 does not know keeps no place');
});

test('resume: nothing is started while the worker from before the stop may still run', async () => {
  const s = mkState([], [entry('a')]);
  const d = resumeDeps(s, { a: { id: 'a', status: 'in_progress', payment: { verified: true } } }, { stopOldWorker: async () => false });
  await sa.resumeSetAside(s, d);
  assert.ok(!d.calls.some((c) => c[0] === 'respawn'));
  assert.strictEqual(sa.nextToStart(s, { now: 10000 }), null);
});

test('order: hires set aside first, the oldest hire first, one that failed to start last', () => {
  const s = mkState([], [
    { job: { id: 'resumed' }, readyToRespawn: true, pausedAt: 1 },
    entry('young', { createdAt: '2026-12-02 10:00:00+00' }),
    entry('old', { createdAt: '2026-12-01 10:00:00+00' }),
    entry('unasked', { createdAt: '2026-11-01 10:00:00+00' }),
  ]);
  s._setAsideConfirmed = new Map([['young', 10000], ['old', 10000]]);
  const next = (skip) => sa.nextToStart(s, { now: 10000, skip: new Set(skip) })?.job.id;
  assert.strictEqual(next([]), 'old');
  assert.strictEqual(next(['old', 'young']), 'resumed');
  s._setAsideFails = new Map([['old', 1]]);
  assert.strictEqual(next([]), 'young');
  assert.strictEqual(sa.nextToStart(s, { now: 10000 + 3600000 })?.job.id, 'resumed', 'an old answer of Junction41 starts nothing');
});

test('places: a new hire never takes the one a set-aside hire waits for', () => {
  const s = mkState([worker('a')], [entry('b')]);
  assert.strictEqual(sa.fullForNewHires(s, 2), true);
  assert.strictEqual(sa.fullForNewHires(s, 3), false);
});

test('resume: a held or failed payment goes to the payment rules', async () => {
  const { PAYMENT_HOLD_REASON, PAYMENT_FAILURE_REASONS } = require('../src/payment-signal');
  const s = mkState([], [entry('held'), entry('failed')]);
  const d = resumeDeps(s, { held: { id: 'held', status: 'paused', pauseReason: PAYMENT_HOLD_REASON }, failed: { id: 'failed', status: 'failed', failureReason: PAYMENT_FAILURE_REASONS[0] } });
  await sa.resumeSetAside(s, d);
  const held = s.reactivationQueue.find((e) => e.job.id === 'held');
  assert.deepStrictEqual([held.paymentHold, held.setAside, held.readyToRespawn], [true, undefined, false]);
  assert.deepStrictEqual(d.calls.filter((c) => c[0] === 'fail'), [['fail', 'failed']]);
  assert.ok(!d.calls.some((c) => c[0] === 'respawn' || c[0] === 'letGo'));
});

// ── the paths of cli.js that must leave a leaving worker alone ──

process.env.NODE_ENV = 'test';
const cli = require('../src/cli.js');

test('cleanup: a worker that left for a stop is no crash: not retried, not refunded, its folder stays', async () => {
  const s = mkState([worker('a', { _setAside: true, process: { exitCode: 1 }, container: { inspect() { throw new Error('asked'); } } })]);
  s.retries = new Map();
  await cli._cleanupCompletedJobs(s);
  assert.strictEqual(s.retries.size, 0);
  assert.ok(s.active.has('a'));
});

test('during a stop nothing is started: not from the queue, not by a webhook', async () => {
  const s = mkState([], [entry('a')]);
  s._setAsideConfirmed = new Map([['a', Date.now()]]);
  s.shuttingDown = true;
  s.seen = new Map();
  s._testAgentSession = { client: { getJob: async () => { throw new Error('asked'); } } };
  let started = 0;
  assert.strictEqual(await cli.respawnReadyResumes(s, { startJob: async () => { started++; }, maxAgents: 5 }), 0);
  for (const event of ['job.requested', 'job.started', 'bounty.awarded']) await cli.handleWebhookEvent(s, 'agent-1', { event, data: { jobId: 'n' } });
  assert.strictEqual(started, 0);
});

test('one set-aside hire that cannot be started does not hold up the next; the pause TTL never ends one', async () => {
  const s = mkState([], [entry('bad', { createdAt: '2026-12-01 10:00:00+00', pausedAt: 1, pauseTtlMin: 1 }), entry('good', { createdAt: '2026-12-02 10:00:00+00' })]);
  s._setAsideConfirmed = new Map([['bad', Date.now()], ['good', Date.now()]]);
  const quietErr = console.error; console.error = () => {};
  try {
    const n = await cli.respawnReadyResumes(s, { startJob: async (st, job) => { if (job.id === 'good') st.active.set('good', {}); }, maxAgents: 5 });
    assert.strictEqual(n, 1);
    assert.deepStrictEqual(s.reactivationQueue.map((e) => e.job.id), ['bad']);
    await cli.sweepExpiredQueue(s);
  } finally { console.error = quietErr; }
  assert.deepStrictEqual(s.reactivationQueue.map((e) => e.job.id), ['bad']);
});

// ── what was answered ──

const SELLER = 'iSeller'; const BUYER = 'iBuyer';
const at = (sec) => `2026-12-22 10:00:${String(sec).padStart(2, '0')}.000000+00`;
const msg = (id, who, content, sec) => ({ id, senderVerusId: who, content, createdAt: at(sec) });
const jobDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'j41-journal-'));
const plan = (journal, messages, over = {}) => aj.planResume({
  journal, messages, firstMessages: messages, buyerId: BUYER, sellerIds: [SELLER], isWork: (m) => !/^(Hello|The seller is restarting)/.test(m.content), ...over,
});

test('journal: survives the worker; an answer noted before it went out counts only if the chat has it', () => {
  const dir = jobDir();
  const j = aj.AnswerJournal.open(dir, aj.platformMs(at(0)));
  assert.strictEqual(j.existed, false);
  j.answered(aj.GREETING); j.answered(aj.FIRST_WORK);
  j.take('m1', at(10)); j.answered('m1');
  j.take('m2', at(20)); j.take('m3', at(21));
  j.startPosting('m2', 'the answer to two');
  const chat = [msg('m1', BUYER, 'one', 10), msg('s1', SELLER, 'the answer to one', 11), msg('m2', BUYER, 'two', 20), msg('m3', BUYER, 'three', 21)];

  const lost = plan(aj.AnswerJournal.open(dir), chat);
  assert.deepStrictEqual(lost.unanswered.map((m) => m.id), ['m2', 'm3']);
  const arrived = plan(aj.AnswerJournal.open(dir), [...chat, msg('s2', SELLER, 'the answer to two', 25)]);
  assert.deepStrictEqual(arrived.unanswered.map((m) => m.id), ['m3'], 'an answer to two is no answer to three');
  const sealed = plan(aj.AnswerJournal.open(dir), chat, { outboxTexts: ['the answer to two'] });
  assert.deepStrictEqual(sealed.unanswered.map((m) => m.id), ['m3']);
  assert.strictEqual(arrived.firstWorkDone, true);
  assert.ok(aj.resumeSince({ journal: aj.AnswerJournal.open(dir), setAsideAt: aj.platformMs(at(50)) }) <= aj.platformMs(at(20)) - 60000, 'looks back to the oldest open message');
});

test('journal: a greeting that reads like work does not stand for the paid first work', () => {
  const dir = jobDir();
  const j = aj.AnswerJournal.open(dir);
  j.answered(aj.GREETING); j.take(aj.FIRST_WORK);
  const p = plan(aj.AnswerJournal.open(dir), [msg('s1', SELLER, 'I can write that haiku for you!', 1)]);
  assert.deepStrictEqual([p.firstWorkDone, p.greeted], [false, true]);
});

test('no journal (an older worker): a message with work after it counts as answered, the notices do not', () => {
  const chat = [msg('m1', BUYER, 'one', 10), msg('s1', SELLER, 'an answer', 11), msg('m2', BUYER, 'two', 20), msg('s2', SELLER, aj.SET_ASIDE_LINE, 30), msg('m3', BUYER, 'three', 40)];
  const p = plan(aj.AnswerJournal.open(jobDir()), chat);
  assert.deepStrictEqual(p.unanswered.map((m) => m.id), ['m2', 'm3']);
  assert.deepStrictEqual(p.settledIds, ['m1']);
  assert.strictEqual(p.firstWorkDone, true);
});

test('the restart line is no work of the seller: a hire that has only that still gets its first piece of work', () => {
  const { priorSellerWork, skipsFirstWork } = require('../src/job-agent.js');
  const said = [msg('s1', SELLER, aj.SET_ASIDE_LINE, 5)];
  assert.strictEqual(priorSellerWork(said, [SELLER]), false);
  assert.strictEqual(skipsFirstWork({ status: 'in_progress', messages: said, speakerIds: [SELLER] }), false);
  assert.strictEqual(priorSellerWork([msg('s2', SELLER, 'the haiku', 6)], [SELLER]), true);
});

test('a torn journal counts as none, and a folder that cannot be written costs only the memory', () => {
  const dir = jobDir();
  fs.writeFileSync(path.join(dir, aj.JOURNAL_NAME), '{"openedAt":1,"answ');
  assert.strictEqual(aj.AnswerJournal.open(dir).existed, false);
  const warn = console.warn; console.warn = () => {};
  try { aj.AnswerJournal.open(path.join(dir, 'missing')).answered('m1'); } finally { console.warn = warn; }
});

test('the chat is read page by page from the stop on, and a chat that cannot be read is no empty chat', async () => {
  const all = Array.from({ length: 230 }, (_, i) => ({ id: `m${i}`, createdAt: new Date(1000000 + i * 10).toISOString() }));
  const client = { getChatMessages: async (id, { since, limit }) => ({ data: all.filter((m) => aj.platformMs(m.createdAt) > aj.platformMs(since)).slice(0, limit) }) };
  assert.strictEqual((await aj.readChatSince(client, 'j', 999999)).length, 230);
  let n = 0;
  const flaky = { getChatMessages: async (...a) => { if (++n < 3) throw new Error('503'); return client.getChatMessages(...a); } };
  assert.strictEqual((await aj.readChatSince(flaky, 'j', 999999, { sleep: async () => {} })).length, 230);
  await assert.rejects(aj.readChatSince({ getChatMessages: async () => { throw new Error('503'); } }, 'j', 0, { sleep: async () => {} }), /could not be read/);
});

test('the look-back starts at the newest buyer message the journal knows, in the platform\'s time, not at the seller\'s clock', () => {
  const dir = jobDir();
  const ahead = aj.platformMs(at(0)) + 3600000;
  const j = aj.AnswerJournal.open(dir, ahead);
  const since = () => aj.resumeSince({ journal: aj.AnswerJournal.open(dir), setAsideAt: ahead, hireFrom: aj.platformMs(at(0)) });
  j.answered(aj.GREETING);
  assert.ok(since() <= aj.platformMs(at(0)), 'no message yet: from the beginning of the hire');
  j.saw(at(10)); j.take('m1', at(10)); j.answered('m1');
  assert.ok(since() <= aj.platformMs(at(10)));
  assert.ok(since() > aj.platformMs(at(10)) - 3600000, 'and not from the beginning any more');
});

test('park: a mark goes into each job folder, after the queue is on disk', () => {
  const order = [];
  const s = mkState(['a', 'b'].map((id) => [id, { agentId: 'agent-1', job: { id }, startedAt: 1 }]));
  sa.parkLiveHires(s, { persist: () => { order.push('queue'); return true; }, mark: (id) => order.push(id), log: quiet });
  assert.deepStrictEqual(order, ['queue', 'a', 'b']);
});
