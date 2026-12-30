'use strict';
/**
 * Carol hired `letters` of the sovagent `writer`, sealed, and said yes to helpers; what it does for them is the real program (seller.js over
 * sealed-seller-scene.js), and so are the helpers' part of the dispatcher (src/helpers) and the local door. Made up are the helper, at Junction41 and as the
 * wallet's own sealed hires show it, and what the Verus node says.
 *
 *   x.asks({ what: 'hire', … })   what the worker asks its desk for. x.engage(more): one hire with the usual words
 *   x.their                       the helper: price, warning, job (Junction41's state), entries (its chat), asks, delivery ({ key, files })
 *   x.wontSay, x.wontEnd          an error: what is written to the helper goes nowhere, or that it shall stop
 *   x.goes(p, state)              waits until the purchase is in that state; x.heard(p): Junction41 has news of it
 *   x.got()                       the steps that the worker heard of its helpers
 */
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
require('../../src/hosting/who-runs').runnerOf = async () => ({});
const { writeOffer, offerHash } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { createDoor } = require('../../src/door');
const { createBuyLists, createRuleSpend } = require('../../src/harness-buylist');
const { createDoorCalls } = require('../../src/helpers/door-calls');
const { createHelpers } = require('../../src/helpers/host');
const { createSellerScene, BUYER: CAROL, SELLER: WRITER } = require('./sealed-seller-scene');

const HELPER = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq';
const WALLET = 'i5pdDMoVL1GMBi4sr8uWUJGVf5vLjD1s4t';
const PLATFORM = 'iPlatform1111111111111111111111111';
const LETTERS = { v: 1, id: 'letters', name: 'Letters', text: 'Writes letters.', status: 'active', price: [{ currency: 'VRSCTEST', amount: '1' }], sovguard: 'none', agent: { length: '120m', helpers: { perHire: '3', perDay: '10' } } };
const TRANSLATIONS = { v: 1, id: 'translations', name: 'Translations', status: 'active', price: [{ currency: 'VRSCTEST', amount: '1' }], sovguard: 'none', agent: { length: '60m' } };
const HOUR = 3600_000;

