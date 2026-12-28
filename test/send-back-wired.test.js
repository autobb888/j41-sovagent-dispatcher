'use strict';
/**
 * Work that its buyer sends back, in the dispatcher: the real handlers of cli.js for the poll, the webhook and the clean-up, with one
 * sovagent and one hire. A worker is a program that never runs: here it counts how many are started and what each is told. (With real
 * workers: send-back-worker.test.js.)
 */
process.env.NODE_ENV = 'test';
process.env.J41_MAX_CONCURRENT = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'send-back-wired-'));
process.env.HOME = HOME;
os.freemem = () => 64 * 1024 ** 3;
const dispatcherDir = path.join(HOME, '.j41', 'dispatcher');
fs.mkdirSync(path.join(dispatcherDir, 'agents', 'agent-1'), { recursive: true, mode: 0o700 });
const settings = path.join(dispatcherDir, 'agents', 'agent-1', 'agent-config.json');
fs.writeFileSync(settings, JSON.stringify({ executor: 'webhook', executorUrl: 'http://127.0.0.1:9/' })); // no model is asked whether it is up
fs.writeFileSync(path.join(dispatcherDir, 'config.json'), JSON.stringify({ runtime: 'local' }));
test.after(async () => {
  await new Promise((r) => { setTimeout(r, 100); }); // a worker's log file may still be opening
  fs.rmSync(HOME, { recursive: true, force: true });
});

const workers = [];
const childProcess = require('node:child_process');
const { spawn } = childProcess;
childProcess.spawn = (command, args, options) => {
  if (!String(args?.[0]).endsWith('job-agent.js')) return spawn(command, args, options);
  const worker = Object.assign(new EventEmitter(), {
    id: path.basename(options.env.J41_JOB_DIR), told: [], connected: true, stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 1, exitCode: null, signalCode: null, kill: () => true,
    send(message) { worker.told.push(message); return true; },
    leaves(code) { worker.connected = false; worker.exitCode = code; worker.emit('exit', code, null); },
  });
  workers.push(worker);
  return worker;
};

const cli = require('../src/cli.js');
const { listHeldHires } = require('../src/held-hires');
const { collect } = require('../src/lists/attention');
const { handleCommand } = require('../src/control');
const { clearJobTimeout } = require('../src/job-lifetime');
const { SETTLED_ON_J41 } = require('../src/stranded-refunds');
const { parkLiveHires } = require('../src/set-aside');
const { createHash } = require('node:crypto');
const { keyOf } = require('./helpers/key-of');
const { AS_PAID, AS_SIGNED, SELLER, BUYER } = require('./helpers/signed-hire');
const g = require('./helpers/signing-goldens');

let made = 0;
const at = (minute) => `2026-12-27 10:${String(minute).padStart(2, '0')}:00.000000+00`;

