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
const { createSupplyController, setRentalLeaseHooks } = require('../src/compute-supply');
const { loadActiveJobs } = require('../src/config');
const { payUntil } = require('../src/hire-pay');
const { isTimeAgreed } = require('../src/sealed-hires/asks');
const { sealedLines } = require('../src/sealed-hires/show');
const { loadDispatcherConfig } = require('../src/config-loader');
const { createLists } = require('../src/lists');
const { createRunning } = require('../src/lists/running');
const { registerProvider } = require('../src/providers');
const { HomeGpuProvider } = require('../src/providers/home-gpu');
const { J41Client } = require('@junction41/sovagent-sdk');
const { APP } = require('../src/app-id');
const { jailSettings } = require('./helpers/jail-docker');
const { keyOf } = require('./helpers/key-of');
const { createComputerScene, BUYER, KEYS, SELLER } = require('./helpers/sealed-computer-scene');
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
    _lastSentStatus: new Map(), _pendingWorkspace: new Map(), reactivationQueue: [], computeSupply: createSupplyController({ cfg: loadDispatcherConfig(), agentConfigs: new Map(), now: () => Date.now() }),
    _containerCrashes: new Map(), _agentErrors: new Map(), _lastExtensionCheck: new Map(), _testAgentSession: { client }, _sealedHiresOn: true, warnings: { of: async () => new Map() }, hireChecks: { ...AS_SIGNED, ofBuyer: async () => ({ ok: true }), signedBy: async () => true }, paymentLook: AS_PAID, outboundSshV1: false,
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
  const { deliveredAt, startedAt, expiresAt, laterMs = 0 } = s.lease(hired);
  assert.equal(expiresAt - laterMs, deliveredAt + 2 * HOUR, 'its time counts from the delivery');
  assert.ok(deliveredAt > startedAt && Math.abs(deliveredAt - Date.parse(hired.job.deliveredAt)) < 5000, 'the one that Junction41 took');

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

