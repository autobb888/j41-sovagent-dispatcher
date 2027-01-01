'use strict';
// The sale of a sealed dataset goes to src/dataset-sales.js and to nothing else: whatever Junction41 says of it, in
// whatever order, nothing is accepted, awaited for payment, delivered or started. And every other job goes the same way
// as before. The real handlers of cli.js, with a Junction41 that notes each call.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
require('./lib/preload.js'); // loopback only, and no Docker
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-sale-start-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { test, after, beforeEach } = require('node:test');
const cli = require('../../src/cli.js');
const { keyOf } = require('../helpers/key-of');
const { testKey } = require('../helpers/real-identity');
const { AS_PAID, AS_SIGNED, NO_NODE } = require('../helpers/signed-hire');
const world = require('../helpers/sale-world');
const { identityOf } = require('../helpers/sealed-seller-scene');

const { handleWebhookEvent, pollForJobs, respawnReadyResumes, queueDisputedJobForRespawn, reconcileOrphanedDisputes } = cli;
const DISPATCHER = path.join(HOME, '.j41', 'dispatcher');
const JOBS = path.join(DISPATCHER, 'jobs');
const SELLER = 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x';
const BUYER = 'iG711VyeYrRLBWoH88yMQuB6XFrB6TY2Km';
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const said = [];
beforeEach(() => { said.length = 0; });
for (const how of ['log', 'warn', 'error']) {
  const print = console[how];
  console[how] = (...args) => { said.push(args.join(' ')); if (process.env.SAY) print(...args); };
}
const saidAbout = (jobId) => said.filter((line) => line.includes(jobId) || line.includes(jobId.slice(0, 8)));

/** A dispatcher with one data agent. `jobs`: what Junction41 has. */
function setUp(jobs, { agent: more = {}, services = [{ id: 'svc-1', serviceType: 'dataset', price: 0 }] } = {}) {
  const keys = testKey();
  const agent = { id: `agent-${crypto.randomInt(1e9)}`, iAddress: SELLER, identity: 'fruit.agentplatform@', kind: 'data', ...keys, key: keyOf(keys), ...more };
  const agentDir = path.join(DISPATCHER, 'agents', agent.id);
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'agent-config.json'), JSON.stringify({ executor: 'webhook' })); // no model to ask whether it is there
  const calls = [];
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const answers = {
    getMyJobs: async ({ status } = {}) => ({ data: [...byId.values()].filter((j) => (status ? j.status === status : j.status !== 'in_progress')) }),
    getJob: async (id) => byId.get(id),
    getIdentityRaw: async () => ({ data: { identity: { contentmultimap: {} } } }),
    getIdentityKeys: async (iaddress) => ({ iaddress }),
    getService: async () => null,
  };
  const client = new Proxy({}, {
    get: (_, name) => (name === 'then' ? undefined : async (...args) => {
      const [what] = args;
      calls.push([name, ...(what && typeof what === 'object' ? [what.status || 'default'] : what === undefined ? [] : [byId.has(what) ? 'the job' : what])].join(' '));
      return answers[name] ? answers[name](...args) : {};
    }),
  });
  const events = [];
  const sales = { offered: [], sold: [], open: new Set(), tended: 0, tidied: [], notNow: [], woken: [], disputed: [] };
  const state = {
    agents: [agent], available: [], active: new Map(), queue: [], seen: new Map(), retries: new Map(), pendingPayment: new Map(), reactivationQueue: [],
    _lastSentStatus: new Map(), _pendingWorkspace: new Map(), agentSessions: new Map(), capabilities: new Map([[agent.id, { services }]]), webhookMode: true, hireChecks: AS_SIGNED, paymentLook: AS_PAID,
    emitEvent: (type, data) => events.push([type, data]),
    chainSource: NO_NODE,
    _testAgentSession: { client, authenticate: async () => {} },
    datasetSales: {
      offer: (a, job) => { assert.equal(a, agent); sales.offered.push(job.id); sales.open.add(job.id); },
      sold: (a, jobId) => { assert.equal(a, agent); sales.sold.push(jobId); },
      notNow: (jobId) => sales.notNow.push(jobId), lookAgain: (jobId) => sales.woken.push(jobId),
      disputed: (a, jobId, by = null) => { assert.equal(a, agent); sales.disputed.push([jobId, by]); },
      isOpen: (jobId) => sales.open.has(jobId), tend: () => { sales.tended += 1; }, tidy: (unheard) => { sales.tidied.push({ unheard: [...unheard], heard: sales.disputed.length }); }, waiting: () => [],
    },
  };
  return { agent, state, calls, events, sales, answers, byId, webhook: (event, job, data = {}) => handleWebhookEvent(state, agent.id, { event, data: { jobId: job.id, ...data }, jobId: job.id }) };
}

