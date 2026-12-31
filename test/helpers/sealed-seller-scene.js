'use strict';
/**
 * A sovagent that takes sealed hires, with all its parts (seller.js, announce.js, published.js, orders-book.js), over the stand-in for
 * Junction41 and a stand-in for the Verus node. The buyer is the core of sealed-scene.js. Signatures of VerusIDs are made up in the
 * right form (`signedBy`); that the real check is wired in has tests of its own.
 */
const fs = require('node:fs');
const path = require('node:path');
const { listingTermsHash } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { J41Client } = require('@junction41/sovagent-sdk');
const { createIntakeStore } = require('../../src/access-contract-intake');
const { createBountyNotes } = require('../../src/bounty-notes');
const { APP } = require('../../src/app-id');
const { keyAddress } = require('../../src/key-names');
const keystore = require('../../src/keystore');
const { textAdditions } = require('../../src/onchain-listing');
const { createAnnouncer } = require('../../src/sealed-hires/announce');
const { createLoop } = require('../../src/sealed-hires/loop');
const { createOrdersBook } = require('../../src/sealed-hires/orders-book');
const { createPublished } = require('../../src/sealed-hires/published');
const { createSeller } = require('../../src/sealed-hires/seller');
const { OFF, OURS } = require('../../src/sealed-hires/sovguard-choice');
const { createSaid } = require('../../src/sealed-hires/sovguard-said');
const { createScene, signedBy, checkSigned, BUYER, SELLER } = require('./sealed-scene');
const { contentNow } = require('./offer-chain');
const { isOffers, offered } = require('./offers');

const NETWORK = 'verustest';
const KEY = 'RHseller11111111111111111111111111';
const LISTING = { name: 'translate', description: 'Translates texts.', price: '1', currency: 'VRSCTEST', status: 'active', paymentTerms: 'prepay', serviceType: 'agent' };

const MARKED = textAdditions('listing.sealkeys', 'hires-v2', { network: NETWORK, form: 'new' });

/** An identity with these listings, or offers, as the chain has it. `isMarked`: also with the mark that says that it takes sealed hires. */
function identityOf(services, { iAddress = SELLER, more = {}, isMarked = true } = {}) {
  return {
    identityaddress: iAddress, name: 'seller', parent: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', flags: 0, minimumsignatures: 1, primaryaddresses: [KEY],
    contentmultimap: { ...(isOffers(services) ? offered(services) : textAdditions('agent.services', JSON.stringify(services), { network: NETWORK, form: 'new' })), ...(isMarked ? MARKED : {}), ...more },
  };
}

/** What the worker's side gets; `fail`: the next start throws. `desk`: of the work that began last; `desks`: of each hire, by its number. */
function standInWorker() {
  const w = { starts: [], got: [], fail: null, refuse: false, desk: null, desks: new Map(), stopped: [] };
  w.start = async (hire, desk) => {
    if (w.fail) throw w.fail;
    w.starts.push(hire);
    w.desk = desk;
    w.desks.set(hire.jobId, desk);
    const take = (what) => async (x) => { if (w.refuse) throw new Error('the worker is busy'); w.got.push([what, x]); };
    return { message: take('message'), step: take('step'), stop: async (why) => { w.stopped.push(why); } };
  };
  w.texts = () => w.got.filter(([what]) => what === 'message').map(([, m]) => m.text);
  w.steps = () => w.got.filter(([what]) => what === 'step').map(([, e]) => e.what);
  return w;
}

/** One seller's program over its folder: made again, it is a restart. */
function sellerProgram({ root, url, core, now, lines, worker, o }) {
  const agentDir = path.join(root, core.me.id);
  const client = new J41Client({ app: APP, apiUrl: url, sessionToken: core.me.iAddress, maxRetries: 1 });
  const sign = o.sign ?? (async (text) => signedBy(core.me.iAddress, text));
  const attest = async (facts) => ({ ...facts, signature: signedBy(core.me.iAddress, JSON.stringify(facts)) });
  const log = (line) => { lines.push(line); };
  const published = createPublished({ me: core.me, network: NETWORK, node: () => o.node, client: () => client, now });
  const store = createIntakeStore(agentDir, { keystore });
  const announcer = createAnnouncer({
    me: core.me, store, choice: (x) => (o.choice ? o.choice(x) : x.isListed ? OURS : OFF), saidBefore: createSaid({ dir: agentDir, epochs: () => store.epochs() }), client: () => client, signer: o.signer ?? { signdata: async (text) => signedBy(core.me.iAddress, text) }, published,
    canKeep: () => core.canKeep({ isNew: true }), log, now, isOn: o.isOn ?? true, noteAnnounced: o.noteAnnounced, needsContracts: o.needsContracts,
  });
  const book = createOrdersBook({ agentDir, now });
  const bounties = createBountyNotes(agentDir, { now });
  const seller = createSeller({
    sealed: core, book, bounties, announcer, published, client: () => client, sign, attest, checkSigned: o.checkSigned ?? checkSigned,
    checkBuyer: async (job) => (o.checkBuyer ? o.checkBuyer(job) : { ok: await (o.checkSigned ?? checkSigned)({ by: job.buyerVerusId, text: job.hire.text, signature: job.hire.signature }), code: 'HIRE_SIGNATURE_WRONG', message: 'the signature isn\'t the buyer\'s' }),
    rules: async (job, line) => o.rules?.(job, line) ?? null, hasRoom: () => o.hasRoom?.() ?? true, mayExtend: (...a) => o.mayExtend?.(...a) ?? 'yes', onFailed: (x) => o.onFailed?.(x), goesOnAfterFailing: (id) => o.goesOnAfterFailing?.(id) ?? false,
    checkPayment: async (...a) => o.checkPayment?.(...a) ?? { ok: true }, startWork: o.startWork ?? worker.start, helpers: o.helpers ?? null, notePayer: (x) => o.payers.push(x), takesOrders: () => o.takesOrders ?? true, refusesOurs: () => o.refusesOurs ?? false, emit: (type, data) => o.events.push([type, data]), log, now,
  });
  const loop = createLoop({ sovagents: () => [core], handlers: (hire) => seller.handlers(hire), log, now, firstWaitMs: 20 });
  return {
    core, client, published, announcer, book, bounties, seller, loop,
    /** One poll: the list, and what follows from it. */
    async poll() {
      const { data } = await client.request('GET', '/v1/me/jobs?limit=100');
      const mine = data.filter((j) => j.sealed && j.sellerVerusId === core.me.iAddress);
      for (const job of mine) await seller.look(job);
      await loop.heard(core, mine);
      await new Promise((go) => { setImmediate(go); });
      for (const job of mine) await seller.look(job);
    },
    async stop() { await loop.stop(); await seller.stop(); },
  };
}

