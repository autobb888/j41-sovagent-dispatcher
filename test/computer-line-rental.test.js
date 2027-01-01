'use strict';
/**
 * The way into a rented computer over the whole time of its rental, with the seller's real parts and real sockets to a relay that stands here: it lasts as long as the rental does,
 * also when the seller's program starts anew, and not one moment longer.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-computer-line-'));
os.homedir = () => process.env.HOME;
process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const test = require('node:test');
const { sshLine } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { dropEdgeSockets } = require('../src/compute-edge');
const { createSupplyController } = require('../src/compute-supply');
const { createProvider } = require('../src/providers');
const rental = require('../src/rental-worker');
const { jailDocker, jailSettings } = require('./helpers/jail-docker');
const { createEcho, createRelay, until } = require('./helpers/relay');

const AGENT = { id: 'gpu', identity: 'gpu@', iAddress: 'iGpu', address: 'Rgpu' };
const IN = 'SSH-2.0-me\nexit\n';
const ms = (n) => new Promise((go) => { setTimeout(go, n); });
let n = 0;

async function rented(t) {
  n += 1;
  const relay = createRelay(t);
  const { port } = await createEcho(t);
  const job = { id: `job-${n}`, status: 'delivered', amount: 0.5, currency: 'VRSCTEST', leaseHours: 1, buyerVerusId: 'iBuyer', buyerPayAddress: 'Rbuyer', sealed: { accepted: true }, payment: { verified: true } };
  const home = jailSettings(jailDocker(), { ssh_hostname: '192.168.1.5', ssh_tunnel_port: port, device_index: n });
  const cfg = { compute: { max_usd_per_hour: 1, providers: { home } } };
  const client = new Proxy(relay.client, { get: (its, name) => (name === 'then' ? undefined : its[name] ?? (async () => { if (!relay.isUp) throw new Error('fetch failed'); return name === 'getJob' ? job : []; })) });
  const s = { relay, job, client };
  const make = () => ({
    agents: [AGENT], active: new Map(), available: [AGENT], seen: new Map(), outboundSshV1: true, computeSupply: createSupplyController({ cfg, agentConfigs: new Map() }), emitEvent() {},
    sealedHires: { of: () => ({ seller: { heard() {} } }) },
  });
  const signMessage = async () => 'sig';
  s.state = make();
  s.active = () => s.state.active.get(job.id);
  s.lease = () => rental.findRentalLease(s.state.computeSupply, s.active(), job.id);
  await rental.startRentalJob({
    state: s.state, job, agentInfo: AGENT, controller: s.state.computeSupply, provider: createProvider(home.type, { id: 'home', ...home }), providerName: 'home', client,
    jobTimeoutMin: 60, periodPrice: 0.5, renterKey: sshLine(new Uint8Array(32).fill(7)), outboundSshV1: true, signMessage,
  });
  /** The seller's program ends from one moment to the next, and another one starts. `isOn`: what Junction41 says of its relay then. */
  s.restart = async ({ isOn = true } = {}) => {
    dropEdgeSockets(s.active().edge); // what the system does for a program that is gone
    await until(() => !relay.place);
    s.state = Object.assign(make(), { outboundSshV1: isOn });
    await s.state.computeSupply.releaseOrphansOnBoot(() => true);
    return rental.adoptLiveRentals({ state: s.state, getSession: async () => { if (!relay.isUp) throw new Error('fetch failed'); return { client }; }, persist() {}, signMessage });
  };
  /** The poll of the program a minute later. */
  let at = Date.now();
  s.poll = () => { at += 60_000; return rental.retryRentalEdge(s.state, job.id, { client, signMessage, job, now: at }); };
  /** The line breaks now, and nobody makes it again. */
  s.staysCut = async () => {
    const { length } = relay.asked;
    await relay.cut();
    await ms(150);
    assert.deepEqual([relay.asked.length, relay.place], [length, null]);
  };
  t.after(() => dropEdgeSockets(s.active()?.edge));
  return s;
}

test('a buyer comes and goes, and the way in is there again each time', async (t) => {
  const { relay } = await rented(t);
  for (let i = 0; i < 4; i++) assert.equal(await relay.come('exit\n'), IN);
});

test('the seller\'s program starts anew: it takes up the line by itself, and the buyer gets into the same computer', async (t) => {
  const s = await rented(t);
  assert.equal(await s.restart(), 1);
  assert.equal(await s.relay.come('exit\n'), IN);
  assert.equal(await s.relay.come('exit\n'), IN, 'and that line is kept too');
});

test('it starts anew while Junction41 doesn\'t answer, or says that its relay isn\'t on: the line is made by the next poll after that', async (t) => {
  const s = await rented(t);
  for (const isOn of [true, false]) {
    s.relay.isUp = false;
    assert.equal(await s.restart({ isOn }), 1);
    assert.equal(s.relay.place, null);
    const { length } = s.relay.asked;
    for (let i = 0; i < 10; i++) assert.equal(await s.poll(), false);
    assert.equal(s.relay.asked.length, length + 10, 'each poll tries it');
    assert.equal((await rental.accessOf(s.state, s.job.id)).at, 'relay', 'the buyer isn\'t sent to an address that works only at home with the seller');
    s.relay.isUp = true;
    assert.equal(await s.poll(), true);
    assert.equal(await s.relay.come('exit\n'), IN);
  }
});

test('a payment that is held back ends it at once, and it is there again once the payment has come', async (t) => {
  const s = await rented(t);
  await s.relay.isThere();
  await rental.holdRentalForPayment(s.state, s.job.id);
  await until(() => !s.relay.place);
  const { length } = s.relay.asked;
  await ms(150);
  assert.equal(s.relay.asked.length, length);
  assert.equal(await rental.releaseRentalPaymentHold(s.state, s.job.id, { client: s.client, signMessage: async () => 'sig' }), true);
  assert.equal(await s.relay.come('exit\n'), IN);
});

const lineMadeBy = {
  'the hire\'s start': async () => {},
  'the next start of the program': (s) => s.restart(),
  'a later poll': async (s) => {
    s.relay.isUp = false;
    await s.restart();
    s.relay.isUp = true;
    await s.poll();
  },
  'the end of a pause': async (s) => {
    await rental.holdRentalForPayment(s.state, s.job.id);
    await rental.releaseRentalPaymentHold(s.state, s.job.id, { client: s.client, signMessage: async () => 'sig' });
  },
};
for (const [name, make] of Object.entries(lineMadeBy)) test(`once its time is over nobody makes a line again that came with ${name}`, async (t) => {
  const s = await rented(t);
  await make(s);
  await s.relay.isThere();
  s.lease().expiresAt = Date.now() - 1;
  await s.staysCut();
});

test('a line that breaks while a pause is just beginning isn\'t made again, nor one after the end of the hire', async (t) => {
  const s = await rented(t);
  await s.relay.isThere();
  s.active().paymentHoldAt = Date.now();
  await s.staysCut();

  const other = await rented(t);
  await other.relay.isThere();
  await rental.stopRentalJob(other.state, other.job.id);
  await other.staysCut();
});