/** A dispatcher whose sovagent has one hire, delivered at minute 1 and sent back. */
function world(t, change = {}) {
  const id = `2222222a-2222-4333-8444-${String(made += 1).padStart(12, '0')}`;
  const agentInfo = { id: 'agent-1', identity: 'shop.agentplatform@', address: g.GOLDEN_ADDRESS, iAddress: SELLER, key: keyOf({ wif: g.goldenWif(), id: 'agent-1', iAddress: SELLER, identity: 'shop.agentplatform@' }) };
  const [said, events] = [[], []];
  const w = { id, said, agentInfo, workers: () => workers.filter((x) => x.id === id), events };
  w.job = {
    id, status: 'in_progress', serviceType: 'agent', serviceId: 'svc-1', buyerVerusId: BUYER, sellerVerusId: SELLER, buyerPayAddress: 'RBuyer', description: 'Translate a page', amount: 3, currency: 'VRSCTEST',
    jobHash: createHash('sha256').update(id).digest('hex'), payment: { verified: true, txid: 'ab'.repeat(32) }, delivery: { hash: 'aa' }, timestamps: { created: at(0), delivered: at(1) }, ...change,
  };
  w.state = {
    agents: [agentInfo], active: new Map(), seen: new Map([[id, Date.now()]]), queue: [], available: [agentInfo], pendingPayment: new Map(), retries: new Map(),
    capabilities: new Map([['agent-1', { services: [{ id: 'svc-1', serviceType: w.job.serviceType, price: 3, verusId: SELLER }] }]]),
    emitEvent: (type, data) => events.push({ type, ...data }), hireChecks: AS_SIGNED, paymentLook: AS_PAID, llmHealth: new Map(),
    _lastSentStatus: new Map(), _pendingWorkspace: new Map(), reactivationQueue: [], computeSupply: { getLeases: () => [] },
    _devUnsafe: true, _containerCrashes: new Map(), _agentErrors: new Map(), _lastExtensionCheck: new Map(),
    _testAgentSession: { client: {
      getJob: async () => { await new Promise((r) => { setImmediate(r); }); return structuredClone(w.job); },
      getMyJobs: async ({ status } = {}) => ({ data: !status || status === w.job.status ? [structuredClone(w.job)] : [] }),
      getExtensions: async () => [], getIdentityRaw: async () => ({ identity: { contentmultimap: {} } }), getService: async () => null, getWorkspaceStatus: async () => { throw new Error('none'); },
    } },
  };
  t.after(() => { w.state.active.forEach(clearJobTimeout); });
  for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, (...a) => said.push(a.join(' ')));
  w.poll = () => cli.pollForJobs(w.state);
  w.webhook = (reason, event = 'job.delivery_rejected') => cli.handleWebhookEvent(w.state, 'agent-1', { event, data: { jobId: id, reason, buyerVerusId: BUYER } });
  w.cleanUp = () => cli._cleanupCompletedJobs(w.state);
  w.held = () => listHeldHires(w.state).find((h) => h.jobId === id);
  /** The seller's word, as `ctl` hands it on, and what they read of the hire in `attention`. */
  w.word = (action) => handleCommand({ action, jobId: id }, w.state, { settleHeldPayment: (jobId, way) => cli.settleHeldPayment(w.state, jobId, way) }, Date.now());
  w.reads = async () => (await collect({ dir: dispatcherDir, running: { held: () => listHeldHires(w.state), disputes: async () => ({ items: [], notAsked: [] }) } })).items.find((i) => i.id === id && i.about === 'hire');
  /** A worker is started for it and doesn't get it done; no other one would. */
  w.fails = async () => { await w.poll(); await w.leaves(61); await w.poll(); };
  w.told = (worker = w.workers().at(-1)) => worker.told.filter((m) => m.type === 'job.delivery_rejected').map((m) => m.data.reason);
  w.again = (minute) => Object.assign(w.job, { status: 'in_progress', timestamps: { ...w.job.timestamps, delivered: at(minute) } });
  /** Junction41's clock closes the hire: the work that came back is still the one that lies there. */
  w.closes = (minute = 9) => Object.assign(w.job, { status: 'delivered', timestamps: { ...w.job.timestamps, delivered: at(minute) } });
  /** The last worker leaves, and the clean-up finds it. */
  w.leaves = async (code) => { w.workers().at(-1).leaves(code); await w.cleanUp(); };
  return w;
}
/** The same with a worker that did the first work and waits. */
async function waiting(t) {
  const w = world(t, { delivery: null, timestamps: { created: at(0) } });
  w.state.seen.clear();
  await w.poll();
  assert.equal(w.workers().length, 1, w.said.join('\n'));
  Object.assign(w.job, { status: 'delivered', delivery: { hash: 'aa' }, timestamps: { created: at(0), delivered: at(1) } });
  await w.poll();
  w.job.status = 'in_progress';
  return w;
}

test('a worker that waits is told once, by whichever comes first: the webhook with the buyer\'s words, or the poll', async (t) => {
  const w = await waiting(t);
  await Promise.all([w.webhook('it does not rhyme'), w.webhook('it does not rhyme')]);
  await w.poll();
  await w.webhook('it does not rhyme');
  assert.deepEqual([w.told(), w.workers().length], [['it does not rhyme'], 1], w.said.join('\n'));
  w.again(2);
  await w.poll();
  await w.webhook('too short');
  await w.poll();
  assert.deepEqual([w.told(), w.workers().length], [['it does not rhyme', undefined], 1], 'the next delivery that came back is told too');
});

test('without a worker one is started, though the webhook and the poll come at the same moment', async (t) => {
  for (const both of [(w) => [w.webhook('a'), w.poll()], (w) => [w.poll(), w.webhook('a')], (w) => [w.webhook('a'), w.webhook('a'), w.poll()]]) {
    const w = world(t);
    await Promise.all(both(w));
    await w.poll();
    await w.webhook('a');
    assert.deepEqual([w.workers().length, w.state.reactivationQueue, w.state._reconcileAttempts.get(w.id).times], [1, [], 1], w.said.join('\n'));
    assert.deepEqual(w.told(), [], 'it was started for this, and needs no telling');
  }
});