const job = (over = {}) => ({
  id: crypto.randomUUID(), jobHash: 'ab'.repeat(16), buyerVerusId: BUYER, sellerVerusId: SELLER, serviceId: 'svc-1', status: 'requested', amount: 1, currency: 'VRSCTEST',
  description: 'x', payment: { verified: false }, delivery: null, timestamps: { created: new Date().toISOString() }, ...over,
});
const TERMS = { v: 2, datasetId: 'apples', canonical: '{}', hash: 'cd'.repeat(32) };
const PAID = { verified: true, txid: 'aa'.repeat(32) };
/** A sale as Junction41 has it, or one that this computer alone knows to be one: its answer leaves that out. */
const KNOWN = {
  'Junction41 says so': { make: (over) => job({ serviceType: 'dataset', datasetTerms: TERMS, sale: { stage: 'hired' }, ...over }), note: () => {} },
  'only its file says so': {
    make: (over) => job({ serviceType: 'agent', ...over }),
    note: ({ agent }, { id }) => {
      const dir = path.join(DISPATCHER, 'agents', agent.id, 'datasets', 'sales');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${id}.json`), '{}');
    },
  },
};
const LABOUR = { services: [{ id: 'svc-1', serviceType: 'agent', price: 1 }], agent: { kind: 'agent' } };

const started = () => (fs.existsSync(JOBS) ? fs.readdirSync(JOBS) : []);
/** Nothing is promised, awaited, delivered, queued or started for this job. */
function nothingStarted({ state, calls }, { id }, label) {
  assert.deepEqual(calls.filter((call) => /^(?!get|request GET)/.test(call)), [], `${label}: nothing is signed or sent`);
  assert.equal(started().includes(id), false, `${label}: no container`);
  assert.deepEqual([state.active.size, state.queue.length, state.reactivationQueue.length, state.pendingPayment.size], [0, 0, 0, 0], label);
  assert.deepEqual(saidAbout(id).filter((line) => /awaiting payment|Starting|New job|something asked|Error|failed/i.test(line)), [], label);
}

const COMES = { 'by webhook': (w, j) => w.webhook('job.requested', j), 'by poll': (w) => pollForJobs(w.state) };

/** Every way into startJob: what brings a job there, and how the job is then. */
const WAYS = {
  'a poll that finds it paid': { over: { status: 'in_progress', payment: PAID }, go: (w) => pollForJobs(w.state) },
  'a poll that finds it accepted and paid': { over: { status: 'accepted', payment: PAID }, go: (w) => pollForJobs(w.state) },
  'a poll that finds it accepted and not paid': { over: { status: 'accepted' }, go: (w) => pollForJobs(w.state) },
  'job.started': { over: { status: 'in_progress', payment: PAID }, go: (w, j) => w.webhook('job.started', j) },
  'bounty.awarded': { over: {}, go: (w, j) => w.webhook('bounty.awarded', j) },
  'job.disputed': { over: { status: 'disputed', payment: PAID }, go: (w, j) => w.webhook('job.disputed', j) },
  'job.dispute.filed': { over: { status: 'disputed', payment: PAID }, go: (w, j) => w.webhook('job.dispute.filed', j) },
  'a dispute that a poll finds': { over: { status: 'disputed', payment: PAID }, go: (w) => pollForJobs(w.state) },
  'an accepted rework': { over: { status: 'rework', payment: PAID }, go: async (w, j) => { await w.webhook('job.dispute.rework_accepted', j); await pollForJobs(w.state); } },
  'a queue of jobs to go on with': {
    over: { status: 'in_progress', payment: PAID },
    go: async (w, j) => {
      w.state.reactivationQueue.push({ job: j, agentId: w.agent.id, pausedAt: 1, pauseTtlMin: 60, readyToRespawn: false });
      await w.webhook('job.resumed', j);
    },
  },
};

test('a sale never starts anything, whatever is said of it', async () => {
  for (const [known, { make, note }] of Object.entries(KNOWN)) {
    for (const [way, { over, go }] of Object.entries(WAYS)) {
      for (const wasSeen of [false, true]) {
        const label = `${way}, ${known}${wasSeen ? ', seen before' : ''}`;
        const sale = make(over);
        const w = setUp([sale], known === 'only its file says so' ? LABOUR : {});
        note(w, sale);
        if (wasSeen) w.state.seen.set(sale.id, Date.now());
        await go(w, sale);
        nothingStarted(w, sale, label);
        assert.equal(w.state.seen.has(sale.id), wasSeen, `${label}: it is as new as it was`);
      }
    }
  }
});

/** What an answer of Junction41 may leave out of a sale. The last two say of no job that it is one. */
const HALVES = { whole: [], 'no sale': ['sale'], 'no sale and terms': ['sale', 'datasetTerms'], 'no sale, terms and type': ['sale', 'datasetTerms', 'serviceType'] };
const saysSale = (heard) => Boolean(heard && (heard.sale || heard.sealedSale || (heard.datasetTerms && heard.datasetTerms.v === 2)));
/** The whole table: how the sale is, who sells it, what each answer leaves out, whether its file is here, and how it comes. */
function* tellings() {
  const who = {
    'a data agent': {},
    'a labour agent that sells data too': { services: [{ id: 'svc-2', serviceType: 'agent', price: 1 }, { id: 'svc-1', serviceType: 'dataset', price: 0 }], agent: { kind: 'agent' } },
  };
  for (const status of ['requested', 'accepted', 'in_progress']) {
    for (const payment of [PAID, { verified: false }]) {
      for (const [seller, options] of Object.entries(who)) {
        for (const full of Object.keys(HALVES)) {
          for (const hasFile of [false, true]) {
            const one = { status, payment, seller, options, full, hasFile };
            for (const list of Object.keys(HALVES)) yield { ...one, way: 'poll', list };
            for (const way of ['job.requested', 'job.started', 'bounty.awarded', 'job.disputed']) {
              for (const event of [{}, { sealedSale: true }]) yield { ...one, way, event, ...(way === 'job.disputed' && { status: 'disputed' }) };
            }
          }
        }
      }
    }
  }
}

test('whatever says that it is a sale, it is one: however half the other answers are, nothing is promised, awaited or started', async () => {
  const wrong = [];
  const count = { all: 0, unknown: 0, unknownAndStarted: 0, offered: 0, notNow: 0 };
  for (const { status, payment, seller, options, full, hasFile, way, list, event } of tellings()) {
    const label = `${way}, ${status}, ${payment.verified ? 'paid' : 'not paid'}, ${seller}, list: ${list || '-'}, event: ${JSON.stringify(event)}, job: ${full}, file: ${hasFile}`;
    const sale = KNOWN['Junction41 says so'].make({ status, payment });
    const without = (names) => Object.fromEntries(Object.entries(sale).filter(([name]) => !names.includes(name)));
    const w = setUp([sale], options);
    let isKnown = hasFile;
    const giveOut = (answer) => { isKnown ||= saysSale(answer); return answer; };
    w.answers.getJob = async () => giveOut(without(HALVES[full]));
    w.answers.getMyJobs = async (asked) => ({ data: (asked.status ? asked.status === status : status !== 'in_progress') ? [giveOut(without(HALVES[list]))] : [] });
    if (hasFile) KNOWN['only its file says so'].note(w, sale);
    said.length = 0;
    if (way === 'poll') await pollForJobs(w.state); else await w.webhook(way, sale, giveOut(event));
    const { state, sales } = w;
    const done = [
      ...w.calls.filter((call) => /^(?!get)/.test(call)), ...(started().includes(sale.id) ? ['a container'] : []), ...(state.pendingPayment.size ? ['awaits money'] : []),
      ...(state.queue.length + state.reactivationQueue.length + state.active.size ? ['queued'] : []), ...(state.seen.size ? ['seen'] : []),
    ];
    const isOrder = way === 'job.requested' || (way === 'poll' && status === 'requested');
    const expected = !isOrder || !isKnown ? [0, 0] : full === 'whole' ? [1, 0] : [0, 1];
    if (isKnown && done.length > 0) wrong.push(`${label}: ${done.join(', ')}`);
    if (String([sales.offered.length, sales.notNow.length]) !== String(expected)) wrong.push(`${label}: offered, and put off, ${[sales.offered.length, sales.notNow.length]} and not ${expected}`);
    count.all += 1;
    count.unknown += isKnown ? 0 : 1;
    count.unknownAndStarted += !isKnown && done.length > 0 ? 1 : 0;
    count.offered += sales.offered.length;
    count.notNow += sales.notNow.length;
  }
  assert.deepEqual(wrong.slice(0, 20), [], `${wrong.length} of ${count.all}`);
  assert.equal(count.all, 1152);
  // Where nothing at all says it, it goes as any other job does.
  assert.ok(count.unknown > 50 && count.unknownAndStarted > 40 && count.offered > 50 && count.notNow > 50, JSON.stringify(count));
});

test('an order that is known to be a sale and whose answer is half is looked at again by the next poll', async () => {
  for (const [how, comes] of Object.entries(COMES)) {
    const sale = KNOWN['Junction41 says so'].make();
    const w = setUp([sale]);
    w.answers.getJob = async () => { const { sale: _, ...half } = sale; return half; };
    await comes(w, sale);
    await pollForJobs(w.state);
    nothingStarted(w, sale, how);
    assert.deepEqual([w.sales.offered, w.sales.notNow], [[], [sale.id, sale.id]], how);
    w.answers.getJob = async () => sale;
    await pollForJobs(w.state);
    assert.deepEqual(w.sales.offered, [sale.id], how);
  }
  // The event says it, and the job can't be read: it isn't awaited as if it had been accepted.
  const sale = KNOWN['Junction41 says so'].make();
  const w = setUp([sale]);
  w.answers.getJob = async () => { throw new Error('it is already busy'); };
  await w.webhook('job.requested', sale, { sealedSale: true });
  assert.equal(w.state.pendingPayment.size, 0);
  KNOWN['only its file says so'].note(w, sale);
  await w.webhook('job.requested', sale);
  assert.equal(w.state.pendingPayment.size, 0, 'or its file says it');
  // One that was awaited before anybody knew what it is isn't awaited any more, however far it is.
  for (const status of ['requested', 'accepted']) {
    const next = setUp([KNOWN['Junction41 says so'].make({ status })]);
    const [id] = next.byId.keys();
    next.state.pendingPayment.set(id, { accepted: true });
    await pollForJobs(next.state);
    assert.equal(next.state.pendingPayment.size, 0, status);
  }
});

test('the same ways do start a job that isn\'t a sale', async () => {
  for (const [way, { over, go }] of Object.entries(WAYS)) {
    const other = job({ serviceType: 'agent', ...over });
    const w = setUp([other], LABOUR);
    await go(w, other);
    const isStarted = started().includes(other.id) || w.calls.some((call) => /^(acceptJob|deliverJob)/.test(call)) || w.state.pendingPayment.size > 0 || w.state.reactivationQueue.length > 0;
    assert.equal(isStarted, true, way);
  }
});

test('the doors themselves: neither a container nor a rental is started for a sale', async () => {
  for (const [known, { make, note }] of Object.entries(KNOWN)) {
    const sale = make({ status: 'in_progress', payment: PAID });
    const w = setUp([sale]);
    note(w, sale);
    for (const door of ['startJob', 'startRentalJobWired']) {
      said.length = 0;
      await cli[door](w.state, sale, w.agent);
      assert.deepEqual([started().includes(sale.id), w.calls], [false, []], `${door}, ${known}`);
      assert.match(said.join('\n'), /Nothing was started/, door);
    }
  }
});

test('all places are taken: a sale isn\'t put in the queue either', async () => {
  const sale = KNOWN['Junction41 says so'].make({ status: 'in_progress', payment: PAID });
  const other = job({ serviceType: 'agent', status: 'in_progress', payment: PAID });
  const w = setUp([sale, other], LABOUR);
  for (let i = 0; i < 200; i += 1) w.state.active.set(`taken-${i}`, { agentInfo: w.agent });
  await w.webhook('job.started', sale);
  await w.webhook('job.started', other);
  assert.deepEqual(w.state.queue.map((j) => j.id), [other.id]);
});

test('a job to go on with that is a sale leaves the queue, and the next one is started', async () => {
  const sale = KNOWN['Junction41 says so'].make({ status: 'in_progress', payment: PAID });
  const other = job({ status: 'in_progress', payment: PAID });
  const w = setUp([sale, other], LABOUR);
  for (const [i, j] of [sale, other].entries()) w.state.reactivationQueue.push({ job: j, agentId: w.agent.id, pausedAt: i + 1, pauseTtlMin: 60, readyToRespawn: true });
  const asked = [];
  const count = await respawnReadyResumes(w.state, { startJob: async (state, j) => { asked.push(j.id); state.active.set(j.id, {}); } });
  assert.deepEqual([asked, count, w.state.reactivationQueue], [[other.id], 1, []]);
});

test('a complaint about a sale: said once to the seller, with what to do, and nobody is sent to answer it', async () => {
  for (const { make, note } of Object.values(KNOWN)) {
    const sale = make({ status: 'disputed', payment: PAID });
    const w = setUp([sale]);
    note(w, sale);
    assert.deepEqual(await queueDisputedJobForRespawn(w.state, sale.id, { agentId: w.agent.id }), { sale: true });
    const summary = await reconcileOrphanedDisputes(w.state, { queueDisputedJobForRespawn: async () => { throw new Error('asked to start it'); } });
    assert.deepEqual([summary.checked, summary.skipped, summary.orphaned, summary.failed], [1, 1, 0, 0]);
    await w.webhook('job.disputed', sale);
    const lines = said.filter((line) => line.startsWith('[Dispute]') && line.includes(sale.id));
    assert.equal(lines.length, 1, lines.join('\n'));
    assert.ok(lines[0].includes(`j41-dispatcher respond-dispute ${sale.id} --agent ${w.agent.id}`), lines[0]);
    assert.match(lines[0], /--message "\.\.\." --action rejected, or with --action refund --refund-percent <1-100>$/, 'a refund needs its percentage');
    assert.deepEqual(w.events.filter(([type]) => /^dispute\.(unresolved|reconcile)/.test(type)), []);
  }
});

test('what is said of a complaint is what the check has found so far, and each only once', async () => {
  const by = '2026-12-23T10:00:00.000Z';
  const sale = KNOWN['Junction41 says so'].make({ status: 'disputed', payment: PAID, sale: { stage: 'released', deliveryNumber: 1, check: { status: 'pending' }, deliverAgainBy: null, disputeAnswer: null } });
  const w = setUp([sale]);
  const say = async (over, status = 'disputed') => {
    said.length = 0;
    sale.status = status;
    Object.assign(sale.sale, over);
    for (let i = 0; i < 2; i++) await reconcileOrphanedDisputes(w.state, { queueDisputedJobForRespawn: async () => { throw new Error('asked to start it'); } });
    return said.filter((line) => line.startsWith('[Dispute]')).join('\n');
  };
  assert.match(await say({}), /^\[Dispute\] [^\n]* is checking it with the buyer's key[^\n]*Wait for that: if the data is wrong, this program sends it again by itself\.[^\n]*--action refund --refund-percent 100$/);
  assert.equal(await say({ check: { status: 'running' } }), '');
  assert.match(await say({ check: { status: 'passed' } }), /it is what was sold\. Answer the buyer: [^\n]*--action rejected/);
  assert.match(await say({ check: { status: 'error' } }), /Look at it on Junction41/);
  // It is asked for again: that is for the sales, and nothing for the seller to do.
  w.sales.disputed.length = 0;
  assert.equal(await say({ check: { status: 'failed' }, deliverAgainBy: by }, 'rework'), '');
  assert.deepEqual(w.sales.disputed, [[sale.id, by], [sale.id, by]]);
  assert.match(await say({ deliveryNumber: 2, deliverAgainBy: null }), /for the second time\. What follows comes by itself: you owe the buyer the whole amount/);
  assert.equal(await say({ check: null, disputeAnswer: { action: 'refund', refundPercent: 100 } }), '', 'answered');
  nothingStarted(w, sale, 'a complaint');
});

test('wrong data: the sales hear of it by the event and by every poll, also behind a full list of others', async () => {
  const by = '2026-12-23T10:00:00.000Z';
  const sale = KNOWN['Junction41 says so'].make({ status: 'rework', payment: PAID, sale: { stage: 'released', deliveryNumber: 1, check: { status: 'failed' }, deliverAgainBy: by } });
  const w = setUp([sale]);
  await w.webhook('job.delivery_check_failed', sale, { codes: ['ORDER'], deliveryNumber: 1, deliverAgainBy: by });
  assert.deepEqual([w.sales.disputed, w.calls], [[[sale.id, by]], []]);
  said.length = 0; // the event's name
  await pollForJobs(w.state);
  assert.deepEqual(w.sales.disputed.slice(1), [[sale.id, by]]);
  nothingStarted(w, sale, 'wrong data');
  // A program that is stopping begins nothing: the next one finds it.
  w.state.shuttingDown = true;
  await w.webhook('job.delivery_check_failed', sale, { deliverAgainBy: by });
  assert.equal(w.sales.disputed.length, 2);
  w.state.shuttingDown = false;

  const others = Array.from({ length: 25 }, () => job({ status: 'rework', reworkInvoice: { status: 'requested', extensionId: 'e' } }));
  const busy = setUp([...others, sale]);
  busy.answers.getMyJobs = async ({ status, limit = 20, offset = 0 } = {}) => ({ data: [...busy.byId.values()].filter((j) => j.status === status).slice(offset, offset + limit) });
  const summary = await reconcileOrphanedDisputes(busy.state, { queueDisputedJobForRespawn: async () => {} });
  assert.deepEqual([busy.sales.disputed, summary.checked], [[[sale.id, by]], 21], 'of the others only the first 20, as before');

  // More than 20 disputes: each is looked at, a sale's and any other. One that the lists have no room for leaves the cleaning undone.
  const dispute = KNOWN['Junction41 says so'].make({ status: 'disputed', payment: PAID, sale: { stage: 'released', deliveryNumber: 1, check: { status: 'pending' } } });
  const many = setUp([...Array.from({ length: 25 }, () => job({ status: 'disputed' })), dispute]);
  many.answers.getMyJobs = async ({ status, limit = 20, offset = 0 } = {}) => ({ data: [...many.byId.values()].filter((j) => j.status === status).slice(offset, offset + limit) });
  const all = await reconcileOrphanedDisputes(many.state, { queueDisputedJobForRespawn: async () => {} });
  assert.deepEqual([many.sales.disputed, all.checked, all.unheard], [[[dispute.id, null]], 26, []]);
  for (let i = 0; i < 480; i += 1) { const j = job({ status: 'disputed' }); many.byId.set(j.id, j); }
  const more = await reconcileOrphanedDisputes(many.state, { queueDisputedJobForRespawn: async () => {} });
  assert.deepEqual([more.checked, more.unheard], [500, [many.agent.id]]);

  // It ended: whoever is at work on it looks again, and no refund comes of the event.
  await w.webhook('job.dispute.resolved', sale, { action: 'defaulted', refundAmount: 1, currency: 'VRSCTEST', legId: `hire:${sale.id}` });
  assert.deepEqual([w.sales.woken, fs.existsSync(path.join(DISPATCHER, 'pending-refunds.json'))], [[sale.id], false]);
});

// ── a new order ─────────────────────────────────────────────────────────────

test('an order for a dataset is given to the sales, and neither accepted nor awaited', async () => {
  for (const [how, comes] of Object.entries(COMES)) {
    const sale = KNOWN['Junction41 says so'].make();
    const w = setUp([sale]);
    await comes(w, sale);
    nothingStarted(w, sale, how);
    assert.deepEqual([w.sales.offered, w.state.seen.has(sale.id)], [[sale.id], false], how);
    assert.deepEqual(w.events.filter(([type]) => type !== 'job.requested'), [], how);
    // As long as it is being answered nothing is asked about it again.
    w.calls.length = 0;
    await pollForJobs(w.state);
    assert.deepEqual([w.sales.offered.length, w.calls.filter((call) => call.startsWith('getJob') || call.startsWith('getIdentity'))], [1, []], how);
  }
});

test('hires that a stop set aside wait for their places: a new hire waits behind them, and a sale, which needs none, is answered', async () => {
  for (const [how, comes] of Object.entries(COMES)) {
    const [says, file] = Object.values(KNOWN).map(({ make }) => make());
    const other = job({ serviceType: 'agent' });
    const w = setUp([says, file, other], LABOUR);
    KNOWN['only its file says so'].note(w, file);
    for (let i = 0; i < 200; i += 1) w.state.reactivationQueue.push({ setAside: true, job: { id: `set-aside-${i}` }, agentId: w.agent.id, pausedAt: 1 });
    for (const j of how === 'by poll' ? [says] : [says, file, other]) await comes(w, j);
    assert.deepEqual([w.sales.offered, w.sales.notNow], [[says.id], [file.id]], how);
    assert.ok(!w.calls.some((call) => call.startsWith('acceptJob')), `${how}: the hire waits`);
  }
});

test('a poll deletes old sales only once it has heard what is disputed', async () => {
  const dispute = KNOWN['Junction41 says so'].make({ status: 'disputed', payment: PAID, sale: { stage: 'released', deliveryNumber: 1, check: { status: 'pending' } } });
  const w = setUp([dispute]);
  await pollForJobs(w.state);
  assert.deepEqual([w.sales.disputed.length, w.sales.tidied], [1, [{ unheard: [], heard: 1 }]]);
  // Junction41 doesn't answer for this agent: what it keeps of its sales isn't touched.
  const { getMyJobs } = w.answers;
  w.answers.getMyJobs = async (o) => { if (o?.status === 'disputed') throw new Error('503'); return getMyJobs(o); };
  await pollForJobs(w.state);
  assert.deepEqual(w.sales.tidied[1].unheard, [w.agent.id]);
});

test('every poll tends the sales, and the orders are asked for in a call of their own', async () => {
  const w = setUp([]);
  await pollForJobs(w.state);
  await pollForJobs(w.state);
  assert.equal(w.sales.tended, 2);
  // 20 newer jobs, and the order behind them.
  const sale = KNOWN['Junction41 says so'].make();
  const { getMyJobs } = w.answers;
  w.byId.set(sale.id, sale);
  w.answers.getMyJobs = async (o) => (o.status ? getMyJobs(o) : { data: [] });
  await pollForJobs(w.state);
  assert.deepEqual(w.sales.offered, [sale.id]);
});

/** Junction41's list: the newest first, 20 without a limit and 100 at most. */
const pagesOf = (all, asked = []) => async ({ status, limit = 20, offset = 0 } = {}) => {
  if (status === 'requested') asked.push([limit, offset]);
  return { data: all().filter((j) => (status ? j.status === status : j.status !== 'in_progress')).slice(offset, offset + Math.min(limit, 100)) };
};

test('all pages of the orders are read: the one that waits behind 250 others has its turn too', async () => {
  // 249 jobs that this computer has seen already, and the order before all of them.
  const sale = KNOWN['Junction41 says so'].make();
  const w = setUp([...Array.from({ length: 249 }, () => job()), sale], LABOUR);
  for (const id of w.byId.keys()) if (id !== sale.id) w.state.seen.set(id, Date.now());
  w.state.capabilities.set(w.agent.id, { services: [...LABOUR.services, { id: 'svc-1', serviceType: 'dataset', price: 0 }] });
  const asked = [];
  w.answers.getMyJobs = pagesOf(() => [...w.byId.values()], asked);
  await pollForJobs(w.state);
  assert.deepEqual([w.sales.offered, asked], [[sale.id], [[100, 0], [100, 100], [100, 200]]]);
  assert.deepEqual(w.calls.filter((call) => /^getMyJobs/.test(call)).length, 3 + 3 + 2, 'the other lists are asked for once, and that of the accepted ones where the newest list is full');
  assert.deepEqual(said.filter((line) => /or more/.test(line)), []);
  // There is an end to it, and it is said.
  const many = Array.from({ length: 2100 }, () => job());
  for (const { id } of many) w.state.seen.set(id, Date.now());
  w.answers.getMyJobs = pagesOf(() => many, (asked.length = 0, asked));
  await pollForJobs(w.state);
  assert.equal(asked.length, 20);
  assert.deepEqual(said.filter((line) => /or more/.test(line)), [`[Poll] ${w.agent.id}: it has 2000 open orders or more, and only the newest 2000 are read.`]);
});

test('the list of the orders doesn\'t come: the other jobs have their turn, and it is said', async () => {
  for (const failsAt of [0, 100]) {
    const other = job({ serviceType: 'agent', serviceId: 'svc-2' });
    const orders = Array.from({ length: 120 }, () => KNOWN['Junction41 says so'].make());
    const w = setUp([other, ...orders], { ...LABOUR, services: [{ id: 'svc-1', serviceType: 'dataset', price: 0 }, { id: 'svc-2', serviceType: 'agent', price: 1 }] });
    for (const { id } of orders.slice(0, 80)) w.state.seen.set(id, Date.now());
    const pages = pagesOf(() => [...w.byId.values()]);
    w.answers.getMyJobs = async (o = {}) => {
      if (o.status === 'requested' && (o.offset || 0) === failsAt) throw new Error('503\u001b[31m');
      return o.status ? pages(o) : { data: [other] };
    };
    said.length = 0;
    await pollForJobs(w.state);
    assert.deepEqual([...w.state.pendingPayment.keys()], [other.id], `${failsAt}: the other job is accepted`);
    assert.equal(w.sales.offered.length > 0, failsAt > 0, 'what came is used');
    const lines = said.filter((line) => line.startsWith(`[Poll] ${w.agent.id}: the list of open orders`));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /didn't come whole \(503.*next poll/);
    assert.ok(!lines[0].includes('\u001b'));
  }
});

test('more orders than a poll can look at: each has its turn, the one that waits longest first, and new ones aren\'t held up', async () => {
  // A seller who sells by invitation only, and 130 strangers.
  const { makeSubDD, VDXF_KEYS } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
  const strangers = Array.from({ length: 130 }, () => KNOWN['Junction41 says so'].make());
  const w = setUp(strangers);
  w.answers.getMyJobs = pagesOf(() => [...w.byId.values()]);
  w.answers.getIdentityRaw = async () => ({ data: { identity: { contentmultimap: { [VDXF_KEYS.agent.status]: [makeSubDD(VDXF_KEYS.agent.status, 'invite')] } } } });
  fs.writeFileSync(path.join(DISPATCHER, 'agents', w.agent.id, 'agent-config.json'), JSON.stringify({ executor: 'webhook', buyerAllowlist: ['iK7a5JNJnbeuYWVHCDRpJosj3irGJ5Qa8c'] }));
  const looked = [];
  const { getJob } = w.answers;
  w.answers.getJob = async (id) => { looked.push(id); return getJob(id); };
  const ids = strangers.map((j) => j.id).reverse(); // the oldest first
  const poll = async () => { looked.length = 0; await pollForJobs(w.state); return [...looked].sort(); };
  assert.deepEqual(await poll(), ids.slice(0, 50).sort());
  assert.deepEqual(await poll(), ids.slice(50, 100).sort());
  assert.deepEqual(await poll(), [...ids.slice(100), ...ids.slice(0, 20)].sort());
  // A new one comes, and another is taken back.
  const next = KNOWN['Junction41 says so'].make();
  w.byId.delete(ids[21]);
  const others = [...w.byId.values()];
  w.byId.clear();
  for (const j of [next, ...others]) w.byId.set(j.id, j);
  assert.deepEqual(await poll(), [next.id, ids[20], ...ids.slice(22, 70)].sort());
  assert.equal(said.filter((line) => line.includes('recovered job')).length, 200, 'nothing is said of those that aren\'t looked at');
  // Those that cost no question take nobody's turn.
  for (const [what, note] of Object.entries({
    'seen before': (s, id) => s.state.seen.set(id, 1),
    'awaited for payment': (s, id) => s.state.pendingPayment.set(id, { accepted: true }),
    'at work': (s, id) => s.state.active.set(id, { agentInfo: s.agent }),
    // Orders only stay in the queue while every place is taken.
    'in the queue': (s, id) => { s.state.queue.push({ id, assignedAgent: s.agent }); s.state.active.set(`other-${id}`, { agentInfo: s.agent, agentId: s.agent.id }); },
    'a sale that is being answered': (s, id) => s.sales.open.add(id),
  })) {
    const s = setUp([KNOWN['Junction41 says so'].make(), ...Array.from({ length: 50 }, () => KNOWN['Junction41 says so'].make())]);
    s.answers.getMyJobs = pagesOf(() => [...s.byId.values()]);
    const [first, ...rest] = s.byId.keys();
    if (what === 'awaited for payment') for (const id of rest) s.byId.set(id, job({ id }));
    for (const id of rest) note(s, id);
    await pollForJobs(s.state);
    assert.deepEqual(s.sales.offered, [first], what);
  }
});

test('who may buy, and from which listing, is asked of a sale as of any other order', async () => {
  const { addBuyerAllowlistEntry } = require('../../src/buyer-allowlist');
  const { makeSubDD, VDXF_KEYS } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
  const invite = { data: { identity: { contentmultimap: { [VDXF_KEYS.agent.status]: [makeSubDD(VDXF_KEYS.agent.status, 'invite')] } } } };
  for (const [how, comes] of Object.entries(COMES)) {
    for (const [what, { answer, list = [], over = {}, isOffered }] of Object.entries({
      'by invitation, a stranger': { answer: invite, list: ['iK7a5JNJnbeuYWVHCDRpJosj3irGJ5Qa8c'], isOffered: false },
      'by invitation, on the list': { answer: invite, list: [BUYER], isOffered: true },
      'what the chain says can\'t be read': { answer: null, isOffered: false },
      'from a listing that isn\'t the seller\'s': { over: { serviceId: 'svc-other' }, isOffered: false },
    })) {
      const sale = KNOWN['Junction41 says so'].make(over);
      const w = setUp([sale]);
      if (answer !== undefined) w.answers.getIdentityRaw = async () => { if (!answer) throw new Error('no answer'); return answer; };
      const config = list.reduce(addBuyerAllowlistEntry, { executor: 'webhook' });
      fs.writeFileSync(path.join(DISPATCHER, 'agents', w.agent.id, 'agent-config.json'), JSON.stringify(config));
      await comes(w, sale);
      nothingStarted(w, sale, `${how}, ${what}`);
      assert.deepEqual(w.sales.offered, isOffered ? [sale.id] : [], `${how}, ${what}`);
      if (over.serviceId) assert.equal([...w.state.heldHires.values()][0].jobId, sale.id);
    }
  }
});

test('whose mark on the chain says that orders are sealed: one for data that Junction41 can read is held, with a sentence, and a sale that was begun before goes on', async () => {
  for (const [how, comes] of Object.entries(COMES)) {
    for (const [where, isMarked] of Object.entries({ 'as Junction41 shows it': true, 'as the node alone shows it': true, 'no mark': false, 'the node doesn\'t answer': null })) {
      const [fresh, begun] = [0, 0].map(() => KNOWN['Junction41 says so'].make());
      const w = setUp([fresh, begun]);
      KNOWN['only its file says so'].note(w, begun);
      const identity = (is) => identityOf([{ name: 'Fruit', serviceType: 'dataset', price: 0, status: 'active' }], { iAddress: SELLER, isMarked: is });
      w.answers.getIdentityRaw = async () => ({ data: { identity: identity(where === 'as Junction41 shows it') } });
      if (/the node/.test(where)) {
        w.state.chainSource = { describe: () => ({ state: 'configured' }), getIdentityNow: async () => { if (isMarked === null) throw new Error('no answer'); return { iAddress: SELLER, identity: identity(true) }; } };
      }
      said.length = 0;
      await comes(w, fresh);
      if (how === 'by webhook') await comes(w, begun);
      nothingStarted(w, fresh, how);
      const held = [...(w.state.heldHires?.values() ?? [])].map(({ jobId, code }) => [jobId, code]);
      assert.deepEqual([[...w.sales.offered].sort(), held], isMarked ? [[begun.id], [[fresh.id, 'SEALED_ONLY']]] : [[...(isMarked === false ? [fresh.id] : []), begun.id].sort(), []], `${how}, ${where}`);
      assert.equal(saidAbout(fresh.id).some((line) => /can be read by Junction41, so it isn't taken/.test(line)), isMarked === true, saidAbout(fresh.id).join('\n'));
      assert.ok(!saidAbout(fresh.id).some((line) => /accept-job/.test(line)), 'nobody is told to take it by hand');
      await pollForJobs(w.state);
      assert.equal(said.filter((line) => /nobody knows just now whether its orders are all sealed/.test(line)).length, isMarked === null ? 1 : 0, 'said once');
    }
  }
});

/** What else is sold, each as Junction41 lists it. */
const SOLD = {
  work: { serviceType: 'agent', kind: 'agent', price: 1 }, 'a computer': { serviceType: 'gpu-rental', kind: 'compute', price: 1 }, 'a model': { serviceType: 'api-endpoint', kind: 'api', price: 1 },
};
for (const [what, { kind, ...service }] of Object.entries(SOLD)) {
  const order = (over) => job({ serviceType: service.serviceType, ...over });
  /** One seller of it, with the mark on the chain as `mark` says: null where the node doesn't answer. */
  const seller = (jobs, mark, sealedOnly) => {
    const w = setUp(jobs, { agent: { kind }, services: [{ id: 'svc-1', verusId: SELLER, ...service }] });
    w.answers.getIdentityRaw = async () => ({ data: { identity: identityOf([{ name: 'It', ...service, status: 'active' }], { iAddress: SELLER, isMarked: false }) } });
    w.state.outboundSshV1 = true; // a computer at home can be reached
    w.answers.request = async (_, url) => (url === '/v1/version' ? { hires: { sealedOnly }, sealedKinds: [] } : {});
    w.state.chainSource = { describe: () => ({ state: 'configured' }), getIdentityNow: async () => { if (mark === null) throw new Error('no answer'); return { iAddress: SELLER, identity: identityOf([{ name: 'It', ...service, status: 'active' }], { iAddress: SELLER, isMarked: mark }) }; } };
    return w;
  };
  const isHeld = (w) => [...(w.state.heldHires?.values() ?? [])].map(({ jobId, code }) => [jobId, code]);
  const isTaken = (w, { id }) => w.calls.includes('acceptJob the job') && !w.state.heldHires?.has(id);

  test(`${what}: once the chain says that the seller's orders are sealed, none is taken that Junction41 can read, whatever Junction41 shows; what was begun goes on`, async () => {
    for (const [how, comes] of Object.entries(COMES)) {
      const fresh = order();
      const begun = order({ status: 'accepted' });
      const w = seller([fresh, begun], true, false);
      said.length = 0;
      await comes(w, fresh);
      assert.deepEqual([isHeld(w), w.calls.filter((call) => /^(?!get|request GET)/.test(call)), started().includes(fresh.id)], [[[fresh.id, 'SEALED_ONLY']], [], false], `${how}\n${said.join('\n')}`);
      assert.ok(saidAbout(fresh.id).some((line) => /can be read by Junction41, so it isn't taken/.test(line)), said.join('\n'));
      assert.ok(!saidAbout(fresh.id).some((line) => /accept-job/.test(line)), 'nobody is told to take it by hand');
      await pollForJobs(w.state);
      assert.deepEqual([w.state.pendingPayment.has(begun.id), isHeld(w).length], [true, 1], how);

      const unmarked = order();
      const free = seller([unmarked], false, false);
      await comes(free, unmarked);
      assert.ok(isTaken(free, unmarked), `${how}, no mark\n${said.join('\n')}`);

      const unread = order();
      const dark = seller([unread], null, false);
      said.length = 0;
      await comes(dark, unread);
      await pollForJobs(dark.state);
      assert.deepEqual([isHeld(dark), dark.calls.includes('acceptJob the job')], [[], false], `${how}, the node doesn't answer`);
      assert.equal(said.filter((line) => /nobody knows just now whether its orders are all sealed/.test(line)).length, 1, 'said once');

      // That Junction41 says that all work is sealed lets work of before go on. Of everything else the mark alone counts.
      const before = order();
      const marked = seller([before], true, true);
      await comes(marked, before);
      fs.rmSync(path.join(DISPATCHER, 'readable-hires.json'), { force: true });
      assert.deepEqual([isHeld(marked).length, isTaken(marked, before)], what === 'work' ? [0, true] : [1, false], `${how}, from before`);

      // What it has of sealed hires can't be read here, so nobody asks the chain for it either.
      const broken = order();
      const torn = seller([broken], false, false);
      fs.symlinkSync('sealed-hires', path.join(DISPATCHER, 'agents', torn.agent.id, 'sealed-hires')); // a link to itself
      await comes(torn, broken);
      assert.deepEqual([isHeld(torn), torn.calls.includes('acceptJob the job')], [[], false], `${how}, its folder is damaged`);
    }
  });
}

test('an order that can\'t be looked at just now is neither awaited nor forgotten', async () => {
  for (const trouble of ['getJob', 'getIdentityRaw', 'no hash']) {
    const sale = KNOWN['Junction41 says so'].make();
    const w = setUp([sale]);
    const answer = w.answers[trouble];
    if (answer) w.answers[trouble] = async () => { throw new Error('it is already busy'); };
    else w.answers.getJob = async () => ({ ...sale, jobHash: null });
    await pollForJobs(w.state);
    assert.deepEqual([w.sales.offered, w.state.pendingPayment.size, w.state.seen.has(sale.id)], [[], 0, false], trouble);
    if (answer) w.answers[trouble] = answer; else w.answers.getJob = async () => sale;
    await pollForJobs(w.state);
    assert.deepEqual(w.sales.offered, [sale.id], trouble);
  }
});

test('the webhook couldn\'t look at the order: the poll does', async () => {
  const sale = KNOWN['Junction41 says so'].make();
  const w = setUp([sale]);
  w.answers.getIdentityRaw = async () => { throw new Error('x'); };
  w.answers.getJob = async () => { throw new Error('it is already busy'); };
  await w.webhook('job.requested', sale);
  assert.deepEqual(w.sales.offered, []);
  const fresh = setUp([sale]);
  fresh.state.pendingPayment = w.state.pendingPayment;
  await pollForJobs(fresh.state);
  assert.deepEqual(fresh.sales.offered, [sale.id]);
});

test('an order that the price check holds: the seller isn\'t told to accept it by hand, and reads what becomes of the money', async () => {
  for (const isPaid of [false, true]) {
    const sale = KNOWN['Junction41 says so'].make({ serviceId: 'svc-other', amount: 4, payment: isPaid ? PAID : { verified: false } });
    const w = setUp([sale]);
    said.length = 0;
    await pollForJobs(w.state);
    const [line, ...more] = saidAbout(sale.id).filter((text) => text.startsWith('[PRICE]'));
    assert.deepEqual(more, []);
    assert.doesNotMatch(line, /accept-job|refund the buyer/i);
    assert.match(line, /can't be accepted by hand/);
    assert.match(line, isPaid ? /already paid 4 VRSCTEST.*refunds list/ : /isn't asked to pay/);
  }
});

test('the program says how many sales wait, and why, where it says it of held hires', async () => {
  const { buildHealthDocument, handleCommand } = require('../../src/control.js');
  const w = setUp([]);
  const waits = { jobId: crypto.randomUUID(), agentId: w.agent.id, why: 'DISK_FULL', text: 'the disk is full. Make room on it', since: '2026-12-17T10:00:00.000Z' };
  w.state.datasetSales.waiting = () => [waits];
  const doc = buildHealthDocument(w.state, Date.now());
  assert.deepEqual([doc.salesWaiting, doc.summary.sales_waiting], [[waits], 1]);
  assert.deepEqual((await handleCommand({ action: 'status' }, w.state, {}, Date.now())).salesWaiting, [waits]);
  // A program that has no sales yet.
  delete w.state.datasetSales;
  assert.deepEqual(buildHealthDocument(w.state, Date.now()).salesWaiting, []);
});

test('without any chain source an order is declined, and with one that doesn\'t answer it waits', async () => {
  for (const [chain, expected] of [['not_configured', ['declineSale the job']], ['unreachable', []]]) {
    const w = setUp([]);
    delete w.state.datasetSales;
    const down = async () => { throw new Error('no answer'); };
    w.state.chainSource = { describe: () => ({ state: chain }), ...(chain === 'unreachable' && { getHeight: down, getIdentityAt: down }) };
    const agentDir = path.join(DISPATCHER, 'agents', w.agent.id);
    await world.publish(agentDir, [{ id: 'apples', content: world.rowsTo(3), price: '0.1' }]);
    const { view } = await world.hire({ agent: w.agent, agentDir, j41: { jobs: new Map() }, buyer: world.newBuyer('bob') });
    w.byId.set(view.id, view);
    w.answers.declineSale = async () => { Object.assign(view.sale, { stage: 'declined' }); return view; };
    const sales = cli.datasetSalesOf(w.state);
    sales.offer(w.agent, view);
    await sales.idle();
    assert.deepEqual(w.calls.filter((call) => !call.startsWith('get')), expected, chain);
    assert.equal(sales.waiting().length, expected.length ? 0 : 1, chain);
  }
});

test('the door asks for the mark of the seller whose price is wanted', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'cli.js'), 'utf8');
  const door = source.slice(source.indexOf('createOrchardDoor({'));
  assert.match(door.slice(0, door.indexOf('});')), /\bisSealedOnly: \(iAddress\) => isMarkedSealed\(state, state\.agents\.find\(\(a\) => a\.iAddress === iAddress\)\),/);
});

test('what the door found for a price isn\'t looked for again by the order: both have one cache', () => {
  const w = setUp([]);
  delete w.state.datasetSales;
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'cli.js'), 'utf8');
  const door = source.slice(source.indexOf('createOrchardDoor({'));
  assert.match(door.slice(0, door.indexOf('});')), /\bpickCache: datasetReadersOf\(state\)\.pickCache,/);
  const sales = source.slice(source.indexOf('state.datasetSales = createSales({'));
  assert.match(sales.slice(0, sales.indexOf('});')), /\bpickCache,/);
});

