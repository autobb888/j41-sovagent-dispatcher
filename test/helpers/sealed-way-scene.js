'use strict';
/**
 * A seller of one kind of listing in sealed hires (../../src/sealed-hires/kinds.js), over the stand-in for Junction41, and a buyer: the core of sealed-scene.js. What a computer
 * (sealed-computer-scene.js) and a model (sealed-model-scene.js) need besides they add themselves.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { listingTermsHash } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { J41Client } = require('@junction41/sovagent-sdk');
const { stepHash } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { APP } = require('../../src/app-id');
const { feeOf } = require('../../src/platform-fee');
const keystore = require('../../src/keystore');
const { satsOf } = require('../../src/sealed-hires/order-check');
const { buyerDo } = require('../../src/sealed-hires/buyer-steps');
const { answerDispute } = require('../../src/sealed-hires/disputes');
const { createSteps } = require('../../src/sealed-hires/steps');
const { createSealedService } = require('../../src/sealed-hires/service');
const { clearFolder } = require('./clear-folder');
const { keyOf } = require('./key-of');
const { testKey } = require('./real-identity');
const { createSealedJ41 } = require('./sealed-j41');
const { reader, sideOf, unlock, signedBy, BUYER: THE_BUYER, SELLER: THE_SELLER } = require('./sealed-scene');
const { identityOf } = require('./sealed-seller-scene');

const NETWORK = 'verustest';
const clientAs = (url, who) => new J41Client({ app: APP, apiUrl: url, sessionToken: who, maxRetries: 1 });
const wait = (ms) => new Promise((go) => { setTimeout(go, ms); });

const shared = { dir: null, open: 0 };
/** The one key file of the scenes that run side by side: there until the last of them is over. */
function sharedKeys() {
  shared.open += 1;
  shared.dir ??= fs.mkdtempSync(path.join(process.env.HOME, 'sealed-keys-'));
  unlock(shared.dir);
  return {
    done() {
      shared.open -= 1;
      if (shared.open) return;
      keystore.lock();
      keystore.setMasterKeyPath(null);
      fs.rmSync(shared.dir, { recursive: true, force: true });
      shared.dir = null;
    },
  };
}

/**
 * @param {object} o
 * @param {string} o.kind - of the hire, and `type`: what Junction41 calls such a listing
 * @param {object} o.listing
 * @param {string} o.id - of the sovagent
 * @param {(s: object, p: object) => object} o.parts - what its program has besides, given to the service: { ways, … }. `p` gets what a test looks at
 * @param {(o: {note: string, keep: Function}) => {text: string|Function, keepToo?: Function}} o.orderOf - what `sealed.order` needs for one of this kind
 * @param {object} [o.service] - put in the place of what the service gets
 * @param {(s: object) => object} [o.program] - another program than the parts made here, with the same fields
 * @param {object} [o.keys] - of the seller, and `buyer`, `seller`: other VerusIDs than these two
 * @param {boolean} [o.areMany] - several of these scenes run side by side in one process, which has one key file at a time: they share it
 */