test('a computer that is kept for an order which nobody has paid is known to its seller, and a paid one or one that was let go isn\'t', async (t) => {
  const s = await world(t);
  const kept = () => s.program.service.keptUnpaid().map(({ jobId, agentId, job }) => [jobId, agentId, job.buyerVerusId, payUntil(job)]);
  s.j41.saysPayBy = true;
  const one = await s.taken();
  await s.program.poll(); // it reads there that its yes is known
  assert.deepEqual(kept(), [[one.job.id, 'gpu', BUYER, one.job.payBy]], s.lines.join('\n'));
  assert.ok(Date.parse(one.job.payBy) > Date.now());
  await s.program.client.declineJob(one.job.id, { reason: 'other' });
  await s.look(one);
  assert.deepEqual(kept(), []);
  await s.hired();
  assert.deepEqual(kept(), []);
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

test('a computer whose machine stops is taken down, and its hire says so. More time that is paid after that starts no other one, and only what it cost waits to go back', async (t) => {
  const s = await world(t);
  const hired = await s.hired();
  const late = await s.more(hired, 1, { isPaid: false });
  s.box().isStarted = false;
  await s.looksTwice();
  await cli._cleanupCompletedJobs(s.program.state);
  await wait(50);
  await s.program.settled();
  assert.deepEqual([(await s.wrote(hired)).length, s.docker.containers.length], [1, 1], s.lines.join('\n'));
  assert.match(s.lines.join('\n'), /HIRE_COMPUTER_GONE/);

  // Its seller finds it in both lists as long as the hire is open, also after a new start.
  const back = `j41-dispatcher respond-dispute ${hired.job.id} --agent gpu --action refund --refund-percent <1-100> --message <text>`;
  const named = async () => {
    const { items } = await createLists({ dir: dispatcherDir, running: createRunning({ state: s.program.state }), now: Date.now }).attention();
    return [items.filter((i) => i.key === `computer:${hired.job.id}`), sealedLines(s.program.service.list()).join('\n')];
  };
  const isNamed = async (status) => {
    const [[one, ...more], list] = await named();
    assert.deepEqual([one?.do, one?.agentId, more.length, hired.job.status], [back, 'gpu', 0, status], s.lines.join('\n'));
    assert.match(one.text, new RegExp(`^The computer that ${BUYER} rented from you stopped before its time was over\\. That was seen at \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC, and 1 hour and 59 minutes of what they had paid for were left\\. They were told`));
    assert.ok(Math.abs(Date.parse(one.since) - Date.now()) < 60_000);
    assert.ok(list.includes(one.text) && list.includes(back), list);
    return one;
  };
  const before = await isNamed('delivered');
  assert.equal(Date.parse(before.until), Date.parse(hired.job.deliveredAt) + 2 * HOUR);
  assert.ok(before.text.includes(`which they can do until ${before.until.slice(0, 16).replace('T', ' ')} UTC`), before.text);
  await s.restart();
  await s.look(hired);
  assert.equal((await isNamed('delivered')).text, before.text);

  s.paid(hired, late);
  const list = path.join(dispatcherDir, 'pending-refunds.json');
  fs.mkdirSync(list); // nothing can be written there, so the owner isn't told of a refund that waits
  await s.program.webhook('job.extension_paid', hired.job.id, { extensionId: late.id, amount: 1 });
  assert.equal(s.lines.filter((line) => line.includes('HIRE_COMPUTER_PAID_LATE')).length, 0);
  fs.rmdirSync(list);
  await s.look(hired);
  await s.program.poll();
  assert.deepEqual([(await s.wrote(hired)).length, s.docker.containers.length], [2, 1], s.lines.join('\n'));
  assert.deepEqual(Object.entries(cli.loadPendingRefunds()).map(([key, { refundAmount, status, buyerAddress }]) => [key, refundAmount, status, buyerAddress]), [[`extra:${late.id}`, 1, 'pending_approval', BUYER]]);
  assert.equal(s.lines.filter((line) => line.includes('HIRE_COMPUTER_PAID_LATE')).length, 1);
  assert.equal((await s.more(hired, 0.5, { isPaid: false })).status, 'rejected');

  s.j41.dispute(hired.job.id, hired.job.buyer);
  await s.program.poll();
  assert.match((await isNamed('disputed')).text, /A dispute about it is open, and there you can give money back\.$/);
  const guest = path.join(dispatcherDir, 'agents', 'gpu', 'guest.json');
  fs.writeFileSync(guest, '{}'); // it is run here for somebody else
  const [[its], said] = await named();
  fs.rmSync(guest);
  assert.deepEqual([its.do, said.includes(back)], [null, false]);
  assert.match(its.text, /Only the owner of this sovagent can give money back/);
  hired.job.status = 'resolved';
  await s.program.poll();
  const [items, lines] = await named();
  assert.deepEqual([items, lines.includes('HIRE_COMPUTER_GONE')], [[], false]);
});

for (const word of ['expired', 'stranded', 'closed', 'unpaid']) {
  test(`its time is over while more was agreed to: the computer stays as long as Junction41 calls that approved. Paid, it has that time from the old end on. Once it is ${word} it is taken back`, async (t) => {
    const s = await world(t);
    setRentalLeaseHooks(cli.rentalLeaseHooks(s.program.state));
    t.after(() => setRentalLeaseHooks({}));
    const hired = await s.hired();
    const over = (ago) => {
      const at = Date.now() - ago;
      s.program.state.computeSupply.recordLease({ ...s.lease(hired), expiresAt: at }, undefined, 'gpu');
      hired.job.reviewWindowExpiresAt = new Date(at).toISOString();
      return at;
    };
    const isThere = async () => {
      await s.program.state.computeSupply.reconcileTick();
      await cli._cleanupCompletedJobs(s.program.state);
      await wait(50);
      await s.program.settled();
      return !s.box().isRemoved;
    };
    const row = await s.more(hired, 0.5, { isPaid: false });
    const end = over(20 * 60_000); // its payment came before that, and waits for a block
    assert.equal(await isThere(), true);
    s.paid(hired, row);
    await s.program.webhook('job.extension_paid', hired.job.id, { extensionId: row.id, amount: 0.5 });
    near(s.lease(hired).expiresAt - end, 2 * HOUR);
    assert.equal(await isThere(), true);

    const second = await s.more(hired, 0.5, { isPaid: false });
    over(10_000);
    assert.equal(await isThere(), true, 'Junction41 may see a payment from before the end only now');
    second.status = word;
    assert.equal(await isThere(), false, word);
    assert.deepEqual([await s.wrote(hired), s.lines.filter((line) => /HIRE_COMPUTER_(GONE|PAID_LATE|NO_MORE)/.test(line))], [[], []]);
  });
}

test('its time is over while more was agreed to and the hire is in a dispute: the computer is taken back then, because nobody gets in any more and nothing opens it again', async (t) => {
  const s = await world(t);
  setRentalLeaseHooks(cli.rentalLeaseHooks(s.program.state));
  t.after(() => setRentalLeaseHooks({}));
  const hired = await s.hired();
  const row = await s.more(hired, 0.5, { isPaid: false });
  const isThere = async () => { await cli._cleanupCompletedJobs(s.program.state); await wait(50); return !s.box().isRemoved; };
  const ends = (at) => s.program.state.computeSupply.recordLease({ ...s.lease(hired), expiresAt: at }, undefined, 'gpu');
  ends(Date.now() - 1000);
  assert.equal(await isThere(), true, 'as long as it is open');
  s.j41.dispute(hired.job.id, BUYER);
  hired.job.status = 'disputed';
  ends(Date.now() + HOUR);
  assert.equal(await isThere(), true, 'what was paid for stays as it is');
  ends(Date.now() - 1000);
  assert.deepEqual([await isThere(), row.status], [false, 'approved']);
});

test('a hire that is over when the program comes back keeps no computer: the hire itself gives back what is left of it, also where it isn\'t among those that run', async (t) => {
  const s = await world(t);
  const hired = await s.hired();
  const row = await s.more(hired, 0.5, { isPaid: false });
  s.program.state.computeSupply.recordLease({ ...s.lease(hired), expiresAt: Date.now() - HOUR }, undefined, 'gpu');
  s.program.state.active.delete(hired.job.id); // as after a new start: its time was over
  s.paid(hired, row);
  hired.job.status = 'completed';
  await s.program.poll();
  assert.deepEqual([s.box().isRemoved, s.lease(hired)?.state ?? 'released'], [true, 'released'], s.lines.join('\n'));
});

test('in a state of a hire that this program doesn\'t know nothing is added, and what is paid for runs on', async (t) => {
  const s = await world(t);
  const hired = await s.hired();
  const row = await s.more(hired, 0.5, { isPaid: false });
  const end = s.lease(hired).expiresAt;
  hired.job.status = 'thawed';
  s.paid(hired, row);
  await s.program.poll();
  assert.deepEqual([s.lease(hired).expiresAt, s.box().isRemoved], [end, false], s.lines.join('\n'));
  hired.job.status = 'delivered';
  await s.program.poll();
  near(s.lease(hired).expiresAt - end, 2 * HOUR);
});

test('a hire that can\'t be opened any more has agreed to nothing: its computer goes ten minutes after its end, and keeps no other one waiting', async (t) => {
  const s = await world(t);
  setRentalLeaseHooks({ ...cli.rentalLeaseHooks(s.program.state), lookAtEnd: async () => { throw new Error('no answer'); } });
  t.after(() => setRentalLeaseHooks({}));
  const hired = await s.hired();
  await s.more(hired, 0.5, { isPaid: false });
  await cli._cleanupCompletedJobs(s.program.state);
  const { sealed } = s.program.service.of(s.program.sovagent);
  t.mock.method(sealed, 'byJob', () => { throw new Error('HIRE_KEYS_LOST'); });
  const controller = s.program.state.computeSupply;
  const isThere = async (ago) => {
    controller.recordLease({ ...s.lease(hired), expiresAt: Date.now() - ago }, undefined, 'gpu');
    await controller.reconcileTick();
    return !s.box().isRemoved;
  };
  assert.deepEqual([await isThere(9 * 60_000), await isThere(11 * 60_000)], [true, false], s.lines.join('\n'));
});

test('more time that was agreed to can still come as long as Junction41 hasn\'t called it over, also where its payment wasn\'t seen here yet', () => {
  const ask = { what: 'extension', said: 'yes', isSettled: false };
  for (const last of [undefined, 'approved', 'paid']) assert.equal(isTimeAgreed({ asks: { a: { ...ask, last: 'expired' }, b: { ...ask, last } } }), true, last);
  for (const no of [{ last: 'expired' }, { last: 'stranded' }, { last: 'closed' }, { last: 'unpaid' }, { last: 'rejected' }, { last: 'paid', isSettled: true }, { said: 'no' }, { said: undefined }, { what: 'budget' }]) assert.equal(isTimeAgreed({ asks: { a: { ...ask, ...no } } }), false, JSON.stringify(no));
  assert.equal(isTimeAgreed({}), false);
});

const AT_END = { open: 'More was agreed to, so the computer stays until it does, for half an hour at most', over: 'What was agreed to was over long ago, so the computer stays for ten minutes', counted: 'What was agreed to was paid and added long ago, so the computer stays for ten minutes', none: 'Nothing was agreed to, so the computer stays for ten minutes' };
for (const [more, what] of Object.entries(AT_END)) {
  test(`Junction41 doesn't answer at the end: that is no no. ${what}`, async (t) => {
    const isAgreed = more === 'open';
    const isSaid = () => s.lines.filter((line) => line.includes('HIRE_COMPUTER_PAID_LATE')).length;
    const s = await world(t);
    let late = 0;
    let isDown = false;
    const hooks = cli.rentalLeaseHooks(s.program.state);
    setRentalLeaseHooks({ ...hooks, lookAtEnd: async (lease) => { if (isDown) throw new Error('no answer'); return hooks.lookAtEnd(lease); } });
    t.after(() => setRentalLeaseHooks({}));
    const hired = await s.hired();
    const seller = s.program.service.of(s.program.sovagent);
    const asks = () => Object.values(seller.sealed.byJob(hired.job.id).kept().asks);
    const row = more === 'none' ? null : await s.more(hired, 0.5, { isPaid: more === 'counted' });
    if (more === 'counted') await s.until(() => asks()[0].isSettled);
    if (more === 'over') { row.status = 'expired'; await s.look(hired); }
    const controller = s.program.state.computeSupply;
    controller.recordLease({ ...s.lease(hired), expiresAt: Date.now() - 1000 }, undefined, 'gpu');
    isDown = true;
    const real = Date.now;
    t.mock.method(Date, 'now', () => real() + late);
    const isThere = async () => { await cli._cleanupCompletedJobs(s.program.state); await wait(50); return !s.box().isRemoved; };
    assert.equal(await isThere(), true);
    late = 11 * 60_000;
    assert.equal(await isThere(), isAgreed);
    if (isAgreed) {
      late = 29 * 60_000;
      assert.equal(await isThere(), true);
      late = 31 * 60_000;
      assert.equal(await isThere(), false, 'a payment from before the end is decided by then');
      assert.equal(isSaid(), 0);
      isDown = false; // and it says now that it was paid: both hear that it has to go back
      s.paid(hired, row);
      await s.look(hired);
      assert.deepEqual([isSaid(), (await s.wrote(hired)).length, s.docker.containers.length], [1, 1, 1], s.lines.join('\n'));
    }
    t.mock.restoreAll();
  });
}

test('Junction41 calls more time paid, and the Verus node here doesn\'t show that payment until the computer is gone: both sides hear it once, and the seller can send it back', async (t) => {
  const s = await world(t);
  setRentalLeaseHooks(cli.rentalLeaseHooks(s.program.state));
  t.after(() => setRentalLeaseHooks({}));
  const hired = await s.hired();
  const hook = s.program.state.paymentLook;
  const missing = { ok: false, code: 'HIRE_PAYMENT_NOT_THERE', message: 'the node doesn\'t show the payment' };
  let isQuiet = true;
  let isShown = false;
  s.program.state.paymentLook = { ...hook, atStart: async (seller, job, o) => (!o.part || isShown ? hook.atStart(seller, job, o) : { ...missing, part: o.part, ...(isQuiet && { isQuiet }) }) };
  const row = await s.more(hired, 0.5, { isPaid: false });
  row.agentTxid = 'c'.repeat(64);
  s.paid(hired, row);
  const controller = s.program.state.computeSupply;
  const isThere = async (ago) => {
    controller.recordLease({ ...s.lease(hired), expiresAt: Date.now() - ago }, undefined, 'gpu');
    await s.look(hired); // it notes that end
    await cli._cleanupCompletedJobs(s.program.state);
    return !s.box().isRemoved;
  };
  assert.deepEqual([await isThere(1000), await isThere(29 * 60_000), (await s.wrote(hired)).length], [true, true, 0]);
  isQuiet = false; // it was looked for long enough, so the owner sees it
  await s.look(hired);
  assert.match(s.said(hired).sentence, /doesn't show the payment/);
  assert.equal(await isThere(29 * 60_000), true);
  assert.equal(s.program.state.heldHires?.size ?? 0, 0, 'its own hire says it, so it stands nowhere else');
  assert.equal(await isThere(31 * 60_000), false);
  for (let i = 0; i < 3; i++) await s.look(hired);
  const words = await s.wrote(hired);
  assert.equal(words.length, 1, words.join('\n'));
  assert.match(words[0], /^You paid 0\.5 VRSCTEST for more time, and no time could be given for it: this program can't see that payment yet, .*Once the payment shows, all of it can go back to you: .*you don't have to ask for it/);
  const heard = s.lines.filter((line) => line.includes('HIRE_COMPUTER_PAID_'));
  assert.equal(heard.length, 1, heard.join('\n'));
  assert.match(heard[0], /HIRE_COMPUTER_PAID_UNSEEN: Junction41 says that the buyer paid 0\.5 VRSCTEST .*your Verus node doesn't show that payment.*Its refund waits for your yes, and goes out once your node shows the payment: j41-dispatcher refunds list/);

  const key = `extra:${row.id}`;
  const { [key]: refund } = cli.loadPendingRefunds();
  assert.deepEqual([refund.refundAmount, refund.status, refund.buyerAddress, refund.part.jobId, refund.part.txid], [0.5, 'pending_approval', BUYER, hired.job.id, row.agentTxid]);
  assert.match(refund.reason, /the buyer paid 0\.5 VRSCTEST for more time, .* so no time came of it/);
  // The node has caught up, the hire ends, the program starts anew: nothing is said twice, no time begins, and the refund stays on the list.
  isShown = true;
  await s.look(hired);
  hired.job.status = 'completed';
  await s.look(hired);
  assert.deepEqual([(await s.wrote(hired)).length, s.docker.containers.length, s.lines.filter((line) => line.includes('HIRE_COMPUTER_PAID_')).length], [1, 1, 1]);
  assert.deepEqual([cli.loadPendingRefunds()[key]?.status, s.program.state.heldHires?.size ?? 0], ['pending_approval', 0]);

  // The one command: nothing leaves before the node shows the payment, and what it was once it does.
  const sent = [];
  const back = 'd'.repeat(64);
  const seenOnNode = new Set([back]);
  const txOf = (txid, from, to, amount) => ({ txid, confirmations: 20, blockhash: 'ab', blocktime: Math.floor(Date.now() / 1000), vin: [{ addresses: [from] }], vout: [{ valueSat: amount * 1e8, scriptPubKey: { addresses: [to], hex: `76a914${'0'.repeat(40)}88ac` } }] });
  Object.assign(s.program.state.chainSource, {
    getHeight: async () => 1000, getIdentityAt: async () => ({ primaryaddresses: ['RTheBuyersKey'], minimumsignatures: 1, revoked: false }),
    getTransaction: async (txid) => (!seenOnNode.has(txid) ? null : txid === back ? txOf(back, SELLER, BUYER, 0.5) : txOf(txid, BUYER, SELLER, 0.5)),
  });
  s.program.client.getChainInfo = async () => ({ blockHeight: 1000 });
  s.program.state._testAgentSession.sendCurrency = async (to, amount) => { sent.push([to, amount]); return back; };
  await cli.refundsApprove(s.program.state, key, { yes: true });
  assert.deepEqual(sent, [], s.lines.slice(-6).join('\n'));
  seenOnNode.add(row.agentTxid);
  for (let i = 0; i < 2; i++) await cli.refundsApprove(s.program.state, key, { yes: true });
  assert.deepEqual(sent, [[BUYER, 0.5]], s.lines.slice(-6).join('\n'));
});

test('more time whose payment stops counting while it runs is taken back from the end, and comes back once it is paid again', async (t) => {
  const s = await world(t);
  const hired = await s.hired();
  const was = s.lease(hired).expiresAt;
  const hire = () => s.program.service.of(s.program.sovagent).sealed.byJob(hired.job.id);
  for (const word of ['unpaid', 'expired', 'stranded', 'closed']) {
    const row = await s.more(hired, 0.5);
    await s.until(() => s.lease(hired).expiresAt > was + HOUR);
    near(s.lease(hired).expiresAt - was, 2 * HOUR);
    const isPoll = word === 'unpaid'; // as Junction41's own news of it does, or as the next look at the list does
    const hears = async (reversed) => {
      if (isPoll) { await cli.pollForJobs(s.program.state).catch(() => {}); return; }
      await s.program.webhook(reversed ? 'job.payment.conflicted' : 'job.extension_paid', hired.job.id, { extensionId: row.id, reversed, amount: 0.5 });
    };
    const stops = () => { row.status = word; hired.job.amount -= 0.5; hired.job.leaseHours -= 2; };
    stops();
    await hears(true);
    near(s.lease(hired).expiresAt, was);
    await s.until(() => hire().kept().computer.until < was + HOUR); // the hire has written down the end that is true now, without anybody asking it
    near(hire().kept().computer.until, was);
    assert.deepEqual(hire().kept().computer.added, [], word);

    s.paid(hired, row); // the very same one
    await hears(false);
    await s.until(() => s.lease(hired).expiresAt > was + HOUR);
    near(s.lease(hired).expiresAt - was, 2 * HOUR);
    stops();
    await cli.pollForJobs(s.program.state).catch(() => {});
    near(s.lease(hired).expiresAt, was);
    assert.equal(s.lease(hired).appliedExtensions?.includes(row.id) ?? false, false);
  }
  assert.deepEqual(await s.wrote(hired), []);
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