// ── when it is paid, and when it ends ───────────────────────────────────────

test('a sale that is paid is said to be sold, by the event and by the poll, and nothing else happens', async () => {
  const sale = KNOWN['Junction41 says so'].make({ status: 'delivered', payment: PAID, sale: { stage: 'released' }, timestamps: { delivered: new Date().toISOString() } });
  const w = setUp([sale]);
  await w.webhook('job.released', sale, { buyerVerusId: BUYER });
  assert.deepEqual([w.sales.sold, w.events, w.calls], [[sale.id], [], ['getJob the job']], 'the sales say it, with what was paid');
  await pollForJobs(w.state);
  nothingStarted(w, sale, 'sold');
  assert.deepEqual(w.sales.sold, [sale.id, sale.id], 'the sales know which of them was the first');
  for (const over of [{ status: 'completed' }, { sale: { stage: 'sealed' } }, { timestamps: { delivered: new Date(Date.now() - 6.5 * 86400e3).toISOString() } }]) {
    const other = setUp([{ ...sale, ...over }]);
    await pollForJobs(other.state);
    assert.deepEqual(other.sales.sold, [], JSON.stringify(over));
  }
});

test('job.released is only believed of a sale of this agent: it doesn\'t hold back any other job', async () => {
  const paid = { status: 'in_progress', payment: PAID };
  const cases = [
    ['a job', job(paid), LABOUR, 0],
    ['a sale of somebody else', KNOWN['Junction41 says so'].make({ sellerVerusId: BUYER }), {}, 0],
    ['a sale by its file', KNOWN['only its file says so'].make(paid), {}, 1],
  ];
  for (const [what, j, options, sold] of cases) {
    const w = setUp([j], options);
    if (sold) KNOWN['only its file says so'].note(w, j);
    await w.webhook('job.released', j, { sealedSale: true });
    assert.equal(w.sales.sold.length, sold, what);
    if (what !== 'a job') continue;
    await pollForJobs(w.state);
    assert.equal(started().includes(j.id), true);
    // Who it is can't be asked now: the poll says it.
    w.answers.getJob = async () => { throw new Error('x'); };
    await w.webhook('job.released', j);
    assert.deepEqual(w.sales.sold, []);
  }
});

