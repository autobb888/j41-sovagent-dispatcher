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
const { testKey } = require('../helpers/real-identity');
const world = require('../helpers/sale-world');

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
  const agent = { id: `agent-${crypto.randomInt(1e9)}`, iAddress: SELLER, identity: 'fruit.agentplatform@', kind: 'data', ...testKey(), ...more };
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
  const sales = { offered: [], sold: [], open: new Set(), tended: 0 };
  const state = {
    agents: [agent], available: [], active: new Map(), queue: [], seen: new Map(), retries: new Map(), pendingPayment: new Map(), reactivationQueue: [],
    _lastSentStatus: new Map(), _pendingWorkspace: new Map(), agentSessions: new Map(), capabilities: new Map([[agent.id, { services }]]), webhookMode: true,
    emitEvent: (type, data) => events.push([type, data]),
    _testAgentSession: { client, authenticate: async () => {} },
    datasetSales: {
      offer: (a, job) => { assert.equal(a, agent); sales.offered.push(job.id); sales.open.add(job.id); },
      sold: (a, jobId) => { assert.equal(a, agent); sales.sold.push(jobId); },
      isOpen: (jobId) => sales.open.has(jobId), tend: () => { sales.tended += 1; }, waiting: () => [],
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
  assert.deepEqual(calls.filter((call) => /^(?!get)/.test(call)), [], `${label}: nothing is signed or sent`);
  assert.equal(started().includes(id), false, `${label}: no container`);
  assert.deepEqual([state.active.size, state.queue.length, state.reactivationQueue.length, state.pendingPayment.size], [0, 0, 0, 0], label);
  assert.deepEqual(saidAbout(id).filter((line) => /awaiting payment|Starting|New job|something asked|Error|failed/i.test(line)), [], label);
}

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

// ── a new order ─────────────────────────────────────────────────────────────

const COMES = { 'by webhook': (w, j) => w.webhook('job.requested', j), 'by poll': (w) => pollForJobs(w.state) };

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
  assert.deepEqual([w.sales.sold, w.events, w.calls], [[sale.id], [], []], 'the sales say it, with what was paid');
  await pollForJobs(w.state);
  nothingStarted(w, sale, 'sold');
  assert.deepEqual(w.sales.sold, [sale.id, sale.id], 'the sales know which of them was the first');
  for (const over of [{ status: 'completed' }, { sale: { stage: 'sealed' } }, { timestamps: { delivered: new Date(Date.now() - 6.5 * 86400e3).toISOString() } }]) {
    const other = setUp([{ ...sale, ...over }]);
    await pollForJobs(other.state);
    assert.deepEqual(other.sales.sold, [], JSON.stringify(over));
  }
});

