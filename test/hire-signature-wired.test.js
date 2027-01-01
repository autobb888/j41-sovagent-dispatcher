'use strict';
/**
 * The check of a hire's signature (src/hire-signature.js), and of its payment (src/work-payment-check.js), where hires are taken and
 * started: the real handlers of cli.js, a buyer with a key of their own, and what a Verus node and Junction41 say of it. A worker is
 * a program that never runs: here it counts whether one is started, and with which task.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hire-wired-'));
process.env.HOME = HOME;
process.env.NODE_ENV = 'test';
const dispatcherDir = path.join(HOME, '.j41', 'dispatcher');
const agentDir = path.join(dispatcherDir, 'agents', 'agent-1');
fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(agentDir, 'agent-config.json'), JSON.stringify({ executor: 'webhook' })); // no model is asked whether it is up
fs.writeFileSync(path.join(dispatcherDir, 'config.json'), JSON.stringify({ runtime: 'local' }));
fs.writeFileSync(path.join(dispatcherDir, 'config.toml'), `
[compute]
enabled = true
[compute.providers.card0]
type = "home-gpu"
agent_id = "agent-1"
ssh_hostname = "gpu.example.com"
ssh_tunnel_port = 2222
memory_mb = 8192
disk_gb = 40
`);
test.after(async () => {
  await new Promise((r) => { setTimeout(r, 100); }); // a worker's log file may still be opening
  fs.rmSync(HOME, { recursive: true, force: true });
});

/** Every worker that was started: {id, task}, the task as its folder has it. */
const workers = [];
const childProcess = require('node:child_process');
const { spawn } = childProcess;
childProcess.spawn = (command, args, options) => {
  if (!String(args?.[0]).endsWith('job-agent.js')) return spawn(command, args, options);
  const dir = options.env.J41_JOB_DIR;
  workers.push({ id: path.basename(dir), task: fs.readFileSync(path.join(dir, 'description.txt'), 'utf8') });
  return Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 1, exitCode: null, send: () => true, kill: () => true });
};

const cli = require('../src/cli.js');
const { partyOf } = require('../src/job-parties');
const { lineHashOf } = require('../src/job-parties');
const { noteOlderBuyer } = require('../src/refund-payee');
const { listHeldHires } = require('../src/held-hires');
const { handleCommand } = require('../src/control');
const { clearJobTimeout } = require('../src/job-lifetime');
const { readSession } = require('../src/session-allowance');
const { keyOf } = require('./helpers/key-of');
const { newBuyer, newJob, shopOn, signedJob, chainOf, BUYER, SELLER } = require('./helpers/signed-hire');
const { buildHireAcceptV1 } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { verifyMessage } = require('@junction41/sovagent-sdk/dist/index.js');
const g = require('./helpers/signing-goldens');

const buyer = newBuyer();
const stranger = newBuyer();
let made = 0;

/** A dispatcher with one sovagent and one job, which Junction41 shows as `w.job`. */
function world(t, { isWhole = false, ...change } = {}) {
  const chain = chainOf(buyer);
  if (isWhole) shopOn(chain);
  const [accepted, said, events, delivered, yes] = [[], [], [], [], []];
  const key = keyOf({ wif: g.goldenWif(), id: 'agent-1', iAddress: SELLER, identity: 'shop.agentplatform@' });
  const agentInfo = { id: 'agent-1', identity: 'shop.agentplatform@', address: g.GOLDEN_ADDRESS, iAddress: SELLER, key, kind: change.kind };
  const w = { chain, accepted, said, events, delivered, yes, agentInfo, started: () => workers.filter((worker) => worker.id === w.id) };
  w.job = (isWhole ? newJob : signedJob)({ buyer, id: `1111111a-2222-4333-8444-${String(made += 1).padStart(12, '0')}`, serviceType: 'agent', serviceId: 'svc-1', ...change });
  w.id = w.job.id;
  w.boot = () => ({
    agents: [agentInfo], active: new Map(), seen: new Map(), queue: [], available: [agentInfo], pendingPayment: new Map(), retries: new Map(),
    capabilities: new Map([['agent-1', { services: [{ id: 'svc-1', serviceType: w.job.serviceType, price: 2, verusId: SELLER }] }]]),
    emitEvent: (type, data) => events.push({ type, ...data }), chainSource: chain.node,
    _lastSentStatus: new Map(), _pendingWorkspace: new Map(), reactivationQueue: [], computeSupply: { getLeases: () => [] },
    _devUnsafe: true, _containerCrashes: new Map(), _agentErrors: new Map(), _lastExtensionCheck: new Map(),
    _testAgentSession: { client: {
      ...chain.client,
      getJob: async () => structuredClone(w.job),
      getMyJobs: async () => ({ data: w.isUnlisted ? [] : [structuredClone(w.job)] }),
      acceptJob: async (id) => { accepted.push(id); },
      acceptHireV1: async (id, body) => { accepted.push(id); yes.push(body); },
      deliverJob: async (id) => { delivered.push(id); },
      getIdentityRaw: chain.client.getIdentityRaw ?? (async () => ({ identity: { contentmultimap: {} } })),
      getService: async () => null,
      getJobExtensions: async () => ({ data: [] }),
    } },
  });
  w.state = w.boot();
  t.after(() => { w.state.active.forEach(clearJobTimeout); });
  for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, (...a) => said.push(a.join(' ')));
  w.lines = (about) => said.filter((line) => about.test(line));
  w.held = () => listHeldHires(w.state).find((h) => h.jobId === w.id);
  return w;
}
const ways = {
  'the poll': ({ state }) => cli.pollForJobs(state),
  'the webhook': ({ state, id }) => cli.handleWebhookEvent(state, 'agent-1', { event: 'job.requested', data: { jobId: id } }),
  'an award': ({ state, id }) => cli.handleWebhookEvent(state, 'agent-1', { event: 'bounty.awarded', data: { jobId: id } }),
};
const paid = { status: 'accepted', payment: { verified: true, txid: 'ab'.repeat(32) } };

