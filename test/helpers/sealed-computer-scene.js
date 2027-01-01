'use strict';
/**
 * A seller of a computer in sealed hires, with all that the dispatcher has for it: the service of the sealed hires, the rentals, the real provider over a Docker that keeps its
 * files (jail-docker.js). Over the stand-in for Junction41, which can read nothing of an order or of the way in. The buyer is the core of sealed-scene.js.
 */
const assert = require('node:assert/strict');
const { extraKey, readAccess, sshFiles } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { createSupplyController } = require('../../src/compute-supply');
const { loadLeases } = require('../../src/config');
const { createComputerWay } = require('../../src/sealed-hires/computer-way');
const { createRentals } = require('../../src/sealed-hires/rentals');
const { computerOrder } = require('../../src/sealed-hires/way-in');
const { jailDocker, jailSettings } = require('./jail-docker');
const { createWayScene, signedBy, BUYER, SELLER } = require('./sealed-way-scene');
const { reader } = require('./sealed-scene');

const LISTING = { name: 'workstation', description: 'A computer with a graphics card.', price: '0.5', currency: 'VRSCTEST', status: 'active', paymentTerms: 'prepay', serviceType: 'gpu-rental', turnaround: '2 hours' };
const HOST_PUB = '/etc/ssh/ssh_host_ed25519_key.pub';
const KEYS = '/home/renter/.ssh/authorized_keys';

let card = 100;
/**
 * @param {{listing?: object, relay?: boolean, settings?: object, onStart?: Function, isStrict?: boolean, service?: object, rentals?: object, program?: Function}} [o] - `settings`: of the
 *   computer; `attachEdge`: how its line to the relay is made, in the place of one that leads nowhere; `service`, `rentals`: what is put in the place of theirs; `program(s)`: another program than the parts made here, with the same fields
 */
async function createComputerScene(t, { listing = LISTING, relay = false, settings: more = {}, onStart, attachEdge, ...o } = {}) {
  const docker = jailDocker({ onStart });
  card += 1;
  const isOnRelay = { isOn: relay, attached: [], isDown: false };
  const edge = {
    attachEdge: attachEdge ?? (async () => {
      if (isOnRelay.isDown) throw new Error('COMPUTE_EDGE_NOT_OPEN');
      isOnRelay.attached.push(40000 + isOnRelay.attached.length);
      return { host: 'edge.example.com', port: isOnRelay.attached.at(-1), remote: { destroy() {}, once() {}, on() {} }, local: null, stopWatch() {} };
    }),
  };
  const cfg = { compute: { enabled: true, max_usd_per_hour: 1, providers: { home: { agent_id: 'gpu', ...jailSettings(docker, { device_index: card, ...more }) } } } };
  const givenBack = []; // [sovagent, hire, part, why] of each refund that was put on the owner's list
  const s = await createWayScene(t, {
    kind: 'computer', type: 'gpu-rental', listing, id: 'gpu', service: o.service, program: o.program,
    parts(_, p) {
      p.state = { agents: [p.sovagent], active: new Map(), available: [p.sovagent], seen: new Map(), outboundSshV1: isOnRelay.isOn, emitEvent: p.emit };
      p.state.computeSupply = createSupplyController({ cfg, agentConfigs: new Map(), now: () => Date.now() });
      p.rentals = createRentals({ state: p.state, settings: () => cfg, clientOf: () => p.client, giveBack: ({ id }, ...its) => givenBack.push([id, ...its]), edge });
      return { mayExtend: (_, hire, { amount }) => (o.isStrict ? p.rentals.mayExtend(hire.jobId, amount, Boolean(hire.kept().computer?.isDone)) : 'yes'), ways: { computer: createComputerWay({ ...p.rentals, ...o.rentals }) } };
    },
    orderOf({ note, keep }) {
      const is = computerOrder(note);
      return { ...is, text: (secrets) => { keep({ secret: extraKey(secrets.jobSecret, 'ssh') }); return is.text(secrets); } };
    },
  });
  Object.assign(s, { docker, cfg, relay: isOnRelay, givenBack });
  await s.start();

  const { order, paid, restart } = s;
  s.order = async (its) => { const hired = await order(its); hired.job.leaseHours = 2; return hired; }; // Junction41 counts too, and adds what is paid for on top
  s.paid = (hired, row) => { paid(hired, row); hired.job.leaseHours += 2 * Number(row.amount) / Number(listing.price); };
  /** Stopped, and started again: the computers go on meanwhile. */
  s.restart = async (moreOfService) => {
    await restart(moreOfService);
    await s.program.state.computeSupply.releaseOrphansOnBoot(() => true);
    await require('../../src/rental-worker').adoptLiveRentals({ state: s.program.state, getSession: async () => ({ client: s.program.client }), persist() {}, signMessage: async () => 'sig', outboundSshV1: s.relay.isOn, ...edge });
  };
  /** As `taken`, paid, and what follows from that. */
  s.hired = async (its) => { const hired = await s.taken(its); s.j41.pay(hired.job.id); await s.until(() => hired.job.status !== 'in_progress' || s.said(hired).code); return hired; };
  const takenDown = async ({ job }) => { assert.equal(await require('../../src/rental-worker').stopRentalJob(s.program.state, job.id), true); };
  /** Its time is over, and the program takes it down. */
  s.ends = async (hired) => {
    s.program.state.computeSupply.recordLease({ ...s.lease(hired), expiresAt: Date.now() - 1000 }, undefined, s.agent.id);
    await s.look(hired); // it knows its end, as from any look while it ran
    await takenDown(hired);
  };
  /** The program looks at its machines, and again a minute later: one that is gone at both looks is given up. */
  s.looksTwice = async () => {
    const { now } = Date;
    await s.program.state.computeSupply.reconcileTick();
    Date.now = () => now.call(Date) + 61_000;
    try { await s.program.state.computeSupply.reconcileTick(); } finally { Date.now = now; }
  };
  /** Its machine stops, as when the host starts anew. The program sees it at its next looks at the machines, and takes it down. */
  s.breaks = async (hired) => {
    s.box().isStarted = false;
    await s.looksTwice();
    const { shouldTeardownRental } = require('../../src/rental-worker');
    assert.equal(shouldTeardownRental({ state: s.program.state, jobId: hired.job.id, active: s.program.state.active.get(hired.job.id), job: hired.job }), true);
    await takenDown(hired);
  };
  /** What this program wrote to the buyer in the chat. */
  s.wrote = async ({ mine }) => { await mine.receive(reader()); return (await mine.history({ limit: 100 })).entries.filter((e) => e.kind === 'chat').map((e) => e.text); };
  /** The ways in that the buyer was told, the last one last, as the buyer's program reads them. */
  s.told = async (hired) => (await s.deliveries(hired)).map((e) => readAccess(e.text));
  s.files = ({ mine, secret }, access) => sshFiles({ secret, ref: mine.ref, access, ...(access.at === 'relay' && { relay: { host: 'edge.example.com', port: s.relay.attached.at(-1) } }) });
  s.box = () => docker.containers.at(-1);
  s.hostKey = () => s.box().text(HOST_PUB).split(' ').slice(0, 2).join(' ');
  /** From the next start on its buyers reach it through Junction41's relay, or not any more. */
  s.relayed = async (is) => { s.relay.isOn = is; await s.restart(); };
  s.lease = ({ job }) => Object.values(loadLeases()).find((l) => l.jobId === job.id);
  return s;
}

module.exports = { createComputerScene, LISTING, BUYER, SELLER, HOST_PUB, KEYS, signedBy };