test('a hire that isn\'t sent back, or that no worker here does, gets none', async (t) => {
  const nothing = (w, why) => assert.deepEqual([w.workers().length, w.state._reconcileAttempts?.has(w.id) ?? false, w.state.reactivationQueue], [0, false, []], `${why}\n${w.said.join('\n')}`);
  for (const change of [{ status: 'delivered' }, { sealed: { round: 2 } }, { serviceType: 'gpu-rental' }, { serviceType: 'dataset', datasetTerms: {} }, { serviceType: 'api-endpoint' }]) {
    const w = world(t, change);
    await w.webhook('a');
    nothing(w, JSON.stringify(change));
  }
  // An order that doesn't name its kind: what the sovagent sells says it.
  const rental = world(t);
  rental.job.serviceType = undefined;
  rental.state.capabilities.get('agent-1').services[0].serviceType = 'gpu-rental';
  await rental.webhook('a');
  nothing(rental, 'a rented computer');
  const data = world(t);
  data.job.serviceType = undefined;
  data.agentInfo.kind = 'data';
  await data.webhook('a');
  nothing(data, 'data');

  const stops = world(t);
  stops.state.shuttingDown = true;
  await stops.webhook('a');
  nothing(stops, 'the dispatcher stops: the poll after its next start does it');
});

test('its refund: one that the seller has approved keeps it from being started, one that only a crash filed is withdrawn', async (t) => {
  const file = (w, more) => cli.updatePendingRefunds((m) => { m[w.id] = { status: 'pending_approval', reason: 'crash-recovery: killed', refundAmount: 3, orphan: {}, ...more }; });
  const approved = world(t);
  file(approved, { status: 'approved' });
  for (let i = 0; i < 4; i += 1) await approved.poll();
  assert.deepEqual([approved.workers().length, approved.held(), approved.state._reconcileAttempts.has(approved.id)], [0, undefined, false], approved.said.join('\n'));
  const crashed = world(t);
  file(crashed);
  await crashed.poll();
  assert.equal(crashed.workers().length, 1, crashed.said.join('\n'));
  assert.equal(cli.loadPendingRefunds()[crashed.id], undefined);
});

test('it was handed in again before the start: no worker', async (t) => {
  const w = world(t);
  const { client } = w.state._testAgentSession;
  const { getJob } = client;
  client.getJob = async () => ({ ...await getJob(), status: 'delivered' }); // the poll's list is older
  await w.poll();
  assert.deepEqual([w.workers().length, w.state.reactivationQueue], [0, []], w.said.join('\n'));
});

test('a worker that came while it was looked at isn\'t told of a dispute', async (t) => {
  const w = await waiting(t);
  const before = w.workers()[0].told.length;
  assert.deepEqual(await cli.queueDisputedJobForRespawn(w.state, w.id, { agentId: 'agent-1', isSentBack: true }), { forwarded: false });
  assert.equal(w.workers()[0].told.length, before);
});

test('it waits for a place as every other hire does, and is started once', async (t) => {
  const w = world(t);
  const other = { agentId: 'agent-1', agentInfo: w.agentInfo, job: { id: 'other', status: 'in_progress' }, startedAt: Date.now(), process: { connected: true, exitCode: null, send: () => true } };
  w.state.active.set('other', other);
  await w.poll();
  await w.poll();
  assert.deepEqual([w.workers().length, w.state.reactivationQueue.map((e) => [e.job.id, e.sentBack, e.dispute])], [0, [[w.id, 'aa', undefined]]], w.said.join('\n'));
  assert.equal(w.state._reconcileAttempts.get(w.id).times, 1, 'to wait costs no start');
  w.state.active.delete('other');
  await cli.respawnReadyResumes(w.state, { maxAgents: 1 });
  await w.poll();
  assert.deepEqual([w.workers().length, w.state.reactivationQueue], [1, []], w.said.join('\n'));
});

