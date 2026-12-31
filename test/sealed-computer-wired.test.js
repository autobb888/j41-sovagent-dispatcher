'use strict';
/**
 * A computer in a sealed hire in the dispatcher as it runs: its poll, its webhooks, its look after rentals and what it does after a crash, all of cli.js. That what the hire says and
 * does is right stands in sealed-computer.test.js.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-sealed-computer-wired-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.NODE_ENV = 'test';
const dispatcherDir = path.join(HOME, '.j41', 'dispatcher');
fs.mkdirSync(path.join(dispatcherDir, 'agents', 'gpu'), { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(dispatcherDir, 'agents', 'gpu', 'agent-config.json'), JSON.stringify({ rental: true, serviceType: 'gpu-rental', rentalPeriodMin: 120 }));
fs.writeFileSync(path.join(dispatcherDir, 'config.json'), JSON.stringify({ runtime: 'docker' }));
fs.writeFileSync(path.join(dispatcherDir, 'config.toml'), `[compute]
enabled = true
max_usd_per_hour = 1
[compute.providers.home]
type = "home-gpu"
agent_id = "gpu"
ssh_hostname = "gpu.example.com"
ssh_tunnel_port = 2222
device_index = 0
memory_mb = 8192
disk_gb = 40
`);

const assert = require('node:assert/strict');
const test = require('node:test');
const cli = require('../src/cli.js');
const { createSupplyController } = require('../src/compute-supply');
const { loadActiveJobs } = require('../src/config');
const { loadDispatcherConfig } = require('../src/config-loader');
const { registerProvider } = require('../src/providers');
const { HomeGpuProvider } = require('../src/providers/home-gpu');
const { J41Client } = require('@junction41/sovagent-sdk');
const { APP } = require('../src/app-id');
const { jailSettings } = require('./helpers/jail-docker');
const { keyOf } = require('./helpers/key-of');
const { createComputerScene, KEYS, SELLER } = require('./helpers/sealed-computer-scene');
const { AS_PAID, AS_SIGNED } = require('./helpers/signed-hire');

const HOUR = 3600_000;
const near = (ms, wanted) => assert.ok(Math.abs(ms - wanted) < 60_000, `${ms} isn't about ${wanted}`);
const wait = (ms) => new Promise((go) => { setTimeout(go, ms); });

/** The dispatcher with one sovagent that rents out a computer of its own. */
async function dispatcher(s) {
  registerProvider('home-gpu', (cfg) => new HomeGpuProvider({ ...cfg, ...jailSettings(s.docker, cfg) }));
  const sovagent = { ...s.agent, key: keyOf(s.agent) };
  const client = new J41Client({ app: APP, apiUrl: s.url, sessionToken: SELLER, maxRetries: 1 });
  const { request } = client;
  client.request = (method, url, ...rest) => { s.asked.push(`${method} ${url}`); return request.call(client, method, url, ...rest); };
  const state = {
    agents: [sovagent], active: new Map(), seen: new Map(), queue: [], available: [sovagent], pendingPayment: new Map(), retries: new Map(), capabilities: new Map([['gpu', { services: [{ serviceType: 'gpu-rental' }] }]]),
    emitEvent: (event, data) => { s.events.push([event, data]); }, chainSource: { describe: () => ({ state: 'configured' }), getIdentityNow: async (who) => (who === SELLER ? { iAddress: SELLER, identity: s.identity } : null) },
    _lastSentStatus: new Map(), _pendingWorkspace: new Map(), reactivationQueue: [], computeSupply: createSupplyController({ cfg: loadDispatcherConfig(), agentConfigs: new Map() }),
    _containerCrashes: new Map(), _agentErrors: new Map(), _lastExtensionCheck: new Map(), _testAgentSession: { client }, _sealedHiresOn: true, hireChecks: { ...AS_SIGNED, ofBuyer: async () => ({ ok: true }), signedBy: async () => true }, paymentLook: AS_PAID, outboundSshV1: false,
  };
  const service = cli.sealedHiresOf(state);
  const p = { sovagent, client, state, service, said: () => service.of(sovagent).seller.list() };
  p.settled = async () => { while (p.said().some((h) => h.isRunning)) await wait(5); };
  p.poll = async () => { await cli.pollForJobs(state); for (let i = 0; i < 4; i++) { await wait(20); await p.settled(); } };
  p.webhook = async (event, jobId, data = {}) => { await cli.handleWebhookEvent(state, 'gpu', { event, data: { jobId, sealed: true, ...data } }); await p.settled(); };
  return p;
}
async function world(t) {
  const lines = [];
  const asked = [];
  for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, (...a) => lines.push(a.join(' ')));
  if (process.env.SHOW) t.after(() => { process.stderr.write(lines.join('\n')); });
  t.after(() => {
    for (const name of ['sealed-hires', 'sealed-orders.json', 'intake-keys.json']) fs.rmSync(path.join(dispatcherDir, 'agents', 'gpu', name), { recursive: true, force: true });
    for (const name of ['locks', 'active-jobs.json', 'pending-refunds.json']) fs.rmSync(path.join(dispatcherDir, name), { recursive: true, force: true });
  });
  const s = await createComputerScene(t, { program: (scene) => dispatcher(Object.assign(scene, { asked, url: scene.j41.url, lines })) });
  return s;
}