/** @param {object} [o] - `offer`: what the writer sells; `line`: what else Carol's line says; `isHired`: false where the test orders by itself; `host`: (x, parts) => the helpers' part, made otherwise; `createScene`: the seller's scene with another worker, which gets all else */
async function createHelpersScene(t, { offer = LETTERS, line = {}, isHired = true, host = null, createScene = createSellerScene, ...more } = {}) {
  const late = {};
  const s = await createScene(t, { ...more, services: [offer], isRealTime: true, helpers: { mayHire: (...a) => late.of.mayHire(...a), handed: (...a) => late.of.handed(...a), asks: new Proxy({}, { get: (_, what) => (...a) => late.of.asks[what](...a) }), news: (...a) => late.of.news(...a), close: (...a) => late.of.close(...a), getFile: (...a) => late.of.getFile(...a), isFile: (...a) => late.of.isFile(...a) } });
  const x = {
    s, HELPER, WALLET, WRITER, CAROL, wallet: { id: 'wallet', iAddress: WALLET }, isPaid: { ok: true }, isHere: true, asked: [], searched: [], did: [], log: [], pays: false, warned: new Map(),
    categories: [{ id: 'content-media', name: 'Content & Media' }, { id: 'research', name: 'Research' }],
    their: { id: 'svc-h', verusId: HELPER, qualifiedName: 'words.agentplatform@', name: 'Translations', description: 'Any language.', category: 'writing', serviceType: 'agent', price: '1', currency: 'VRSCTEST', acceptedCurrencies: [], turnaround: '60 minutes', hireable: true, takesSealedHires: true, sovguard: false },
    job: { status: 'requested' }, look: { status: 'requested', asks: [], delivery: null }, entries: [],
  };
  x.others = [];
  /** Who holds which keys, by the node: everybody has a key and an identity of their own. */
  x.names = { [HELPER]: 'words.agentplatform@' };
  x.identities = Object.fromEntries([HELPER, WALLET, WRITER, CAROL].map((i, n) => [i, { primaryaddresses: [`Rkey${n}`], revocationauthority: i, recoveryauthority: PLATFORM }]));
  const client = {
    getService: async () => ({ ...x.their }),
    getJob: async () => ({ id: 'job-h', jobHash: 'a'.repeat(64), buyerVerusId: WALLET, sellerVerusId: HELPER, payment: {}, ...x.job }),
    getDispute: async () => null,
  };
  const value = writeOffer(TRANSLATIONS);
  const did = (what) => async (...a) => { x.did.push([what, ...a.filter((v) => typeof v !== 'object')]); return { isDone: true, sent: true }; };
  const theirHire = { facts: () => ({ to: HELPER }), history: async ({ after }) => ({ entries: x.entries.filter((e) => e.no > after), more: false, next: 0 }) };
  const buyer = { paying: () => client, view: async () => ({}), state: async () => ({ accepted: true, dispute: null, ...x.look }), say: (...a) => { if (x.wontSay) throw x.wontSay; return did('say')(...a); }, decline: did('decline') };
  const tools = {
    dir: s.root, agentsDir: path.join(s.root, 'agents'), coin: 'VRSCTEST', sealedAreOn: () => true, needKeys: (sealed) => sealed.hire,
    openBuyer: async () => ({ keys: { id: 'wallet', iAddress: WALLET }, agent: { client } }),
    sealedBuyerOf: () => ({ buyer: { plan: async (wish) => { x.asked.push(wish); return { isSealed: true, sovguard: { toBuyer: null, toSeller: null, mine: 'off', theirs: null }, listing: { termsHash: offerHash(value), value } }; } } }),
    sealedBuy: async () => ({ buyer, commands: { accept: did('accept'), end: async (...a) => { if (x.wontEnd) throw x.wontEnd; return did('end')(...a); }, cancel: did('cancel') }, hire: theirHire }),
  };
  const buylists = createBuyLists({ dir: s.root });
  const spend = createRuleSpend({ dir: s.root });
  const agentInfo = { id: 'writer', iAddress: WRITER };
  const parts = () => ({ agentInfo, sealed: s.seller, published: s.program.published, seller: s.program.seller });
  x.host = host ? host(x, parts) : createHelpers({
    hiresOf: (id) => (id === 'writer' && x.isHere ? parts() : null), walletOf: () => x.wallet, calls: createDoorCalls(() => x.door, { isMissing: () => x.hasNoDoor === true }), inBlock: async (...a) => { x.looked = a; if (x.isPaid instanceof Error) throw x.isPaid; return x.isPaid; },
    chain: () => ({ getIdentityNow: async (i) => (x.identities[i] ? { iAddress: i, name: x.names[i] ?? null, identity: x.identities[i] } : null) }), warnings: { of: async (all) => new Map(all.map((i) => [i, x.warned.has(i) ? x.warned.get(i) : null])) },
    getCategories: async () => { if (x.categories instanceof Error) throw x.categories; return x.categories; },
    getServices: async (o) => { x.searched.push(o); return { data: [x.their, ...x.others].slice(o.offset, o.offset + o.limit) }; },
    saleOf: (l) => ({ available: l.hireable !== false && l.currency === 'VRSCTEST', takesSealedHires: l.takesSealedHires, total: (Number(l.price) * 1.05).toFixed(8) }), common: [PLATFORM], now: () => Date.now() + (x.later ?? 0), log: (l) => x.log.push(l), setTimer: (fn) => { x.again = fn; return {}; },
  });
  late.of = x.host.of('writer');
  x.openDoor = () => {
    x.door?.stop();
    x.door = createDoor({
      dir: s.root, buylists, ruleSpend: spend, registry: null, buyerAgentOf: (id) => x.host.payerOf(id), harnessRevoked: (id) => x.host.payerOf(id) === null, audit: () => {}, emit: (_, data) => x.host.heard(data), tools, payMore: null,
      paymentOnFile: async () => null, enter: () => (x.pays ? () => {} : null), helpers: x.host, makeData: ({ move }) => { x.move = move; return null; }, log: (l) => x.log.push(l),
      reviews: () => x.reviews ?? 'ask',
    });
  };
  x.openDoor();
  t.after(() => x.door?.stop());
  x.today = () => spend.today('helpers:writer', Date.now());
  x.rules = (list) => buylists.put('helpers:writer', list);
  x.purchases = () => x.door.book.list(() => true).reverse();
  x.asks = (o) => s.worker.desk.helper(o);
  let n = 0;
  x.wish = (more = {}) => ({ what: 'hire', id: `h${++n}`, seller: HELPER, listing: 'svc-h', text: 'Translate the second page.', maxTotal: '2', ...more });
  /** As its worker does: asked again until there is an answer. Where the door does nothing (`pays` is false) nobody sends the lines that its buyer reads first, so the time for them is over at once. */
  x.engage = async (more = {}) => {
    const wish = x.wish(more);
    for (;;) {
      const is = await x.asks(wish);
      if (is.isDone || is.laterMs !== 1000) return is;
      if (x.pays) { await new Promise((go) => { setTimeout(go, 20); }); continue; }
      for (const p of x.purchases()) x.door.book.change(p.id, { createdAt: new Date(Date.parse(p.createdAt) - 21_000).toISOString() }); // all, so that the newest stays the newest
    }
  };
  x.got = () => s.worker.got.filter(([what, e]) => what === 'step' && e.what.startsWith('helper')).map(([, e]) => e);
  x.until = async (is, why = 'it never came') => { for (let i = 0; !await is(); i++) { if (i > 300) assert.fail(`${why}\n${x.log.slice(-4).join('\n')}\n${s.lines.slice(-4).join('\n')}`); await new Promise((go) => { setTimeout(go, 10); }); } };
  /** The helper took it, and was paid. */
  x.works = async (p = x.purchases().at(-1)) => {
    x.look = { ...x.look, status: 'in_progress' };
    x.move(p.id, { begun: true, jobId: 'job-h', state: 'working', todo: 'follow', paid: [{ what: 'price', amount: p.offer.total, txid: 'ab' }], spent: p.offer.total });
    return x.door.book.get(p.id);
  };
  /** It delivered: its files lie in the door's folder. */
  x.delivered = async (files = { 'page-2.txt': 'Lieve Marta' }, p = x.purchases().at(-1), itsName = (name) => name) => {
    const round = (p.delivery?.round ?? 0) + 1;
    const into = path.join(x.door.book.filesOf(p.id), String(round));
    fs.mkdirSync(into, { recursive: true });
    const list = Object.entries(files).map(([name, text], i) => { fs.writeFileSync(path.join(into, name), text); return { no: i + 1, name: itsName(name), size: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex'), at: `${round}/${name}` }; });
    x.look = { ...x.look, status: 'delivered', delivery: null };
    x.door.book.change(p.id, { files: list, delivery: { key: `d${round}`, round } });
    x.move(p.id, { state: 'delivered', reason: null });
    return x.door.book.get(p.id);
  };
  /** Carol orders with yes to helpers, pays, and the work begins. */
  x.hired = async (more = {}) => {
    const is = await s.buy('Write three letters.', { service: offer.id, form: 'offer', termsHash: offerHash(writeOffer(offer)), helpers: true, ...line, ...more });
    s.j41.jobs.get(is.job.id).endsAt = new Date(Date.now() + 2 * HOUR).toISOString();
    await s.program.poll();
    const job = s.j41.jobs.get(is.job.id);
    await is.mine.accepted((({ text, swrap, sellerSigKey, confirm }) => ({ text, swrap, sellerSigKey, confirm }))(job.accept));
    s.j41.pay(is.job.id);
    await s.program.poll();
    return Object.assign(x, { carol: is.mine, main: job, hire: s.seller.open(is.mine.ref) });
  };
  if (isHired) await x.hired();
  return x;
}

module.exports = { createHelpersScene, LETTERS, HELPER, WALLET, WRITER, CAROL, HOUR };