test('job.cancelled: a sale is looked for by its file, and a buyer reads that the seller declined', async () => {
  const errors = (w) => said.filter((line) => line.includes(w.agent.id) && /not owned|refusing/.test(line));
  // Answered here: nothing that looks like an error. It ends now, and not with its next try.
  const sale = KNOWN['Junction41 says so'].make({ status: 'cancelled' });
  const w = setUp([sale]);
  KNOWN['only its file says so'].note(w, sale);
  await w.webhook('job.cancelled', sale, { cancelledBy: BUYER });
  assert.deepEqual([errors(w), said.filter((line) => line.includes('took the order back')).length, w.sales.woken], [[], 1, [sale.id]]);
  said.length = 0;
  await w.webhook('job.cancelled', sale, { cancelledBy: SELLER, reason: 'edition_gone' });
  const saleLines = () => saidAbout(sale.id).filter((line) => line.startsWith('[Sale]'));
  assert.deepEqual([saleLines(), w.sales.woken.length], [[], 2], 'our own decline was said already');
  // Nobody took it back.
  for (const [data, getJob, text] of [
    [{ cancelledBy: 'j41', reason: 'unanswered\u001b[31m' }, w.answers.getJob, /the order ended \(unanswered[^\u001b]*\)\. Nothing to do/],
    [{ cancelledBy: 'iK7a5JNJnbeuYWVHCDRpJosj3irGJ5Qa8c' }, w.answers.getJob, /the order ended\. Nothing to do/],
    [{}, w.answers.getJob, /the order ended\. Nothing to do/],
    [{}, async () => ({ ...sale, buyerVerusId: undefined }), /the order ended\. Nothing to do/],
    [{ cancelledBy: BUYER }, async () => { throw new Error('x'); }, /the order ended\. Nothing to do/],
  ]) {
    said.length = 0;
    w.answers.getJob = getJob;
    await w.webhook('job.cancelled', sale, data);
    const lines = saleLines();
    assert.deepEqual([lines.length, w.state.seen.size], [1, 0], lines.join('\n'));
    assert.match(lines[0], text);
  }
  said.length = 0;
  // Not answered yet.
  const never = setUp([KNOWN['Junction41 says so'].make({ status: 'cancelled' })]);
  await never.webhook('job.cancelled', [...never.byId.values()][0], { cancelledBy: BUYER });
  assert.deepEqual([errors(never), said.filter((line) => line.startsWith('[Sale]')).length, never.sales.woken.length], [[], 1, 1]);
  // This agent is the buyer.
  const bought = KNOWN['Junction41 says so'].make({ status: 'cancelled', buyerVerusId: SELLER, sellerVerusId: BUYER });
  const buyer = setUp([bought]);
  await buyer.webhook('job.cancelled', bought, { cancelledBy: BUYER, reason: 'address_unusable' });
  assert.deepEqual([errors(buyer), buyer.state.seen.size, said.filter((line) => line.includes('the seller declined') && line.includes('address_unusable')).length], [[], 0, 1]);
  // Nobody declined it: it wasn't paid in time.
  said.length = 0;
  const unpaid = job({ status: 'cancelled', buyerVerusId: SELLER, sellerVerusId: BUYER });
  const late = setUp([unpaid], LABOUR);
  await late.webhook('job.cancelled', unpaid, { reason: 'unpaid' });
  assert.deepEqual([errors(late), said.filter((line) => line.includes('declined')).length], [[], 0]);
  assert.ok(said.some((line) => line.includes(`order ${unpaid.id} ended, because it wasn't paid in full in time. Whatever you paid for it is owed back to you.`)), said.join('\n'));
  // Another kind of job that isn't at work here: as before.
  const other = job({ status: 'cancelled' });
  const stranger = setUp([other], LABOUR);
  await stranger.webhook('job.cancelled', other, { cancelledBy: BUYER });
  assert.deepEqual([errors(stranger).length, stranger.state.seen.size], [1, 0]);
});