/** @param {object} [o] - `services`: the listings; the other fields go to sellerProgram and may be changed while it runs */
async function createSellerScene(t, { services = [LISTING], start = Date.now(), ...more } = {}) {
  let ahead = 0;
  const clock = more.isRealTime ? { get at() { return Date.now() + ahead; }, set at(v) { ahead = v - Date.now(); } } : { at: start };
  const now = () => clock.at;
  const s = await createScene(t, { now, perHire: 1e6, inAll: 1e6, reads: 1e6, sellerLooks: more.sellerLooks, buyerLooks: more.buyerLooks, ...(more.checkSigned && { checkSigned: more.checkSigned, sellerSigns: more.sign }) });
  const chain = { [SELLER]: identityOf(services) };
  s.j41.identities.set(SELLER, chain[SELLER]);
  const o = {
    payers: [], events: [], ...more,
    node: { describe: () => ({ state: 'configured' }), getIdentityNow: async (who) => (chain[who] ? { iAddress: who, identity: chain[who] } : null), getContentNow: async (who) => contentNow(chain[who]) ?? null },
  };
  fs.mkdirSync(path.join(s.root, 'seller'), { recursive: true }); // a sovagent's own folder is there before any hire
  const worker = standInWorker();
  const make = () => sellerProgram({ root: s.root, url: s.j41.url, core: s.seller, now, lines: s.lines, worker, o });
  Object.assign(s, { clock, chain, o, worker, program: make() });
  /** The program is started anew over the same folders. */
  s.restart = async () => { await s.program.stop(); s.again('seller'); s.program = make(); return s.program; };
  s.list = (list, { node = true, j41 = true } = {}) => { const is = identityOf(list); if (node) chain[SELLER] = is; if (j41) s.j41.identities.set(SELLER, is); };
  t.after(() => s.program.stop());

  /** The buyer orders: over Junction41's route, sealed for the key that it serves. `line`: other values than the listing's. */
  s.buy = async (text = 'Translate this into Dutch.', line = {}, { intakeKey, bountyId = null } = {}) => {
    const [key] = intakeKey ? [intakeKey] : (await s.program.announcer.keys()).map((k) => k.pub);
    const mine = await s.buyer.order({
      text, to: SELLER, intakeKey: key,
      line: { service: 'translate', termsHash: listingTermsHash(LISTING), amount: 1, fee: 0.05, currency: 'VRSCTEST', payment: 'prepay', payTo: SELLER, sovguardToBuyer: null, sovguardToSeller: null, deadline: null, ts: Math.floor(now() / 1000), ...line },
    });
    await mine.keep({ signature: signedBy(BUYER, mine.line) });
    const { line: signed, signature, v, ...order } = mine.order();
    const job = s.j41.addJob({ ref: mine.ref, buyer: BUYER, seller: SELLER, order, text: signed, signature, bountyId });
    await mine.setJob(job.id);
    return { mine, job };
  };
  /** As `buy`, taken and paid; the buyer has the accept. */
  s.hired = async (text, line) => {
    const { mine, job } = await s.buy(text, line);
    await s.program.poll();
    await mine.accepted((({ text: a, swrap, sellerSigKey, confirm }) => ({ text: a, swrap, sellerSigKey, confirm }))(job.accept));
    s.j41.pay(job.id);
    await s.program.poll();
    return { buyer: mine, job, hire: s.seller.open(mine.ref) };
  };
  s.asBuyer = async (job, step, body = {}) => (await fetch(`${s.j41.url}/v1/jobs/${job.id}/${step}`, { method: 'POST', headers: { cookie: `verus_session=${BUYER}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
  s.pass = (ms) => { clock.at += ms; };
  await s.program.announcer.tick();
  return s;
}

module.exports = { createSellerScene, sellerProgram, identityOf, LISTING, KEY, NETWORK, BUYER, SELLER, signedBy, keyAddress, fs };