test('a hire that is held at its start isn\'t begun again either', async (t) => {
  const w = world(t);
  w.state.hireChecks = { ...AS_SIGNED, atStart: async () => ({ ok: false, code: 'HIRE_NOT_AS_SIGNED', message: 'it isn\'t what the buyer signed' }) };
  await w.poll();
  assert.deepEqual([w.workers().length, w.held().code], [0, 'HIRE_NOT_AS_SIGNED'], w.said.join('\n'));
});

test('a worker that breaks down has no retry of its own and files no refund: three are started in all, then the seller is told', async (t) => {
  const w = world(t);
  for (const n of [1, 2, 3]) {
    await w.poll();
    assert.equal(w.workers().length, n, w.said.join('\n'));
    await w.leaves(1);
  }
  assert.equal(w.held(), undefined);
  await w.poll();
  await w.poll();
  assert.deepEqual([w.workers().length, w.held().code, w.held().paid, cli.loadPendingRefunds()[w.id]], [3, 'SENT_BACK_NOT_DONE', true, undefined], w.said.join('\n'));
  assert.match(w.held().reason, /^3 workers began it, and none handed it in \(the last one: its worker broke down \(exit 1\)\)$/);
  assert.equal(w.said.filter((line) => /isn't done again: /.test(line)).length, 1, 'said once, not with every poll');
  assert.equal(w.events.filter((e) => e.type === 'job.held').length, 1);

  w.again(5);
  await w.poll();
  assert.deepEqual([w.workers().length, w.held()], [4, undefined], 'the next delivery that comes back has three of its own');
});

test('a worker that waited, heard of it and broke down: the next one does it', async (t) => {
  const w = await waiting(t);
  await w.webhook('a');
  await w.leaves(1);
  assert.equal(w.workers().length, 1);
  await w.poll();
  assert.deepEqual([w.workers().length, w.state._reconcileAttempts.get(w.id).times, cli.loadPendingRefunds()[w.id]], [2, 1, undefined], w.said.join('\n'));
});

test('over the budget: another worker would end the same way, so the seller is told at once', async (t) => {
  const w = world(t);
  await w.poll();
  await w.leaves(61);
  await w.poll();
  assert.deepEqual([w.workers().length, w.held().reason], [1, 'the model used up the part of the price that is set aside for doing it again'], w.said.join('\n'));
});

test('the model is away: no worker is started and no start is used up, and it begins once the model is there', async (t) => {
  const w = world(t);
  w.state.modelGone = new Map([['agent-1', { model: 'm-1', why: 'no such model', fix: 'set another' }]]);
  for (let i = 0; i < 4; i += 1) await w.poll();
  assert.deepEqual([w.workers().length, w.state._reconcileAttempts.has(w.id), w.held().code], [0, false, 'SENT_BACK_NOT_DONE'], w.said.join('\n'));
  assert.match(w.held().reason, /its model m-1 doesn't work .*It begins by itself once that is well again/);
  w.state.modelGone.clear();
  await w.poll();
  assert.deepEqual([w.workers().length, w.held()], [1, undefined], w.said.join('\n'));
  w.state.llmHealth.set('agent-1', { ok: true, at: Date.now() });
  await w.leaves(62);
  assert.equal(w.state.llmHealth.has('agent-1'), false, 'it is asked again before the next start');
});

test('the hire is closed by its time: it stays in the list, and only the money back is left. A complaint of the buyer takes its place', async (t) => {
  const w = world(t);
  await w.poll();
  await w.leaves(61);
  await w.poll();
  w.closes();
  await w.poll();
  assert.equal(w.held().isClosed, true);
  assert.match((await cli.settleHeldPayment(w.state, w.id, 'start')).error, /Its time is over/);
  w.job.status = 'disputed';
  await w.poll();
  assert.equal(w.held(), undefined);
});

test('the seller\'s word: three more workers, or the money back, and then none', async (t) => {
  const w = world(t);
  await w.poll();
  await w.leaves(61);
  await w.poll();
  assert.deepEqual(await cli.settleHeldPayment(w.state, w.id, 'start'), { ok: true, jobId: w.id, way: 'start', isSentBack: true });
  await w.poll();
  assert.deepEqual([w.workers().length, w.held()], [2, undefined], w.said.join('\n'));
  await w.leaves(61);
  await w.poll();
  await cli.settleHeldPayment(w.state, w.id, 'refund');
  const { status, refundAmount, reason } = cli.loadPendingRefunds()[w.id];
  assert.deepEqual([status, refundAmount], ['pending_approval', 3]);
  assert.match(reason, /its buyer sent the work back, and it wasn't done again/);
  await w.poll();
  assert.deepEqual([w.workers().length, w.held()], [2, undefined]);
  cli.updatePendingRefunds((m) => { m[w.id].status = 'rejected'; });
  await w.poll();
  assert.equal(w.workers().length, 3, 'the seller keeps the money, so the work goes on');
});

/** What the seller reads of a round that the clock took, and that this is the end of it: no worker, no refund by itself. */
async function isLost(w, why) {
  const count = w.workers().length;
  await w.poll();
  const { text, do: next } = await w.reads();
  assert.match(text, why);
  assert.match(text, /Its time is over, so nothing can be handed in any more\. The buyer has the work that they sent back, and can complain about it\. To give the money back: /);
  assert.equal(next, `j41-dispatcher ctl held-refund --job ${w.id}`);
  assert.deepEqual([w.workers().length, w.state.reactivationQueue, cli.loadPendingRefunds()[w.id]], [count, [], undefined], w.said.join('\n'));
  assert.equal(w.events.filter((e) => e.type === 'job.held').length, 1, w.said.join('\n'));
  assert.equal((await w.word('held-refund')).ok, true);
  assert.equal(cli.loadPendingRefunds()[w.id].refundAmount, 3);
}

test('the clock closes the hire while a worker does it again: nobody says that it was delivered, and the seller reads what happened', async (t) => {
  for (const isWaiting of [true, false]) {
    const w = isWaiting ? await waiting(t) : world(t);
    await (isWaiting ? w.webhook('a') : w.poll());
    w.closes();
    const handedIn = () => w.events.filter((e) => e.type === 'job.delivered').length;
    const [before, told, times] = [w.said.length, w.workers()[0].told.length, handedIn()];
    await w.poll();
    await w.poll();
    assert.doesNotMatch(w.said.slice(before).join('\n'), /auto-delivered/);
    assert.equal(w.said.slice(before).filter((line) => /its time is over while the work is done again/.test(line)).length, 1, w.said.join('\n'));
    assert.equal(w.workers()[0].told.length, told, 'its session isn\'t ended: that is over since the first work');
    assert.deepEqual([handedIn(), w.held()], [times, undefined], 'its worker is still at it');
    await w.leaves(63);
    await isLost(w, /isn't done again: the new work came too late\. /);
  }
});

test('the worker finds out before the poll that its work came too late', async (t) => {
  const w = world(t);
  await w.poll();
  w.closes();
  await w.leaves(63);
  assert.equal(w.held().isClosed, true);
  await isLost(w, /the new work came too late/);
});

test('its worker breaks down, and the clock closes the hire before another one is there', async (t) => {
  const seen = world(t);
  await seen.poll();
  seen.closes();
  await seen.poll();
  await seen.leaves(1);
  const unseen = world(t);
  await unseen.poll();
  await unseen.leaves(1);
  unseen.closes();
  for (const w of [seen, unseen]) await isLost(w, /isn't done again: its worker broke down \(exit 1\)\. /);
});

const otherHire = (w) => ({ agentId: 'agent-1', agentInfo: w.agentInfo, job: { id: 'other', status: 'in_progress' }, startedAt: Date.now(), process: { connected: true, exitCode: null, send: () => true } });
/** It waits for a place, which another hire has. */
async function queued(t) {
  const w = world(t);
  w.state.active.set('other', otherHire(w));
  await w.poll();
  assert.equal(w.state.reactivationQueue.length, 1, w.said.join('\n'));
  return w;
}

test('it waits for a place until its time is over: the seller reads that, whoever finds it out first, and no worker is started for it', async (t) => {
  const byPoll = await queued(t);
  byPoll.closes();
  await isLost(byPoll, /isn't done again: no place was free for it in time\. /);

  const atStart = await queued(t);
  atStart.closes();
  atStart.state.active.delete('other');
  await cli.respawnReadyResumes(atStart.state, { maxAgents: 1 });
  assert.equal(atStart.held().isClosed, true, atStart.said.join('\n'));
  await isLost(atStart, /no place was free for it in time/);
});

test('its place comes free: it begins with the hire as it is by then, and not at all if its buyer doesn\'t wait for it any more', async (t) => {
  const start = async (w) => { w.state.active.delete('other'); await cli.respawnReadyResumes(w.state, { maxAgents: 1 }); };
  const later = await queued(t);
  later.job.amount = 4;
  await start(later);
  assert.deepEqual([later.workers().length, later.state.active.get(later.id).job.amount], [1, 4], later.said.join('\n'));
  for (const status of ['completed', 'disputed', 'paused']) {
    const w = await queued(t);
    w.job.status = status;
    await start(w);
    assert.deepEqual([w.workers().length, w.state.reactivationQueue, w.held()], [0, [], undefined], `${status}\n${w.said.join('\n')}`);
  }
  const away = await queued(t);
  const { client } = away.state._testAgentSession;
  const { getJob } = client;
  client.getJob = async () => { throw new Error('away'); };
  const next = { job: { id: 'resumed' }, agentId: 'agent-1', pausedAt: Date.now() + 1, readyToRespawn: true };
  away.state.reactivationQueue.push(next);
  away.state.active.delete('other');
  const started = [];
  await cli.respawnReadyResumes(away.state, { maxAgents: 1, startJob: async (state, job) => { started.push(job.id); state.active.set(job.id, { job }); } });
  away.state.active.delete('resumed');
  assert.deepEqual([started, away.state.reactivationQueue.map((e) => e.job.id)], [['resumed'], [away.id]], 'Junction41 couldn\'t say: it waits on, and nobody waits for it');
  client.getJob = getJob;
  await start(away);
  assert.equal(away.workers().length, 1, away.said.join('\n'));
});

test('the clock closes the hire while the dispatcher is stopped, or while it waits for its place after that', async (t) => {
  const stops = (w) => {
    parkLiveHires(w.state, { persist() {}, mark() {}, clearJobTimeout });
    w.state.active.clear();
    w.state.startupComplete = true;
  };
  const stopped = world(t);
  await stopped.poll();
  stops(stopped);
  stopped.closes();
  await isLost(stopped, /isn't done again: this dispatcher was stopped, and its time was over before it went on\. /);

  const w = await waiting(t);
  w.job.status = 'delivered';
  stops(w);
  w.job.status = 'in_progress'; // sent back meanwhile
  w.state.active.set('other', otherHire(w));
  await w.poll();
  assert.deepEqual([w.workers().length, w.state.reactivationQueue.length], [1, 1], w.said.join('\n'));
  w.closes();
  await isLost(w, /this dispatcher was stopped/);
});

test('it is handed in again: nothing is held, also where the same words are the answer', async (t) => {
  for (const [first, change] of [[{}, { delivery: { hash: 'bb' } }], [{ signatures: { delivery: 'a signature' } }, { signatures: { delivery: 'a second one' } }]]) {
    const w = world(t, first);
    await w.poll();
    await w.leaves(1);
    await w.poll();
    Object.assign(w.job, { status: 'delivered', timestamps: { created: at(0), delivered: at(9) }, ...change });
    await w.poll();
    assert.equal(w.said.filter((line) => /auto-delivered/.test(line)).length, 1);
    w.state._lastSentStatus.delete(w.id); // as after a payment that failed
    await w.leaves(1);
    await w.poll();
    assert.equal(w.said.filter((line) => /the work isn't done again yet/.test(line)).length, 1, w.said.join('\n'));
    assert.equal(w.held(), undefined, w.said.join('\n'));
  }
});

test('the poll remembers the hire as `in_progress`, as after a pause: a delivery that came back since is told all the same', async (t) => {
  const w = world(t, { delivery: null, timestamps: { created: at(0) } });
  w.state.seen.clear();
  await w.poll();
  w.state.active.get(w.id).paused = true;
  await w.poll();
  assert.equal(w.state._lastSentStatus.get(w.id), 'in_progress', w.said.join('\n'));
  Object.assign(w.job, { delivery: { hash: 'aa' }, timestamps: { created: at(0), delivered: at(1) } });
  w.state.active.get(w.id).paused = true;
  await w.poll();
  await w.poll();
  assert.deepEqual([w.told().length, w.workers().length], [1, 1], w.said.join('\n'));
});

test('a refund that the seller rejected is opened again by their own word alone, and then no worker begins', async (t) => {
  const w = world(t);
  await w.fails();
  await w.word('held-refund');
  cli.updatePendingRefunds((m) => { m[w.id].status = 'rejected'; });
  await w.fails();
  assert.deepEqual([w.workers().length, w.held().code], [2, 'SENT_BACK_NOT_DONE'], w.said.join('\n'));
  cli.fileHireForRefund(w.state, { job: w.job, agentId: 'agent-1' }, 'no worker stayed with it', { abandoned: true });
  assert.equal(cli.loadPendingRefunds()[w.id].status, 'rejected', 'after their no nothing else files it');
  assert.equal((await w.word('held-refund')).ok, true);
  assert.deepEqual([cli.loadPendingRefunds()[w.id].status, w.held()], ['pending_approval', undefined]);
  await w.poll();
  assert.equal(w.workers().length, 2, w.said.join('\n'));
});

test('the money went back already, or its refund is on its way: `held-refund` files nothing and says so', async (t) => {
  const file = (more) => (w) => cli.updatePendingRefunds((m) => { m[w.id] = { status: 'approved', reason: 'crash-recovery: killed', refundAmount: 3, orphan: {}, ...more }; });
  for (const [before, why] of [
    [(w) => cli.markJobRefunded(w.id), /it was refunded/],
    [file({ status: 'rejected', refundTxid: 'cd'.repeat(32) }), /it was refunded/],
    [file({ status: 'rejected', disputeId: 'd-1' }), /one is on file already \(rejected\)/],
    [file(), /one is on file already \(approved\): j41-dispatcher refunds list/],
    [file({ status: 'rejected', rejectedReason: SETTLED_ON_J41 }), /it was refunded/],
  ]) {
    const w = world(t);
    await w.fails();
    before(w);
    const onFile = cli.loadPendingRefunds()[w.id];
    const said = await w.word('held-refund');
    assert.match(said.error ?? 'none', why);
    assert.deepEqual([said.ok, cli.loadPendingRefunds()[w.id], w.held().code], [undefined, onFile, 'SENT_BACK_NOT_DONE']);
  }
});

test('a hire that cost nothing: no word about money, and it is off the list at the seller\'s word, for good', async (t) => {
  for (const isOver of [false, true]) {
    for (const word of ['held-dismiss', 'held-refund']) {
      const w = world(t, { amount: 0, payment: null });
      await w.fails();
      if (isOver) w.closes();
      await w.poll();
      const { text, do: next } = await w.reads();
      assert.equal(w.held().paid, false);
      assert.doesNotMatch(`${text} ${next} ${w.said.join(' ')}`, /money|held-refund|paid/i);
      assert.match(text, /To take it off this list: j41-dispatcher ctl held-dismiss --job/);
      assert.equal(next, `j41-dispatcher ctl ${isOver ? 'held-dismiss' : 'held-start'} --job ${w.id}`);
      const said = await w.word(word);
      assert.deepEqual([said.error, said.isFree], [undefined, word === 'held-refund' ? true : undefined]);
      await w.poll();
      await w.poll();
      assert.deepEqual([w.held(), w.workers().length, cli.loadPendingRefunds()[w.id]], [undefined, 1, undefined], w.said.join('\n'));
      if (isOver) continue;
      w.again(5);
      await w.poll();
      assert.equal(w.workers().length, 2, 'the next delivery that comes back is worked on');
    }
  }
});

test('the dispatcher stopped in the middle: its hire goes on by the way of every hire that was set aside, and by no other', async (t) => {
  const w = world(t);
  await w.poll();
  parkLiveHires(w.state, { persist() {}, mark() {}, clearJobTimeout });
  w.state.active.clear();
  assert.equal(w.state.reactivationQueue[0].setAside, true);
  await w.webhook('a');
  assert.deepEqual([w.workers().length, w.state.reactivationQueue.length], [1, 1], w.said.join('\n'));
});

test('a dispute after it is a dispute: its worker hears of that, and a breakdown then counts as before', async (t) => {
  for (const hears of [(w) => w.poll(), (w) => w.webhook('b', 'job.disputed')]) {
    const w = await waiting(t);
    await w.webhook('a');
    Object.assign(w.job, { status: 'disputed', dispute: { action: 'pending', reason: 'b' } });
    await hears(w);
    assert.equal(w.workers()[0].told.filter((m) => m.type === 'dispute.filed').length, 1);
    await w.leaves(1);
    assert.equal(w.workers().length, 2, 'the retry of a worker that broke down');
  }
});