test('job.reconnect doesn\'t make a sale new again', async () => {
  const sale = KNOWN['Junction41 says so'].make({ status: 'delivered' });
  const w = setUp([sale]);
  KNOWN['only its file says so'].note(w, sale);
  const other = job();
  for (const { id } of [sale, other]) w.state.seen.set(id, 1);
  await w.webhook('job.reconnect', sale);
  await w.webhook('job.reconnect', other);
  assert.deepEqual([...w.state.seen.keys()], [sale.id]);
});

// ── every other job, as before ──────────────────────────────────────────────

test('every other job asks Junction41 the same, in the same order, as before there were sales', async () => {
  const [first, chain] = ['getJob the job', 'getIdentityRaw iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x'];
  const gate = [first, 'getIdentityRaw', chain]; // does the seller's own VerusID say that every order is sealed?
  const ofWork = [first, 'request GET', 'getIdentityRaw', chain]; // and does Junction41?
  const polled = ['getMyJobs default', 'getMyJobs in_progress'];
  const after = ['getMyJobs disputed', 'getMyJobs rework'];
  const legacy = { serviceType: 'dataset', datasetTerms: { v: 1, canonical: '{}', hash: 'cd'.repeat(32) } };
  const cases = [
    ['an order, by webhook', LABOUR, {}, (w, j) => w.webhook('job.requested', j), [...ofWork, 'acceptJob the job'], ['job.requested', 'job.accepted']],
    ['an order, by poll', LABOUR, {}, (w) => pollForJobs(w.state), [...polled, ...ofWork, 'acceptJob the job', ...after], ['job.accepted']],
    ['an order for the first kind of dataset, by webhook', {}, legacy, (w, j) => w.webhook('job.requested', j), [...gate, 'acceptJob the job'], ['job.requested', 'job.accepted']],
    ['an order for the first kind of dataset, by poll', {}, legacy, (w) => pollForJobs(w.state), [...polled, ...gate, 'acceptJob the job', ...after], ['job.accepted']],
    ['a paid one of it', {}, { ...legacy, status: 'accepted', payment: PAID }, (w) => pollForJobs(w.state), [...polled, 'getJob the job', 'deliverJob the job', ...after], []],
    ['a paid job', LABOUR, { status: 'in_progress', payment: PAID }, (w, j) => w.webhook('job.started', j), ['getJob the job', 'getCanaries'], ['job.started']],
    ['a job that the buyer took back', LABOUR, { status: 'cancelled' }, (w, j) => w.webhook('job.cancelled', j), ['getJob the job'], ['job.cancelled']],
    ['a dispute', LABOUR, { status: 'disputed' }, (w, j) => w.webhook('job.disputed', j), ['getJob the job', 'getJob the job'], ['dispute.filed']],
  ];
  for (const [what, options, over, go, calls, events] of cases) {
    const j = job({ serviceType: 'agent', ...over });
    const w = setUp([j], options);
    await go(w, j);
    assert.deepEqual(w.calls.filter((call) => call !== 'getMyJobs requested'), calls, what);
    assert.deepEqual(w.events.map(([type]) => type).filter((type) => type !== 'dispute.unresolved_agent'), events, what);
    assert.deepEqual([w.sales.offered, w.sales.sold], [[], []], what);
  }
});

test('several jobs in one poll: each has its turn where it had it before there were sales', async () => {
  const legacy = { serviceType: 'dataset', datasetTerms: { v: 1, canonical: '{}', hash: 'cd'.repeat(32) } };
  const [paid, order] = [job({ ...legacy, status: 'accepted', payment: PAID }), job(legacy)];
  const w = setUp([paid, order]);
  const { getMyJobs } = w.answers;
  // The three lists are asked for at once, and one of them may still have the job as it was.
  const asItWas = { ...paid, status: 'requested', payment: { verified: false } };
  w.answers.getMyJobs = async (asked) => (asked.status === 'requested' ? { data: [asItWas, order] } : getMyJobs(asked));
  await pollForJobs(w.state);
  assert.deepEqual(w.calls.filter((call) => /^(deliver|accept)Job/.test(call)), ['deliverJob the job', 'acceptJob the job']);
});
