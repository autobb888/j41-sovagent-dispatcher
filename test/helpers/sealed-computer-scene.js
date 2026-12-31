'use strict';
/**
 * A seller of a computer in sealed hires, with all that the dispatcher has for it: the service of the sealed hires, the rentals, the real provider over a Docker that keeps its
 * files (jail-docker.js). Over the stand-in for Junction41, which can read nothing of an order or of the way in. The buyer is the core of sealed-scene.js.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { extraKey, listingTermsHash, orderText, readAccess, sshFiles, sshLine } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { ed25519 } = require('@noble/curves/ed25519');
const { J41Client } = require('@junction41/sovagent-sdk');
const { APP } = require('../../src/app-id');
const { createSupplyController } = require('../../src/compute-supply');
const { loadLeases } = require('../../src/config');
const { feeOf } = require('../../src/platform-fee');
const keystore = require('../../src/keystore');
const { createComputerWay } = require('../../src/sealed-hires/computer-way');
const { satsOf } = require('../../src/sealed-hires/order-check');
const { createRentals } = require('../../src/sealed-hires/rentals');
const { buyerDo } = require('../../src/sealed-hires/buyer-steps');
const { createSteps } = require('../../src/sealed-hires/steps');
const { createSealedService } = require('../../src/sealed-hires/service');
const { clearFolder } = require('./clear-folder');
const { jailDocker, jailSettings } = require('./jail-docker');
const { keyOf } = require('./key-of');
const { testKey } = require('./real-identity');
const { createSealedJ41 } = require('./sealed-j41');
const { reader, sideOf, unlock, signedBy, BUYER, SELLER } = require('./sealed-scene');
const { identityOf } = require('./sealed-seller-scene');

const NETWORK = 'verustest';
const LISTING = { name: 'workstation', description: 'A computer with a graphics card.', price: '0.5', currency: 'VRSCTEST', status: 'active', paymentTerms: 'prepay', serviceType: 'gpu-rental', turnaround: '2 hours' };
const clientAs = (url, who) => new J41Client({ app: APP, apiUrl: url, sessionToken: who, maxRetries: 1 });
const HOST_PUB = '/etc/ssh/ssh_host_ed25519_key.pub';
const KEYS = '/home/renter/.ssh/authorized_keys';
const wait = (ms) => new Promise((go) => { setTimeout(go, ms); });

let card = 100;
/**
 * @param {{listing?: object, relay?: boolean, settings?: object, onStart?: Function, isStrict?: boolean, service?: object, rentals?: object, program?: Function}} [o] - `settings`: of the
 *   computer; `service`, `rentals`: what is put in the place of theirs; `program(s)`: another program than the parts made here, with the same fields
 */