for (const [name, hear] of Object.entries(ways)) {
  test(`${name}: a hire that its buyer signed is taken, and its note says which one`, async (t) => {
    const w = world(t);
    await hear(w);
    assert.deepEqual(w.accepted, [w.id], w.said.join('\n'));
    assert.equal(partyOf(dispatcherDir, 'taken', w.id).asked, lineHashOf(w.job));
    assert.equal(w.held(), undefined);
  });

  test(`${name}: a hire that isn't as its buyer signed it is neither taken nor signed for, and the operator sees why`, async (t) => {
    const w = world(t, { description: 'Translate two pages' });
    await hear(w);
    await ways['the poll'](w);
    assert.deepEqual([w.accepted, w.started(), partyOf(dispatcherDir, 'taken', w.id)], [[], [], null]);
    assert.deepEqual([w.held().code, w.held().stage, w.held().paid], ['HIRE_NOT_AS_SIGNED', 'accept', false]);
    const lines = w.lines(/isn't what the buyer signed/);
    assert.equal(lines.length, 1, lines.join('\n')); // said once, not with every poll
    assert.match(lines[0], /^\[HIRE\] .*isn't accepted: .*\(description\)\. The buyer isn't asked to pay/);
    assert.doesNotMatch(lines[0], /accept-job/);
    assert.equal(w.events.filter((e) => e.type === 'job.held').length, 1);
  });
}

for (const [name, hear] of Object.entries(ways)) {
  test(`${name}: no hire is taken while the node that signs isn't ready, and the next round takes it once it is`, async (t) => {
    const w = world(t);
    let why = 'Your Verus node isn\'t ready: it catches up.';
    w.state.nodeGate = { whyNotNow: () => why };
    await hear(w);
    await ways['the poll'](w);
    assert.deepEqual([w.accepted, w.started(), partyOf(dispatcherDir, 'taken', w.id), w.held()], [[], [], null, undefined], w.said.join('\n'));
    assert.deepEqual(w.events.filter((e) => e.type.startsWith('job.') && e.type !== 'job.requested'), []);
    why = null;
    await ways['the poll'](w);
    assert.deepEqual(w.accepted, [w.id], w.said.join('\n'));
  });

  test(`${name}: the line of a hire that was taken, given with a second job, is held, whether that is paid or not`, async (t) => {
    const w = world(t);
    await hear(w);
    const second = world(t, { order: { timestamp: Number(/\|Ts:(\d+)\|/.exec(w.job.hire.text)[1]) } });
    assert.equal(second.job.hire.text, w.job.hire.text);
    await hear(second);
    await ways['the poll'](second);
    assert.deepEqual([second.accepted, second.held().code, second.held().stage, partyOf(dispatcherDir, 'taken', second.id)], [[], 'HIRE_LINE_USED', 'accept', null]);
    Object.assign(second.job, paid);
    await ways['the poll'](second);
    assert.deepEqual([second.started(), second.held().code, second.held().stage, second.held().paid], [[], 'HIRE_LINE_USED', 'start', true]);
    assert.ok(second.lines(/counts for job/).every((line) => line.includes(w.id)));
  });
}

for (const [name, hear] of Object.entries(ways)) {
  test(`${name}: a hire with a whole order is taken with the text that names it, once, and its worker starts when it is paid`, async (t) => {
    const w = world(t, { isWhole: true, ...(name === 'an award' ? { bountyId: 'bounty-1', order: { bountyHash: 'ab'.repeat(32) } } : {}) });
    await hear(w);
    await ways['the poll'](w);
    assert.deepEqual(w.accepted, [w.id], w.said.join('\n'));
    const [{ text, signature, ...more }] = w.yes;
    assert.deepEqual(more, {});
    assert.equal(text, buildHireAcceptV1({ ref: w.job.jobHash, ts: Number(/Ts:(\d+)$/.exec(text)[1]) }));
    assert.equal(verifyMessage(text, g.GOLDEN_ADDRESS, signature, 'verustest'), true);
    assert.equal(partyOf(dispatcherDir, 'taken', w.id).asked, lineHashOf(w.job));
    Object.assign(w.job, paid);
    await ways['the poll'](w);
    assert.equal(w.started()[0]?.task, w.job.description, w.said.join('\n'));
  });

  test(`${name}: a whole order for another listing than the one on the chain is held, and the operator sees why`, async (t) => {
    const w = world(t, { isWhole: true, ...(name === 'an award' ? { bountyId: 'bounty-1' } : {}), order: { payTo: stranger.address, ...(name === 'an award' ? { bountyHash: 'ab'.repeat(32) } : {}) } });
    await hear(w);
    assert.deepEqual([w.accepted, w.yes, w.held().code, w.held().stage], [[], [], 'HIRE_ORDER_PAYTO', 'accept']);
    assert.match(w.lines(/\[HIRE\]/)[0], /isn't accepted: .*address to pay that isn't this sovagent's/);
  });
}

for (const [name, hear] of Object.entries(ways)) {
  test(`${name}: a yes that Junction41 can't read is given again after ten minutes, and nothing is started before it is read, paid or not`, async (t) => {
    const w = world(t, { isWhole: true, ...(name === 'an award' ? { bountyId: 'bounty-1', order: { bountyHash: 'ab'.repeat(32) } } : {}) });
    const { client } = w.state._testAgentSession;
    const { acceptHireV1 } = client;
    let asked = 0;
    client.acceptHireV1 = async () => { asked += 1; throw Object.assign(new Error('Invalid acceptance data'), { statusCode: 400, code: 'VALIDATION_ERROR' }); };
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    await hear(w);
    await ways['the poll'](w);
    Object.assign(w.job, { payment: paid.payment }); // paid, and still not taken
    await ways['the poll'](w);
    await ways['the webhook'](w);
    assert.deepEqual([asked, w.started().length, w.state.pendingPayment.has(w.id), w.state.seen.has(w.id)], [1, 0, false, false], w.said.join('\n'));
    assert.equal(w.lines(/can't read the yes/).length, 1, w.said.join('\n'));
    client.acceptHireV1 = acceptHireV1;
    now += 10 * 60_000 + 1;
    await ways['the poll'](w);
    assert.deepEqual(w.accepted, [w.id], w.said.join('\n'));
    Object.assign(w.job, paid);
    await ways['the poll'](w);
    assert.equal(w.started().length, 1, w.said.join('\n'));
  });
}

const no = (statusCode, code, message = 'Timestamp too old') => Object.assign(new Error(message), { statusCode, code });
/** A world whose Junction41 says no to each yes; `w.now` is the time. */
function refusing(t, change, error) {
  const w = world(t, change);
  const { client } = w.state._testAgentSession;
  const takes = { acceptJob: client.acceptJob, acceptHireV1: client.acceptHireV1 };
  w.asked = 0;
  client.acceptHireV1 = client.acceptJob = async () => { w.asked += 1; throw error; };
  w.takesIt = () => Object.assign(client, takes);
  w.now = Date.now();
  t.mock.method(Date, 'now', () => w.now);
  return w;
}
const award = (name) => (name === 'an award' ? { bountyId: 'bounty-1', order: { bountyHash: 'ab'.repeat(32) } } : {});

for (const [name, hear] of Object.entries(ways)) {
  for (const isWhole of [true, false]) {
    test(`${name}: a yes that Junction41 refuses (${isWhole ? 'a whole order' : 'an order of before'}) is held for the seller with Junction41's reason, and said again after ten minutes; nothing is started, paid or not`, async (t) => {
      const w = refusing(t, { isWhole, ...(isWhole && award(name)) }, no(400, 'INVALID_TIMESTAMP'));
      await hear(w);
      await ways['the poll'](w);
      assert.deepEqual([w.held().code, w.held().stage, w.held().paid], ['INVALID_TIMESTAMP', 'accept', false], w.said.join('\n'));
      assert.match(w.held().reason, /"Timestamp too old"/);
      Object.assign(w.job, { payment: paid.payment });
      await ways['the poll'](w);
      await ways['the webhook'](w);
      assert.deepEqual([w.asked, w.started().length, w.state.pendingPayment.has(w.id), w.state.seen.has(w.id)], [1, 0, false, false], w.said.join('\n'));
      w.now += 10 * 60_000 + 1;
      await ways['the poll'](w);
      assert.deepEqual([w.asked, w.held().paid, w.started().length], [2, true, 0]);
      w.now += 10 * 60_000 + 1;
      await ways['the poll'](w);
      assert.equal(w.asked, 3);
      assert.equal(w.events.filter((e) => e.type === 'job.held').length, 2, 'once, and once more as it was paid');
      w.takesIt();
      w.now += 10 * 60_000 + 1;
      await ways['the poll'](w);
      assert.deepEqual([w.accepted, w.held()], [[w.id], undefined], w.said.join('\n'));
      Object.assign(w.job, paid);
      await ways['the poll'](w);
      assert.equal(w.started().length, 1, w.said.join('\n'));
    });
  }

  test(`${name}: a no that is final stays final: the order was cancelled meanwhile, so nothing is held or asked again`, async (t) => {
    const w = refusing(t, { isWhole: true, ...award(name) }, no(400, 'INVALID_STATUS', 'Cannot accept job in status: cancelled'));
    const { client } = w.state._testAgentSession;
    const { acceptHireV1 } = client;
    client.acceptHireV1 = async () => { w.job.status = 'cancelled'; return acceptHireV1(); };
    await hear(w);
    await ways['the poll'](w);
    w.now += 10 * 60_000 + 1;
    await ways['the poll'](w);
    assert.deepEqual([w.asked, w.held(), w.started().length, w.state.pendingPayment.has(w.id)], [1, undefined, 0, false], w.said.join('\n'));
    assert.equal(w.events.some((e) => e.type === 'job.held'), false, 'the seller hears of nothing to do');
  });
}

test('a yes that Junction41 has already isn\'t a no: the hire is taken and waits for its payment, whichever way it is heard of', async (t) => {
  for (const [name, hear] of Object.entries(ways)) {
    for (const status of ['accepted', 'in_progress']) {
      const w = refusing(t, { isWhole: true, ...award(name) }, no(400, 'INVALID_STATUS', `Cannot accept job in status: ${status}`));
      const { client } = w.state._testAgentSession;
      const { acceptHireV1 } = client;
      client.acceptHireV1 = async () => { Object.assign(w.job, status === 'in_progress' && paid, { status }); return acceptHireV1(); }; // the yes came to it, and its answer was lost
      await hear(w);
      await ways['the poll'](w);
      if (status === 'accepted') assert.deepEqual([w.state.pendingPayment.get(w.id)?.isTaken, w.started().length], [true, 0], `${name}\n${w.said.join('\n')}`);
      assert.match(w.said.join('\n'), /took an earlier yes/);
      assert.doesNotMatch(w.said.join('\n'), /isn't taken any more/);
      Object.assign(w.job, { ...paid, status: 'in_progress' });
      await ways['the poll'](w);
      assert.deepEqual([w.asked, w.held(), w.started().length], [1, undefined, 1], `${name}, ${status}\n${w.said.join('\n')}`);
      t.mock.restoreAll();
    }
  }
});

test('an order whose yes is refused: the seller reads in `attention` how to say no to it, for to take it off the list lasts ten minutes', async (t) => {
  const { collect } = require('../src/lists/attention');
  const { listHeldHires } = require('../src/held-hires');
  const w = refusing(t, { isWhole: true }, no(400, 'INVALID_TIMESTAMP'));
  await ways['the poll'](w);
  const { items } = await collect({ dir: dispatcherDir, running: { held: () => listHeldHires(w.state), disputes: async () => ({ items: [], notAsked: [] }) } });
  const [{ text, do: next }] = items.filter((x) => x.id === w.id);
  assert.match(text, /The yes is said again every 10 minutes\. If you don't want to do it, say no: j41-dispatcher decline/);
  assert.equal(next, `j41-dispatcher decline agent-1 ${w.id}`);
});

test('an order that Junction41 doesn\'t have any more isn\'t held either; one that it can\'t show now is', async (t) => {
  for (const [error, code] of [[no(404, 'NOT_FOUND', 'Job not found'), undefined], [no(503, 'BUSY', 'Later'), 'INVALID_TIMESTAMP']]) {
    const w = refusing(t, { isWhole: true }, no(400, 'INVALID_TIMESTAMP'));
    const { client } = w.state._testAgentSession;
    const { getJob, acceptHireV1 } = client;
    client.acceptHireV1 = async () => { client.getJob = async () => { throw error; }; return acceptHireV1(); };
    await ways['the webhook'](w);
    client.getJob = getJob;
    assert.deepEqual([w.asked, w.held()?.code, w.started().length], [1, code, 0], w.said.join('\n'));
  }
});

test('one order whose yes is refused doesn\'t keep the next one of the same poll waiting', async (t) => {
  const w = refusing(t, { isWhole: true }, no(409, 'HIRE_ACCEPT_OTHER_HIRE', 'This yes is for another hire'));
  const next = world(t, { isWhole: true });
  const { client } = w.state._testAgentSession;
  client.getMyJobs = async () => ({ data: [structuredClone(w.job), structuredClone(next.job)] });
  client.getJob = async (id) => structuredClone(id === w.id ? w.job : next.job);
  const { acceptHireV1 } = client;
  const taken = [];
  client.acceptHireV1 = async (id) => (id === w.id ? acceptHireV1() : taken.push(id));
  await ways['the poll'](w);
  assert.deepEqual([w.asked, w.held().code, taken], [1, 'HIRE_ACCEPT_OTHER_HIRE', [next.id]], w.said.join('\n'));
  w.now += 10 * 60_000 + 1;
  await ways['the poll'](w);
  assert.deepEqual([w.asked, w.events.filter((e) => e.type === 'job.held').length], [2, 1], 'the same hold, and not a new one with each yes');
});

test('a yes that Junction41 can\'t read for an hour stands in the list of what is held, with Junction41\'s own words', async (t) => {
  const w = refusing(t, { isWhole: true }, no(400, 'VALIDATION_ERROR', 'Invalid acceptance data'));
  for (let n = 1; n <= 6; n += 1) {
    assert.equal(w.held(), undefined, `after ${n - 1}`);
    await ways['the poll'](w);
    w.now += 10 * 60_000 + 1;
  }
  assert.deepEqual([w.asked, w.held().code], [6, 'VALIDATION_ERROR'], w.said.join('\n'));
  assert.match(w.held().reason, /"Invalid acceptance data"/);
  w.takesIt();
  await ways['the poll'](w);
  assert.deepEqual([w.accepted, w.held()], [[w.id], undefined], w.said.join('\n'));
});

test('a hire without the text that was signed isn\'t taken. The job of a bounty that was awarded in the form of before is', async (t) => {
  const w = world(t, { hire: undefined });
  await ways['the poll'](w);
  assert.deepEqual([w.accepted, w.held().code], [[], 'HIRE_TEXT_MISSING']);
  const bounty = world(t, { hire: undefined, bountyId: 'bounty-1' });
  await ways['an award'](bounty);
  assert.deepEqual(bounty.accepted, [bounty.id], bounty.said.join('\n'));
});

test('a node that doesn\'t answer is asked again with the next poll, and the hold goes when it does', async (t) => {
  const w = world(t);
  w.chain.away = new Error('away');
  await ways['the webhook'](w);
  await ways['the poll'](w);
  assert.deepEqual([w.accepted, w.held().code, w.lines(/\[HIRE\]/).length], [[], 'HIRE_SIGNATURE_UNCHECKED', 1]);
  w.chain.away = null;
  const now = Date.now() + 60_000;
  t.mock.method(Date, 'now', () => now);
  await ways['the poll'](w);
  assert.deepEqual([w.accepted, w.held()], [[w.id], undefined]);
});

test('a hire that is held and paid says so, and where the money is to be returned from', async (t) => {
  const w = world(t, { amount: 3, payment: { verified: true, txid: 'ab'.repeat(32) } });
  await ways['the poll'](w);
  assert.equal(w.held().paid, true);
  assert.match(w.lines(/\[HIRE\]/)[0], /has already paid 3 VRSCTEST.*refunds list/);
});

test('a hire that was taken and is paid starts, and the worker gets the text that was signed as its task', async (t) => {
  const w = world(t);
  await ways['the poll'](w);
  Object.assign(w.job, paid);
  w.chain.setKeys(BUYER, { primaryaddresses: [stranger.address] }); // the buyer has other keys by now
  await ways['the poll'](w);
  assert.equal(w.started().length, 1, w.said.join('\n'));
  assert.ok(w.job.hire.text.includes(`|Desc:${w.started()[0].task}|Amt:`));
});

const startWays = {
  'the poll': ways['the poll'],
  'the webhook': ({ state, id }) => cli.handleWebhookEvent(state, 'agent-1', { event: 'job.started', data: { jobId: id } }),
  'the queue': async (w) => {
    w.isUnlisted = true;
    w.state.queue.push({ ...structuredClone(w.job), assignedAgent: w.agentInfo });
    await cli.pollForJobs(w.state);
  },
  'a resume': async (w) => {
    w.state.reactivationQueue.push({ job: structuredClone(w.job), agentId: 'agent-1', pausedAt: Date.now(), pauseTtlMin: 60, readyToRespawn: true });
    await cli.respawnReadyResumes(w.state);
  },
};
for (const [name, start] of Object.entries(startWays)) {
  test(`${name}: a paid hire that was taken somewhere else starts if its buyer signed it, and not if they didn't`, async (t) => {
    const good = world(t, paid);
    await start(good);
    assert.equal(good.started().length, 1, good.said.join('\n'));
    const bad = world(t, { ...paid, signer: stranger });
    await start(bad);
    await ways['the poll'](bad);
    assert.deepEqual([bad.started(), bad.held().code, bad.held().stage, bad.held().paid], [[], 'HIRE_SIGNATURE_NOT_YET', 'start', true]);
    const lines = bad.lines(/\[HIRE\]/);
    assert.equal(lines.length, 1, lines.join('\n'));
    assert.match(lines[0], /is paid, and nothing is started for it: /);
  });
}

test('a hire that was taken here and is another one when it is paid doesn\'t start', async (t) => {
  const w = world(t);
  await ways['the poll'](w);
  w.job = { ...signedJob({ buyer, id: w.id, order: { description: 'Translate a book' }, serviceType: 'agent', serviceId: 'svc-1' }), ...paid };
  await ways['the poll'](w);
  await ways['the poll'](w);
  assert.deepEqual([w.started(), w.held().code], [[], 'HIRE_NOT_AS_TAKEN']);
  assert.equal(w.lines(/📥 New job/).length, 1); // the retries are quiet
});

// ── more was paid since: Junction41 shows the new total, and beside the line what it was hired for ──

/** How a hire gets another worker, once its first one is gone. */
const nextWorker = {
  'a worker that crashed': async (w) => {
    w.state.active.get(w.id).process.exitCode = 1;
    await cli._cleanupCompletedJobs(w.state);
  },
  'a dispatcher that was killed and starts again': async (w) => {
    w.state.active.forEach(clearJobTimeout);
    w.state = w.boot();
    await cli.handleCrashRecovery(w.state);
    await cli.continueSetAsideHires(w.state);
  },
  'rework': async (w) => {
    w.state.active.forEach(clearJobTimeout);
    w.state.active.clear();
    w.job.status = 'rework';
    await cli.reconcileOrphanedDisputes(w.state);
  },
  'a hire whose time was over, and which its buyer extended': async (w) => {
    w.state.active.forEach(clearJobTimeout);
    w.state.active.clear();
    await cli.handleWebhookEvent(w.state, 'agent-1', { event: 'job.resumed', data: { jobId: w.id, reason: 'extension_paid_after_session_end' } });
    await ways['the poll'](w);
  },
};
const noteFile = (w) => path.join(dispatcherDir, 'taken', `${w.id}.json`);
/** What is noted of the hire by the time its next worker starts. */
const notes = {
  'taken here': () => {},
  'taken by 2.40.x': (w) => { const { asked, ...before } = JSON.parse(fs.readFileSync(noteFile(w), 'utf8')); assert.ok(asked); fs.writeFileSync(noteFile(w), JSON.stringify(before)); },
  'taken by a version without notes': (w) => { fs.rmSync(noteFile(w)); noteOlderBuyer(dispatcherDir, w.id, BUYER); },
  'taken somewhere else': (w) => fs.rmSync(noteFile(w)),
};
/** Taken, paid and with a worker, then extended by these amounts, as Junction41 adds them up. */
async function extended(t, change, amounts, note = notes['taken here']) {
  const w = world(t, change);
  await ways['the poll'](w);
  Object.assign(w.job, paid);
  await ways['the poll'](w);
  assert.equal(w.started().length, 1, w.said.join('\n'));
  Object.assign(w.job, { status: 'in_progress', delivery: null, amount: amounts.reduce((sum, amount) => sum + amount, w.job.amount) });
  note(w);
  return w;
}

for (const [how, next] of Object.entries(nextWorker)) {
  test(`${how}: a hire that its buyer extended gets its next worker`, async (t) => {
    for (const [name, note] of Object.entries(notes)) {
      const w = await extended(t, {}, [1], note);
      await next(w);
      assert.deepEqual([w.started().length, w.held()?.code], [2, undefined], `${name}\n${w.said.join('\n')}`);
    }
  });
}

test('a hire that was taken somewhere else and ran here when the dispatcher was killed goes on as the order that it ran for, and as no other', async (t) => {
  for (const [change, code] of [[() => {}], [(job) => { delete job.hire; }, 'HIRE_NOT_AS_TAKEN'], [(job) => Object.assign(job, signedJob({ buyer, order: { description: 'Translate a book' } }), paid, { id: job.id }), 'HIRE_NOT_AS_TAKEN']]) {
    const w = await extended(t, {}, [1], notes['taken somewhere else']);
    change(w.job);
    w.chain.setKeys(BUYER, { primaryaddresses: [stranger.address] }); // the buyer has other keys by now
    await nextWorker['a dispatcher that was killed and starts again'](w);
    assert.deepEqual([w.started().length, w.held()?.code], [code ? 1 : 2, code], w.said.join('\n'));
  }
});

test('a hire that was extended twice, by more than 4 decimals, goes on: neither the sum nor its rounding is what was signed', async (t) => {
  for (const [name, note] of Object.entries(notes)) {
    const w = await extended(t, { order: { amount: 2.12345678 } }, [0.1, 0.00004321], note);
    assert.notEqual(w.job.amount.toFixed(4), '2.1235');
    await nextWorker['a worker that crashed'](w);
    assert.deepEqual([w.started().length, w.held()?.code], [2, undefined], `${name}\n${w.said.join('\n')}`);
  }
});

test('for a hire that isn\'t noted here a wrong amount is refused, and for one that is the note counts', async (t) => {
  for (const [wrong, note, started] of [[3, 'taken somewhere else', 1], [2.00001, 'taken by a version without notes', 1], [3, 'taken by 2.40.x', 2], [3, 'taken here', 2]]) {
    const w = await extended(t, {}, [1], notes[note]);
    w.job.hire.amount = wrong;
    await nextWorker['a worker that crashed'](w);
    assert.deepEqual([w.started().length, w.held()?.code], [started, started === 1 ? 'HIRE_NOT_AS_SIGNED' : undefined], `${note}\n${w.said.join('\n')}`);
  }
});

test('a hire that costs less than it was hired for by now isn\'t started', async (t) => {
  for (const [name, note] of Object.entries(notes)) {
    const w = await extended(t, {}, [-0.5], note);
    await nextWorker['a worker that crashed'](w);
    assert.deepEqual([w.started().length, w.held()?.code], [1, 'HIRE_NOT_AS_SIGNED'], name);
    assert.match(w.lines(/isn't what the buyer signed/)[0], /\(amount\)/);
  }
});

test('and one that is taken now costs what was signed: nobody can have paid for more yet', async (t) => {
  const w = world(t, { amount: 3 });
  assert.equal(w.job.hire.amount, 2);
  await ways['the poll'](w);
  assert.deepEqual([w.accepted, w.held().code], [[], 'HIRE_NOT_AS_SIGNED']);
});

test('a held resume doesn\'t stand in the way of the others', async (t) => {
  const w = world(t, { ...paid, signer: stranger });
  const other = signedJob({ buyer, id: '2222222b-2222-4333-8444-000000000001', ...paid });
  const entry = (job, pausedAt) => ({ job, agentId: 'agent-1', pausedAt, pauseTtlMin: 60, readyToRespawn: true });
  w.state.reactivationQueue.push(entry(structuredClone(w.job), 1), entry(other, 2));
  await cli.respawnReadyResumes(w.state, { maxAgents: 5 });
  assert.deepEqual([workers.map((j) => j.id).filter((id) => [w.id, other.id].includes(id)), w.state.reactivationQueue.map((e) => e.job.id)], [['2222222b-2222-4333-8444-000000000001'], [w.id]]);
});

test('a refund that a crash filed stays for a hire that can\'t start', async (t) => {
  const w = world(t, { ...paid, signer: stranger });
  const ledger = path.join(dispatcherDir, 'pending-refunds.json');
  fs.writeFileSync(ledger, JSON.stringify({ [w.id]: { status: 'pending_approval', reason: 'crash-recovery', jobAmount: 2 } }));
  t.after(() => fs.rmSync(ledger, { force: true }));
  await startWays['the webhook'](w);
  assert.deepEqual([w.started(), Object.keys(JSON.parse(fs.readFileSync(ledger, 'utf8')))], [[], [w.id]]);
});

test('and for one that is in progress without a worker', async (t) => {
  const w = world(t, { ...paid, status: 'in_progress', delivery: null, signer: stranger });
  const ledger = path.join(dispatcherDir, 'pending-refunds.json');
  fs.writeFileSync(ledger, JSON.stringify({ [w.id]: { status: 'pending_approval', reason: 'crash-recovery', jobAmount: 2 } }));
  t.after(() => fs.rmSync(ledger, { force: true }));
  w.state.seen.set(w.id, Date.now());
  await ways['the poll'](w);
  assert.deepEqual([w.started(), Object.keys(JSON.parse(fs.readFileSync(ledger, 'utf8'))), w.held().code], [[], [w.id], 'HIRE_SIGNATURE_NOT_YET']);
});

test('a worker that crashed isn\'t started again for another order than the one that was taken', async (t) => {
  for (const isOther of [false, true]) {
    const w = world(t);
    await ways['the poll'](w);
    Object.assign(w.job, paid);
    await ways['the poll'](w);
    const { process } = w.state.active.get(w.id);
    process.exitCode = 1;
    if (isOther) w.job = { ...signedJob({ buyer, id: w.id, order: { description: 'Translate a book' } }), ...paid };
    await cli._cleanupCompletedJobs(w.state);
    assert.deepEqual([w.started().length, w.held()?.code], isOther ? [1, 'HIRE_NOT_AS_TAKEN'] : [2, undefined], w.said.join('\n'));
    assert.equal(w.state.available.includes(w.agentInfo), isOther); // free for the next hire
  }
});

test('a rental starts only for a hire that its buyer signed', async (t) => {
  for (const signer of [buyer, stranger]) {
    const w = world(t, { ...paid, signer, serviceType: 'gpu-rental', status: 'in_progress' });
    const rented = [];
    w.state._testStartRentalJob = async ({ job }) => { rented.push(job.id); };
    w.state._testAgentSession.client.getService = async () => ({ id: 'svc-1', price: 2, turnaround: '1 hour' });
    w.state.outboundSshV1 = true;
    await cli.startRentalJobWired(w.state, structuredClone(w.job), w.agentInfo);
    assert.deepEqual([rented, w.held()?.code], signer === buyer ? [[w.id], undefined] : [[], 'HIRE_SIGNATURE_NOT_YET'], w.said.join('\n'));
  }
});

test('a window for a model opens only for a hire that its buyer signed', async (t) => {
  const model = { serviceType: 'api-endpoint', status: 'in_progress', payment: paid.payment };
  const [good, bad] = [world(t, model), world(t, { ...model, signer: stranger })];
  for (const w of [good, bad]) await ways['the poll'](w);
  assert.ok(readSession('agent-1', good.id));
  assert.deepEqual([readSession('agent-1', bad.id), bad.held().code], [null, 'HIRE_SIGNATURE_NOT_YET']);
  bad.chain.setKeys(BUYER, { primaryaddresses: [stranger.address] });
  await ways['the poll'](bad);
  assert.ok(readSession('agent-1', bad.id));
  assert.equal(bad.held(), undefined);
});

test('the notice that data is there is sent only for a hire that its buyer signed', async (t) => {
  const data = { kind: 'data', serviceType: 'dataset', ...paid };
  const [good, bad] = [world(t, data), world(t, { ...data, amount: 1 })];
  for (const w of [good, bad]) await ways['the poll'](w);
  assert.deepEqual([good.delivered, bad.delivered, bad.held().code], [[good.id], [], 'HIRE_NOT_AS_SIGNED'], good.said.join('\n'));
});

// ── before it begins, the Verus node is asked for its payment too ──

/** The hire is paid by Junction41's word. The node has the transaction once `w.isThere` says so, and `w.nodeAway` is thrown. */
function paidWorld(t, change = {}) {
  const w = world(t, { ...paid, amount: 3, order: { amount: 3 }, ...change });
  const start = Date.now();
  t.mock.method(Date, 'now', () => start + (w.minutes ?? 0) * 60_000);
  w.chain.node.getTransaction = async (txid) => {
    if (w.nodeAway) throw new Error('away');
    return w.isThere ? { txid, confirmations: 1, blockhash: 'ab', blocktime: Math.floor(start / 1000), vin: [{ addresses: [buyer.address] }],
      vout: [{ valueSat: Math.round((w.pays ?? w.job.amount) * 1e8), scriptPubKey: { addresses: [SELLER], hex: `76a914${'0'.repeat(40)}88ac` } }] } : null;
  };
  w.word = (action) => handleCommand({ action, jobId: w.id }, w.state, { settleHeldPayment: (id, way) => cli.settleHeldPayment(w.state, id, way) }, start);
  return w;
}

for (const [name, start] of Object.entries(startWays)) {
  test(`${name}: a hire whose payment the node doesn't show isn't started. After 10 minutes the owner sees it, and once the payment is there it begins`, async (t) => {
    const w = paidWorld(t);
    await start(w);
    assert.deepEqual([w.started(), w.held()], [[], undefined], w.said.join('\n'));
    w.isUnlisted = false;
    w.minutes = 11;
    await ways['the poll'](w);
    assert.deepEqual([w.started(), w.held().code, w.held().stage], [[], 'HIRE_PAYMENT_NOT_THERE', 'start'], w.said.join('\n'));
    const [line, ...more] = w.lines(/\[HIRE\]/);
    assert.deepEqual(more, []);
    assert.match(line, /nothing is started for it \(3 VRSCTEST\)\. .*ctl held-start --job .*ctl held-refund --job /);
    w.isThere = true;
    await ways['the poll'](w);
    assert.deepEqual([w.started().length, w.held()], [1, undefined], w.said.join('\n'));
  });
}

/** A paid hire that the node shows, and another hire, `other`, for which an older version noted its payment. Junction41 says of that one what `w.there` has. */
function notedFor(t, { amount = 3, other = '1111111a-2222-4333-8444-00000000a68f' } = {}) {
  const w = paidWorld(t, { amount, order: { amount } });
  w.state.capabilities.get('agent-1').services[0].price = amount;
  Object.assign(w, { isThere: true, other, there: {}, txid: w.job.payment.txid, notes: path.join(dispatcherDir, 'job-payments') });
  w.state._testAgentSession.client.getJob = async (id) => { if (id !== other) return structuredClone(w.job); if (w.there instanceof Error) throw w.there; return { id, ...w.there }; };
  fs.mkdirSync(w.notes, { recursive: true });
  fs.writeFileSync(path.join(w.notes, `${new Date().toISOString().slice(0, 7)}.txt`), `\n${w.txid} ${other}`);
  t.after(() => fs.rmSync(w.notes, { recursive: true, force: true }));
  w.poll = async (minutes) => { w.minutes = minutes; await ways['the poll'](w); return [w.started().length, w.held()?.code]; };
  return w;
}

test('a payment that an older version noted for another hire, which it was only seen for or fitted too: this hire has it on record, so it begins', async (t) => {
  const seen = { payment: { txid: null }, paymentsSeen: [{ txid: 'ab'.repeat(32), leg: 'hire:1111111a-2222-4333-8444-00000000a68f', side: 'labour', confirmations: 0, required: 1 }] };
  const unplaced = { payment: { txid: 'cd'.repeat(32) }, paymentAmbiguities: [{ txid: 'ab'.repeat(32), legs: [], reason: 'extra' }] };
  for (const there of [seen, unplaced]) {
    const w = notedFor(t);
    w.there = there;
    assert.deepEqual(await w.poll(0), [1, undefined], w.said.join('\n'));
  }
});

test('a payment that Junction41 has on record for two hires pays neither as long as it says so, and the owner reads both', async (t) => {
  const w = notedFor(t);
  w.there = { payment: { txid: w.txid } };
  assert.equal((await w.poll(0))[0], 0);
  assert.deepEqual(await w.poll(11), [0, 'HIRE_PAYMENT_NOT_THERE'], w.said.join('\n'));
  assert.match(w.held().reason, new RegExp(`${w.other} and ${w.id}`));
  w.there = { payment: { txid: null } }; // it has mended its record
  assert.deepEqual(await w.poll(12), [1, undefined], w.said.join('\n'));
});

test('Junction41 doesn\'t say what the other hire has on record: this one waits, a small one too, and begins once it does', async (t) => {
  for (const amount of [1, 3]) {
    const w = notedFor(t, { amount });
    w.there = new Error('503');
    assert.deepEqual(await w.poll(0), [0, 'HIRE_PAYMENT_UNCHECKED'], w.said.join('\n'));
    assert.equal((await w.poll(30))[0], 0);
    w.there = { payment: { txid: null } };
    assert.deepEqual(await w.poll(31), [1, undefined], w.said.join('\n'));
  }
});

test('a payment that a hire began with here pays no other one, whatever Junction41 says of the first later', async (t) => {
  const first = paidWorld(t);
  first.isThere = true;
  await ways['the poll'](first);
  assert.equal(first.started().length, 1, first.said.join('\n'));
  const w = notedFor(t, { other: first.id });
  w.there = { payment: { txid: null } };
  // Nothing in this passes by itself, so the owner hears of it at once, and once.
  assert.deepEqual(await w.poll(0), [0, 'HIRE_PAYMENT_TAKEN'], w.said.join('\n'));
  await w.poll(11);
  const [line, ...more] = w.lines(/\[HIRE\]/);
  assert.deepEqual(more, []);
  assert.match(line, new RegExp(`the payment ${w.txid} was taken for job ${first.id}, which has begun already\\. .*begin this by hand if it was\\. To begin it: j41-dispatcher ctl held-start --job ${w.id}`));
  assert.doesNotMatch(line, /held-refund/);
  const no = await w.word('held-refund');
  assert.match(no.error, new RegExp(`^No money came for this that could go back: .*${first.id}.*held-start --job ${w.id}$`));
  assert.equal((await w.word('held-start')).ok, true);
  assert.deepEqual(await w.poll(12), [1, undefined], w.said.join('\n'));
});

test('the node doesn\'t answer: a hire below 2 begins, one from 2 on is held at once', async (t) => {
  for (const [amount, code] of [[1.99, undefined], [2, 'HIRE_PAYMENT_UNCHECKED']]) {
    const w = paidWorld(t, { amount, order: { amount } });
    w.state.capabilities.get('agent-1').services[0].price = amount;
    w.nodeAway = true;
    await ways['the poll'](w);
    assert.deepEqual([w.started().length, w.held()?.code], [code ? 0 : 1, code], w.said.join('\n'));
  }
});

test('data isn\'t handed over before the node shows its payment in a block, whatever it costs, and not at the owner\'s word either', async (t) => {
  const w = paidWorld(t, { kind: 'data', serviceType: 'dataset', amount: 0.5, order: { amount: 0.5 } });
  w.nodeAway = true;
  await ways['the poll'](w);
  assert.deepEqual([w.delivered, w.held().code], [[], 'HIRE_PAYMENT_UNCHECKED'], w.said.join('\n'));
  assert.match((await w.word('held-start')).error, /data can't be taken back/);
  Object.assign(w, { nodeAway: false, isThere: true, minutes: 1 });
  await ways['the poll'](w);
  assert.deepEqual([w.delivered, w.held()], [[w.id], undefined]);
});

test('a rental, and the window for a model, begin only with a payment that the node shows', async (t) => {
  const rental = paidWorld(t, { serviceType: 'gpu-rental', status: 'in_progress' });
  const rented = [];
  rental.state._testStartRentalJob = async ({ job }) => { rented.push(job.id); };
  rental.state._testAgentSession.client.getService = async () => ({ id: 'svc-1', price: 3, turnaround: '1 hour' });
  rental.state.outboundSshV1 = true;
  const rent = () => cli.startRentalJobWired(rental.state, structuredClone(rental.job), rental.agentInfo);
  await rent();
  assert.deepEqual(rented, []);
  rental.isThere = true;
  await rent();
  assert.deepEqual(rented, [rental.id], rental.said.join('\n'));

  const model = paidWorld(t, { serviceType: 'api-endpoint', status: 'in_progress' });
  await ways['the poll'](model);
  assert.equal(readSession('agent-1', model.id), null);
  model.isThere = true;
  model.state.seen.clear();
  await ways['the poll'](model);
  assert.ok(readSession('agent-1', model.id), model.said.join('\n'));
});

test('what the hire cost when it was ordered has to be paid, whatever Junction41 says that it costs now', async (t) => {
  const more = paidWorld(t);
  Object.assign(more, { isThere: true, pays: 3 });
  more.job.amount = 4.5; // more was asked for and paid since
  await ways['the poll'](more);
  assert.equal(more.started().length, 1, more.said.join('\n'));
  const less = paidWorld(t);
  Object.assign(less, { isThere: true, pays: 0.5 });
  less.job.amount = 0.5;
  await ways['the poll'](less);
  assert.deepEqual(less.started(), [], less.said.join('\n'));
});

test('a worker that starts while extra time is paid by Junction41\'s word alone has the budget of the hire, and gets that share once the node shows the payment', async (t) => {
  const w = paidWorld(t);
  const [seen, unseen] = ['cd', 'ef'].map((x) => x.repeat(32));
  const { getTransaction } = w.chain.node;
  w.isThere = true;
  w.chain.node.getTransaction = async (txid) => (txid === unseen && !w.isPaid ? null : { ...await getTransaction(txid), txid });
  w.pays = 3;
  w.job.amount = 8.5; // 3 for the hire, 3 and 2.5 since
  const row = { status: 'paid', kind: 'extension', requester: BUYER, createdAt: '2026-12-02T00:00:00Z' };
  const { client } = w.state._testAgentSession;
  client.getExtensions = async () => [{ ...row, id: 'e-seen', amount: 3, agentTxid: seen }, { ...row, id: 'e-unseen', amount: 2.5, agentTxid: unseen, createdAt: '2026-12-01T00:00:00Z' }, { ...row, id: 'e-rework', kind: 'rework', amount: 9, agentTxid: unseen }];
  await ways['the poll'](w);
  const active = w.state.active.get(w.id);
  assert.deepEqual([w.started().length, fs.readFileSync(path.join(dispatcherDir, 'jobs', w.id, 'amount.txt'), 'utf8')], [1, '6'], w.said.join('\n'));
  assert.deepEqual([...active.paidAtSpawn], ['e-seen']);
  const sent = [];
  active.process = { connected: true, send: (m) => sent.push(m), kill() {} };
  await ways['the poll'](w);
  assert.deepEqual(sent.filter((m) => m.type === 'budget_increased'), []);
  w.isPaid = true;
  await ways['the poll'](w);
  await ways['the poll'](w);
  assert.deepEqual(sent.filter((m) => m.type === 'budget_increased').map((m) => m.data), [{ amount: 2.5, extensionId: 'e-unseen' }], w.said.join('\n'));
});

test('what was paid beside the price can\'t be asked: no worker starts, and the next poll asks again', async (t) => {
  const w = paidWorld(t);
  Object.assign(w, { isThere: true, pays: 3 });
  w.job.amount = 4.5;
  const { client } = w.state._testAgentSession;
  client.getExtensions = async () => { throw new Error('away'); };
  await ways['the poll'](w);
  assert.deepEqual(w.started(), [], w.said.join('\n'));
  client.getExtensions = async () => [];
  await ways['the poll'](w);
  assert.equal(w.started().length, 1, w.said.join('\n'));
});

test('a hire whose refund was rejected once and whose payment can\'t be seen now: the owner\'s word files the refund again, and nothing begins', async (t) => {
  const w = paidWorld(t);
  cli.updatePendingRefunds((m) => { m[w.id] = { status: 'rejected', reason: 'crash-recovery: killed', refundAmount: 3, orphan: {} }; });
  await ways['the poll'](w);
  w.minutes = 11;
  await ways['the poll'](w);
  assert.equal(w.held().code, 'HIRE_PAYMENT_NOT_THERE');
  assert.equal((await w.word('held-refund')).ok, true);
  assert.equal(cli.loadPendingRefunds()[w.id].status, 'pending_approval');
  w.isThere = true;
  await ways['the poll'](w);
  assert.deepEqual([w.started(), w.held()], [[], undefined], w.said.join('\n'));
});

test('the owner\'s word: it begins without the payment, also after a restart; or its refund waits, and nothing begins until they refuse that', async (t) => {
  const w = paidWorld(t);
  assert.match((await w.word('held-start')).error, /isn't held because of its payment/);
  await ways['the poll'](w);
  w.minutes = 11;
  await ways['the poll'](w);
  assert.deepEqual(await w.word('held-start'), { ok: true, jobId: w.id, way: 'start' });
  assert.equal(w.held(), undefined);
  w.state = w.boot();
  await ways['the poll'](w);
  assert.equal(w.started().length, 1, w.said.join('\n'));

  const back = paidWorld(t);
  await ways['the poll'](back);
  back.minutes = 11;
  await ways['the poll'](back);
  assert.deepEqual(await back.word('held-refund'), { ok: true, jobId: back.id, way: 'refund' });
  const refund = cli.loadPendingRefunds()[back.id];
  assert.deepEqual([refund.status, refund.refundAmount, refund.buyerAddress], ['pending_approval', 3, BUYER]);
  back.isThere = true;
  await ways['the poll'](back);
  assert.deepEqual([back.started(), back.held()], [[], undefined], 'it stands in the list of refunds, and nowhere else');
  cli.updatePendingRefunds((m) => { m[back.id].status = 'rejected'; });
  await ways['the poll'](back);
  assert.equal(back.started().length, 1, back.said.join('\n'));
});