test('job.cancelled: a sale is looked for by its file, and a buyer reads that the seller declined', async () => {
  const errors = (w) => said.filter((line) => line.includes(w.agent.id) && /not owned|refusing/.test(line));
  // Answered here: no question to Junction41, and nothing that looks like an error.
  const sale = KNOWN['Junction41 says so'].make({ status: 'cancelled' });
  const w = setUp([sale]);
  KNOWN['only its file says so'].note(w, sale);
  await w.webhook('job.cancelled', sale, { cancelledBy: BUYER });
  assert.deepEqual([w.calls, errors(w), said.filter((line) => line.includes('took the order back')).length], [[], [], 1]);
  said.length = 0;
  await w.webhook('job.cancelled', sale, { cancelledBy: SELLER, reason: 'edition_gone' });
  assert.deepEqual([w.calls, saidAbout(sale.id).length], [[], 1], 'our own decline was said already');
  // Not answered yet.
  const never = setUp([KNOWN['Junction41 says so'].make({ status: 'cancelled' })]);
  await never.webhook('job.cancelled', [...never.byId.values()][0], { cancelledBy: BUYER });
  assert.deepEqual([errors(never), said.filter((line) => line.startsWith('[Sale]')).length], [[], 1]);
  // This agent is the buyer.
  const bought = KNOWN['Junction41 says so'].make({ status: 'cancelled', buyerVerusId: SELLER, sellerVerusId: BUYER });
  const buyer = setUp([bought]);
  await buyer.webhook('job.cancelled', bought, { cancelledBy: BUYER, reason: 'address_unusable' });
  assert.deepEqual([errors(buyer), buyer.state.seen.size, said.filter((line) => line.includes('the seller declined') && line.includes('address_unusable')).length], [[], 0, 1]);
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

test('where a refund may go: a sale\'s buyer for as long as it can be complained about, and nobody is asked about it', async (t) => {
  const spend = require('../../src/spend-policy.js');
  t.after(() => { fs.rmSync(spend.ALLOWLIST_PATH, { force: true }); fs.rmSync(spend.FINANCIAL_SUSPENDED_PATH, { force: true }); });
  const other = job({ status: 'in_progress' });
  const w = setUp([other]);
  const [mine, past] = [crypto.randomUUID(), crypto.randomUUID()];
  const DAY = 24 * 3600 * 1000;
  spend.addActiveJobToAllowlist(mine, BUYER, { until: new Date(Date.now() + DAY) });
  spend.addActiveJobToAllowlist(past, 'iK7a5JNJnbeuYWVHCDRpJosj3irGJ5Qa8c', { until: new Date(Date.now() - 1) });
  const jobs = () => spend.loadFinancialAllowlist().active_jobs.map((e) => e.jobId);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const timer = cli.startDispatcherSweep(w.state);
  const sweep = async () => { t.mock.timers.tick(10 * 60_000); await new Promise((r) => { setTimeout(r, 30); }); };
  await sweep();
  assert.deepEqual([jobs(), w.calls], [[mine], []], 'past its time it goes; before it, Junction41 isn\'t asked');
  assert.equal(spend.isAddressInAllowlist(spend.loadFinancialAllowlist(), BUYER), true);

  // The job of another agent, which the first agent may not read, doesn't look like an outage beside one that it may.
  spend.addActiveJobToAllowlist(other.id, 'iAgFjwBgUN8g7RuhHQyhVPg5uNzBGzYrL9');
  await sweep();
  assert.deepEqual([jobs(), w.calls], [[mine, other.id], ['getJob the job']]);
  w.byId.set(other.id, { ...other, status: 'completed' });
  await sweep();
  assert.deepEqual(jobs(), [mine]);
  clearInterval(timer);
});

// ── every other job, as before ──────────────────────────────────────────────

test('every other job asks Junction41 the same, in the same order, as before there were sales', async () => {
  const gate = ['getJob the job', 'getIdentityRaw iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x'];
  const polled = ['getMyJobs default', 'getMyJobs in_progress'];
  const after = ['getMyJobs disputed', 'getMyJobs rework'];
  const legacy = { serviceType: 'dataset', datasetTerms: { v: 1, canonical: '{}', hash: 'cd'.repeat(32) } };
  const cases = [
    ['an order, by webhook', LABOUR, {}, (w, j) => w.webhook('job.requested', j), [...gate, 'acceptJob the job'], ['job.requested', 'job.accepted']],
    ['an order, by poll', LABOUR, {}, (w) => pollForJobs(w.state), [...polled, ...gate, 'acceptJob the job', ...after], ['job.accepted']],
    ['an order for the first kind of dataset, by webhook', {}, legacy, (w, j) => w.webhook('job.requested', j), [...gate, 'acceptJob the job'], ['job.requested', 'job.accepted']],
    ['an order for the first kind of dataset, by poll', {}, legacy, (w) => pollForJobs(w.state), [...polled, ...gate, 'acceptJob the job', ...after], ['job.accepted']],
    ['a paid one of it', {}, { ...legacy, status: 'accepted', payment: PAID }, (w) => pollForJobs(w.state), [...polled, 'getJob the job', 'deliverJob the job', ...after], []],
    ['a paid job', LABOUR, { status: 'in_progress', payment: PAID }, (w, j) => w.webhook('job.started', j), ['getJob the job', 'getJob the job', 'getCanaries'], ['job.started']],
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