async function createComputerScene(t, { listing = LISTING, relay = false, settings: more = {}, onStart, ...o } = {}) {
  const root = fs.mkdtempSync(path.join(process.env.HOME, 'sealed-computer-'));
  unlock(root);
  const j41 = await createSealedJ41({ perHire: 1e6, inAll: 1e6, reads: 1e6 });
  Object.assign(j41, { sealedKinds: ['agent', 'gpu-rental'], signedSteps: true });
  j41.typeOf.set(listing.name, 'gpu-rental');
  const agent = { id: 'gpu', identity: 'gpu@', iAddress: SELLER, ...testKey() };
  const identity = identityOf([listing]);
  j41.identities.set(SELLER, identity);
  fs.mkdirSync(path.join(root, agent.id), { recursive: true });
  const docker = jailDocker({ onStart });
  card += 1;
  const cfg = { compute: { enabled: true, max_usd_per_hour: 1, providers: { home: { agent_id: agent.id, ...jailSettings(docker, { device_index: card, ...more }) } } } };
  const s = { root, j41, agent, identity, listing, docker, cfg, lines: [], events: [], relay: { isOn: relay, attached: [], isDown: false } };
  const log = (line) => { s.lines.push(line); };
  const edge = {
    attachEdge: async () => {
      if (s.relay.isDown) throw new Error('COMPUTE_EDGE_NOT_OPEN');
      s.relay.attached.push(40000 + s.relay.attached.length);
      return { host: 'edge.example.com', port: s.relay.attached.at(-1), remote: { destroy() {}, once() {}, on() {} }, local: null, stopWatch() {} };
    },
  };

  /** The program over its folder: made again, it is a restart. */
  s.make = o.program ? () => o.program(s) : async (moreOfService = {}) => {
    const sovagent = { ...agent, key: keyOf(agent) };
    const client = clientAs(j41.url, SELLER);
    const p = { sovagent, client, payers: [] };
    p.state = { agents: [sovagent], active: new Map(), available: [sovagent], seen: new Map(), outboundSshV1: s.relay.isOn, emitEvent: (event, data) => { s.events.push([event, data]); } };
    p.state.computeSupply = createSupplyController({ cfg, agentConfigs: new Map() });
    p.rentals = createRentals({ state: p.state, settings: () => cfg, clientOf: () => client, edge });
    p.service = createSealedService({
      sovagents: () => [sovagent], agentDir: (id) => path.join(root, id), keystore, network: NETWORK, clientOf: () => client,
      chain: () => ({ describe: () => ({ state: 'configured' }), getIdentityNow: async (who) => ({ iAddress: who, identity }) }),
      checks: () => ({ ofBuyer: async () => ({ ok: true }), signedBy: async () => true }),
      rules: async () => null, hasRoom: () => true, mayExtend: (hire, { amount }) => (o.isStrict ? p.rentals.mayExtend(hire.jobId, amount) : 'yes'), startWork: async () => { throw new Error('nobody works in the hire of a computer'); }, log, isOn: true, announcedIn: { dir: root },
      emit: p.state.emitEvent, keepPayer: (_, is) => { p.payers.push(is); }, takes: ['work', 'computer'], ways: { computer: createComputerWay({ ...p.rentals, ...o.rentals }) }, ...o.service, ...moreOfService,
    });
    p.state.sealedHires = p.service;
    /** What a poll does, and all that follows from it. */
    p.poll = async () => {
      const { data } = await client.request('GET', '/v1/me/jobs?limit=100');
      p.service.poll(sovagent, data);
      for (let i = 0; i < 4; i++) { await wait(20); await p.settled(); }
    };
    p.settled = async () => { while (p.service.of(sovagent).seller.list().some((h) => h.isRunning)) await wait(5); };
    p.said = () => p.service.of(sovagent).seller.list();
    return p;
  };
  s.program = await s.make();
  await s.program.service.announce();
  assert.equal(s.program.service.announced()[0].isAnnounced, true);
  /** Stopped, and started again: the computers go on meanwhile. */
  s.restart = async (moreOfService) => {
    await s.program.service.stop();
    s.program = await s.make(moreOfService);
    await s.program.state.computeSupply.releaseOrphansOnBoot(() => true);
    await require('../../src/rental-worker').adoptLiveRentals({ state: s.program.state, getSession: async () => ({ client: s.program.client }), persist() {}, signMessage: async () => 'sig', outboundSshV1: s.relay.isOn, ...edge });
  };
  const buyerClient = () => clientAs(j41.url, BUYER);
  const buyerSteps = createSteps({ client: buyerClient, sign: async (text) => signedBy(BUYER, text), now: Date.now, more: buyerDo(buyerClient) });
  const buyer = sideOf({ root, name: 'buyer', iAddress: BUYER, url: j41.url, now: Date.now, lines: s.lines });

  /** A buyer's sealed order, as Junction41 has it when it is new. `text`: another order altogether; `line`: other values than the listing's. */
  s.order = async ({ note = '', text, line = {} } = {}) => {
    const [key] = await s.program.service.of(s.program.sovagent).announcer.keys();
    let secret = null;
    const amount = line.amount ?? Number(listing.price);
    const mine = await buyer.order({
      kind: text === undefined ? 'computer' : 'work', to: SELLER, intakeKey: key.pub,
      text: text ?? (({ jobSecret }) => { secret = extraKey(jobSecret, 'ssh'); return orderText('computer', { note, ssh: sshLine(ed25519.getPublicKey(secret)) }); }),
      line: {
        service: listing.name, form: 'entry', termsHash: listingTermsHash(listing), amount, fee: Number(feeOf(satsOf(amount))) / 1e8, currency: 'VRSCTEST', payment: 'prepay', payTo: SELLER, sovguardToBuyer: null, sovguardToSeller: null, deadline: null,
        ts: Math.floor(Date.now() / 1000), ...line,
      },
    });
    await mine.keep({ signature: signedBy(BUYER, mine.line) });
    const { line: signed, signature, v, ...order } = mine.order();
    const job = j41.addJob({ ref: mine.ref, buyer: BUYER, seller: SELLER, order, text: signed, signature });
    job.leaseHours = 2; // Junction41 counts too, and adds what is paid for on top
    await mine.setJob(job.id);
    return { mine, job, secret };
  };
  /** As `order`, taken. */
  s.taken = async (its) => {
    const hired = await s.order(its);
    await s.program.poll();
    const { text, swrap, sellerSigKey, confirm } = hired.job.accept;
    await hired.mine.accepted({ text, swrap, sellerSigKey, confirm });
    return hired;
  };
  /** As `taken`, paid, and what follows from that. */
  s.hired = async (its) => { const hired = await s.taken(its); j41.pay(hired.job.id); await s.until(() => hired.job.status !== 'in_progress' || s.said(hired).code); return hired; };
  s.until = async (is, tries = 40) => { for (let i = 0; i < tries && !is(); i++) await s.program.poll(); return is(); };
  s.said = ({ job }) => s.program.said().find((h) => h.jobId === job.id) ?? {};
  /** The ways in that the buyer was told, the last one last, as the buyer's program reads them. */
  s.told = async ({ mine }) => {
    const { entries } = await mine.history({ limit: 100 });
    return entries.filter((e) => e.kind === 'delivery').map((e) => readAccess(e.text));
  };
  /** News of one hire, as a webhook brings them: it is looked at now, whatever it waits for. */
  s.look = async ({ job }) => { await s.program.service.heard(s.program.sovagent, 'job.updated', job.id, { sealed: true }); await s.program.poll(); };
  let n = 0;
  /** The buyer asks for more time, the seller's program says yes, and it is paid. */
  s.more = async ({ mine, job }, amount, { isPaid = true } = {}) => {
    n += 1;
    await mine.receive(reader()); // what the seller wrote until now
    const { isDone, why } = await buyerSteps.take(mine, `more-${n}`, { what: 'extension', amount, currency: 'VRSCTEST', tokens: null, words: { kind: 'extension_reason', text: 'It isn\'t done yet.', about: { amount, currency: 'VRSCTEST', tokens: null } } });
    assert.ok(isDone, why);
    const row = job.extensions.at(-1);
    await s.program.service.heard(s.program.sovagent, 'job.extension_request', job.id, { sealed: true });
    await s.program.poll();
    if (isPaid) { assert.equal(row.status, 'approved'); s.paid({ job }, row); await s.look({ job }); }
    return row;
  };
  s.paid = ({ job }, row) => { j41.pay(job.id, row); job.leaseHours += 2 * Number(row.amount) / Number(listing.price); };
  s.sendBack = async ({ mine }, text) => {
    const { entries } = await mine.history({ limit: 100 });
    const { hash } = entries.findLast((e) => e.kind === 'delivery');
    const { isDone, why } = await buyerSteps.take(mine, `back-${n += 1}`, { what: 'send_back', words: { kind: 'rejection_reason', text, about: { delivery: hash } } });
    assert.ok(isDone, why);
  };
  s.files = ({ mine, secret }, access) => sshFiles({ secret, ref: mine.ref, access, ...(access.at === 'relay' && { relay: { host: 'edge.example.com', port: s.relay.attached.at(-1) } }) });
  s.box = () => docker.containers.at(-1);
  s.hostKey = () => s.box().text(HOST_PUB).split(' ').slice(0, 2).join(' ');
  /** From the next start on its buyers reach it through Junction41's relay, or not any more. */
  s.relayed = async (is) => { s.relay.isOn = is; await s.restart(); };
  s.lease = ({ job }) => Object.values(loadLeases()).find((l) => l.jobId === job.id);
  s.asBuyer = async ({ job }, step, body = {}) => {
    const res = await fetch(`${j41.url}/v1/jobs/${job.id}/${step}`, { method: 'POST', headers: { cookie: `verus_session=${BUYER}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, ...await res.json() };
  };
  t.after(async () => {
    await s.program.service.stop();
    await j41.close();
    keystore.lock();
    keystore.setMasterKeyPath(null);
    await clearFolder(root);
  });
  return s;
}

module.exports = { createComputerScene, LISTING, BUYER, SELLER, HOST_PUB, KEYS, signedBy };