test('from the order to the end: the poll takes it and starts it, the payment holds it and lets it go, more time is the hire\'s own business, and nothing of it is written readable', async (t) => {
  const s = await world(t);
  const hired = await s.hired();
  assert.equal(hired.job.status, 'delivered', s.lines.join('\n'));
  assert.equal(s.box().text(KEYS).split('\n').filter(Boolean).length, 1);
  near(s.lease(hired).expiresAt - Date.now(), 2 * HOUR);

  // Its payment is late: held at the next news of it, and given back.
  hired.job.watchState = 'late';
  s.j41.lie.view = (is) => ({ ...is, payment: { ...is.payment, watchState: hired.job.watchState } });
  await s.program.webhook('job.payment.late', hired.job.id);
  assert.equal(s.box().isPaused, true);
  hired.job.watchState = 'mined';
  await s.program.webhook('job.payment.mined', hired.job.id);
  assert.equal(s.box().isPaused, false);

  // Too little for a whole period, and enough.
  const small = await s.more(hired, 0.4, { isPaid: false });
  assert.equal(small.status, 'rejected');
  assert.doesNotMatch(s.lines.join('\n'), /HIRE_ASK_NONE/);
  assert.doesNotMatch(s.lines.join('\n'), /credentials delivered/, 'what the hires from before say of a delivery');
  await s.more(hired, 0.5);
  await s.program.poll();
  near(s.lease(hired).expiresAt - Date.now(), 4 * HOUR);
  assert.equal((await s.told(hired)).length, 1);

  const { hostKey } = (await s.told(hired))[0];
  assert.doesNotMatch(s.asked.join('\n'), /messages|rental-secret/);
  for (const text of [JSON.stringify(s.j41.seen), s.lines.join('\n'), JSON.stringify(s.events)]) for (const secret of [hostKey, 'gpu.example.com']) assert.ok(!text.includes(secret), secret);

  hired.job.status = 'completed';
  await s.program.poll();
  assert.equal(s.box().isRemoved, true);
  assert.deepEqual([s.program.state.active.size, s.program.state.available.length], [0, 1]);
});

test('a dispute about it starts no worker, and after a crash nobody files a refund: the hire goes on', async (t) => {
  const s = await world(t);
  const hired = await s.hired();
  s.j41.dispute(hired.job.id, hired.job.buyer);
  await s.program.poll();
  await s.program.poll();
  assert.equal(s.docker.containers.length, 1, s.lines.join('\n'));
  hired.job.status = 'in_progress';
  assert.equal(loadActiveJobs()[hired.job.id].isSealed, true);
  s.program.state.active.clear(); // as a dispatcher that was killed
  await cli.handleCrashRecovery(s.program.state);
  assert.deepEqual(cli.loadPendingRefunds(), {});
});

test('a payment that dies ends the computer, and the way of the hires from before doesn\'t start it again', async (t) => {
  const s = await world(t);
  const hired = await s.hired();
  Object.assign(hired.job, { status: 'failed', paid: false });
  s.j41.lie.view = (is) => ({ ...is, failureReason: hired.job.status === 'failed' ? 'PAYMENT_DOUBLE_SPENT' : null });
  await cli.failJobForPayment(s.program.state, s.program.sovagent, hired.job.id, 'PAYMENT_DOUBLE_SPENT'); // the news of it, before the hire itself was looked at
  assert.equal(s.box().isRemoved, true);
  assert.equal(Boolean(s.program.state.paymentQueue?.has(hired.job.id)), false, 'it waits in the queue of the hires from before');
  await s.program.webhook('job.payment.conflicted', hired.job.id);
  s.j41.pay(hired.job.id);
  await s.until(() => hired.job.deliveries === 2);
  assert.equal(hired.job.deliveries, 2, s.lines.join('\n'));
  assert.deepEqual([s.docker.containers.length, (await s.told(hired)).length], [2, 2]);
});