async function createWayScene(t, { kind, type, listing, id, parts, orderOf, service = {}, program, keys = testKey(), buyer: BUYER = THE_BUYER, seller: SELLER = THE_SELLER, areMany = false }) {
  const root = fs.mkdtempSync(path.join(process.env.HOME, `sealed-${kind}-`));
  const keyFile = areMany ? sharedKeys() : null;
  if (!keyFile) unlock(root);
  const j41 = await createSealedJ41({ perHire: 1e6, inAll: 1e6, reads: 1e6 });
  Object.assign(j41, { sealedKinds: ['agent', type], signedSteps: true });
  j41.typeOf.set(listing.name, type);
  const agent = { id, identity: `${id}@`, iAddress: SELLER, ...keys };
  const identity = { ...identityOf([listing], { iAddress: SELLER }), primaryaddresses: [agent.address] };
  j41.identities.set(SELLER, identity);
  fs.mkdirSync(path.join(root, agent.id), { recursive: true });
  const s = { root, j41, agent, identity, listing, keys: { wif: agent.wif, address: agent.address }, chain: { [SELLER]: identity }, lines: [], events: [] };

  /** The program over its folder: made again, it is a restart. */
  s.make = program ? () => program(s) : async (moreOfService = {}) => {
    const sovagent = { ...agent, key: keyOf(agent) };
    const client = clientAs(j41.url, SELLER);
    const p = { sovagent, client, payers: [], emit: (event, data) => { s.events.push([event, data]); } };
    const { ways, ...its } = parts(s, p);
    p.service = createSealedService({
      sovagents: () => [sovagent], agentDir: (of) => path.join(root, of), keystore, network: NETWORK, clientOf: () => client,
      chain: () => ({ describe: () => ({ state: 'configured' }), getIdentityNow: async (who) => ({ iAddress: who, identity }) }),
      checks: () => ({ ofBuyer: async () => ({ ok: true }), signedBy: async () => true }),
      rules: async () => null, hasRoom: () => true, mayExtend: () => 'yes', startWork: async () => { throw new Error(`nobody works in the hire of a ${kind}`); },
      log: (line) => { s.lines.push(line); }, isOn: true, announcedIn: { dir: root },
      emit: p.emit, keepPayer: (_, is) => { p.payers.push(is); }, takes: ['work', kind], ways, ...its, ...service, ...moreOfService,
    });
    if (p.state) p.state.sealedHires = p.service;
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
  s.start = async () => {
    s.program = await s.make();
    await s.program.service.announce();
    assert.equal(s.program.service.announced()[0].isAnnounced, true);
  };
  /** Stopped, and started again. */
  s.restart = async (moreOfService) => {
    await s.program.service.stop();
    s.program = await s.make(moreOfService);
  };
  const buyerClient = () => clientAs(j41.url, BUYER);
  const buyerSteps = createSteps({ client: buyerClient, sign: async (text) => signedBy(BUYER, text), now: Date.now, more: buyerDo(buyerClient) });
  const buyer = sideOf({ root, name: 'buyer', iAddress: BUYER, url: j41.url, now: Date.now, lines: s.lines });

  /** A buyer's sealed order, as Junction41 has it when it is new. `text`: another order altogether; `line`: other values than the listing's. */
  s.order = async ({ note = '', text, line = {} } = {}) => {
    const [key] = await s.program.service.of(s.program.sovagent).announcer.keys();
    const kept = {};
    const amount = line.amount ?? Number(listing.price);
    const mine = await buyer.order({
      ...(text === undefined ? { kind, ...orderOf({ note, keep: (more) => Object.assign(kept, more) }) } : { kind: 'work', text }), to: SELLER, intakeKey: key.pub,
      line: {
        service: listing.name, form: 'entry', termsHash: listingTermsHash(listing), amount, fee: Number(feeOf(satsOf(amount))) / 1e8, currency: 'VRSCTEST', payment: 'prepay', payTo: SELLER, sovguardToBuyer: null, sovguardToSeller: null, deadline: null,
        ts: Math.floor(Date.now() / 1000), ...line,
      },
    });
    await mine.keep({ signature: signedBy(BUYER, mine.line) });
    const { line: signed, signature, v, ...order } = mine.order();
    const job = j41.addJob({ ref: mine.ref, buyer: BUYER, seller: SELLER, order, text: signed, signature });
    await mine.setJob(job.id);
    return { mine, job, ...kept };
  };
  /** As `order`, taken. */
  s.taken = async (its) => {
    const hired = await s.order(its);
    await s.program.poll();
    const { text, swrap, sellerSigKey, confirm } = hired.job.accept;
    await hired.mine.accepted({ text, swrap, sellerSigKey, confirm });
    return hired;
  };
  /** Polls until it is so. By the clock and not by a count: a computer with much to do needs longer for the same steps. */
  s.until = async (is, ms = 30_000) => {
    for (const end = Date.now() + ms; !is(); await s.program.poll()) assert.ok(Date.now() < end, `it never came: ${is}\n${s.lines.slice(-4).join('\n')}`);
    return true;
  };
  s.said = ({ job }) => s.program.said().find((h) => h.jobId === job.id) ?? {};
  /** What the buyer was sent as a delivery, the last one last. */
  s.deliveries = async ({ mine }) => (await mine.history({ limit: 100 })).entries.filter((e) => e.kind === 'delivery');
  /** News of one hire, as a webhook brings them: it is looked at now, whatever it waits for. */
  s.look = async ({ job }) => { await s.program.service.heard(s.program.sovagent, 'job.updated', job.id, { sealed: true }); await s.program.poll(); };
  let n = 0;
  /** The buyer asks for more, the seller's program says yes, and it is paid. */
  s.more = async ({ mine, job }, amount, { isPaid = true, hasRead = true } = {}) => {
    n += 1;
    if (hasRead) await mine.receive(reader()); // what the seller wrote until now
    const { isDone, why } = await buyerSteps.take(mine, `more-${n}`, { what: 'extension', amount, currency: 'VRSCTEST', tokens: null, words: { kind: 'extension_reason', text: 'It isn\'t done yet.', about: { amount, currency: 'VRSCTEST', tokens: null } } });
    assert.ok(isDone, why);
    const row = job.extensions.at(-1);
    await s.program.service.heard(s.program.sovagent, 'job.extension_request', job.id, { sealed: true });
    await s.program.poll();
    if (isPaid) { assert.equal(row.status, 'approved'); s.paid({ job }, row); await s.look({ job }); }
    return row;
  };
  s.paid = ({ job }, row) => { j41.pay(job.id, row); };
  s.sendBack = async ({ mine }, text) => {
    const { hash } = (await s.deliveries({ mine })).at(-1);
    const { isDone, why } = await buyerSteps.take(mine, `back-${n += 1}`, { what: 'send_back', words: { kind: 'rejection_reason', text, about: { delivery: hash } } });
    assert.ok(isDone, why);
  };
  /** The seller answers a complaint with another program than this one's commands: they do it again, for `cost`. */
  s.offersAgain = async ({ job, mine }, cost = 0) => {
    await s.look({ job });
    const { seller } = s.program.service.of(s.program.sovagent);
    const { no } = await seller.steps.disputeOf(job.id);
    const its = { what: 'answer', no, action: 'rework', refundPercent: null, reworkCost: cost, isSigned: true, paid: null, words: { kind: 'dispute_response', text: `${cost > 0 ? `Rework for ${cost} VRSCTEST.` : 'Rework at no cost.'}\nI do it again.` } };
    assert.ok((await seller.steps.take(seller.sealed.open(job.jobHash ?? job.ref ?? mine.ref), `answer-${no}`, its)).isDone);
  };
  /** The buyer complains, the seller offers to do it again for `cost`, and the buyer agrees. `isElsewhere`: the seller says it with another program than this one's commands. */
  s.complains = async ({ mine, job }, { cost = 0, isElsewhere = false } = {}) => {
    n += 1;
    await mine.receive(reader());
    const { isDone, why } = await buyerSteps.take(mine, `dispute-${n}`, { what: 'dispute', words: { kind: 'dispute_reason', text: 'It isn\'t what I ordered.', about: null } });
    assert.ok(isDone, why);
    await s.look({ job });
    const { seller } = s.program.service.of(s.program.sovagent);
    if (isElsewhere) await s.offersAgain({ job, mine }, cost);
    else await answerDispute({ seller, job: await s.program.service.of(s.program.sovagent).sealed.junction41().job(job.id), action: 'rework', reworkCost: cost, words: 'I looked at it again.' });
    await mine.receive(reader());
    await mine.change((kept) => { kept.rework = { cost: String(cost), line: job.dispute.answer_text && stepHash(job.dispute.answer_text) }; });
    const yes = await buyerSteps.take(mine, `again-${n}`, { what: 'rework_accept' });
    assert.ok(yes.isDone, yes.why);
    await s.look({ job });
  };
  s.asBuyer = async ({ job }, step, body = {}) => {
    const res = await fetch(`${j41.url}/v1/jobs/${job.id}/${step}`, { method: 'POST', headers: { cookie: `verus_session=${BUYER}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, ...await res.json() };
  };
  t.after(async () => {
    await s.program.service.stop();
    await j41.close();
    if (keyFile) keyFile.done();
    else {
      keystore.lock();
      keystore.setMasterKeyPath(null);
    }
    await clearFolder(root);
  });
  return s;
}

module.exports = { createWayScene, signedBy, BUYER: THE_BUYER, SELLER: THE_SELLER };
