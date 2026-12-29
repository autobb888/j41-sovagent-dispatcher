'use strict';
/**
 * A seller of packs: Junction41's side of the orders (as src/orders of the backend does it), the Verus node with its payments, and the
 * seller's listing on both. Every signature is checked with the seller's key.
 *
 *   const w = packWorld(t)
 *   w.j41.order({ pack, …})       a visitor orders; gives { code, secret }
 *   w.pay(code, role)             that part is paid: `w.node.txs` has it, and Junction41 sees it
 *   w.orders                      src/orders over all of this
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildPackOffer, buildPackUsed, packNameHash, readPacks } = require('@junction41/sovagent-sdk/dist/packs/index.js');
const { offerHash, writeOffer } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { listingTermsHash } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { createOrders } = require('../../src/orders');
const { TESTNET_FEE_ADDRESS } = require('../../src/platform-fee');
const { createPackSigner } = require('../../src/sign-broker');
const { keyOf } = require('./key-of');
const { testKey } = require('./real-identity');
const { checkSignedBy } = require('./signed-by');
const { SELLER } = require('./signed-hire');

const COIN = { name: 'VRSCTEST', also: ['VRSC'] };
const LISTING = 'Questions about apples';
const PACK = { id: 'p1', name: '50 questions', unit: 'question', units: 50, days: 30, price: { currency: 'VRSCTEST', amount: '1.5' } };
const ENTRY = { name: LISTING, description: 'All about apples.', serviceType: 'agent', status: 'active', pricing: [{ currency: 'VRSCTEST', amount: 1 }], packs: [PACK] };
const DAY = 24 * 3600_000;
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const no = (code, statusCode = 409) => Object.assign(new Error(code), { code, statusCode });
const iso = (ms) => (ms === null ? null : new Date(ms).toISOString());
/** An output that one VerusID alone can spend. */
const outputTo = (address, sats) => ({ value: sats / 1e8, valueSat: sats, scriptPubKey: { addresses: [address], hex: `050403000000cc1b04030001011504${'ab'.repeat(20)}75` } });

function packWorld(t, { more = [], entry = ENTRY, offer = null, refundHours = 72, stopped = 'nothing', over = {}, signer: signerOver, client: clientOver } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'packs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = testKey();
  const agent = { id: 'agent-1', iAddress: SELLER };
  const at = { now: Date.parse('2026-12-26T12:00:00Z') };
  const w = { dir, key, agent, at, seller: SELLER, isOn: true, isSold: true, whyNoAnswer: null, whyNotNow: null, jobs: new Map(), said: [], calls: [], signed: [], listing: null };

  /** What the chain has now: an entry of `agent.services`, or an offer. */
  w.publish = (its, isOffer = false) => {
    w.listing = isOffer
      ? { form: 'offer', termsHash: offerHash(writeOffer(its)), value: writeOffer(its), entry: { offerId: its.id, name: its.name, serviceType: 'agent', packs: its.packs }, service: its.id }
      : its && { form: 'entry', termsHash: listingTermsHash(its), value: JSON.stringify(its), entry: its, service: its.name };
  };
  w.publish(offer ?? entry, Boolean(offer));
  const published = {
    listing: async (name, { termsHash } = {}) => {
      if (w.unread) throw w.unread;
      return w.listing && w.listing.service === name && (!termsHash || termsHash === w.listing.termsHash) ? { ...w.listing, payTo: [SELLER] } : null;
    },
  };

  // ── the node ──────────────────────────────────────────────────────────────
  w.node = {
    txs: new Map(), state: 'configured', error: null,
    describe: () => ({ state: w.node.state }),
    getTransaction: async (txid) => { w.calls.push(['getTransaction', txid]); if (w.node.error) throw w.node.error; return w.node.txs.get(txid) ?? null; },
  };

  // ── Junction41 ────────────────────────────────────────────────────────────
  const orders = new Map();
  const partsOf = (o) => o.facts.pay;
  const get = (code) => orders.get(code) ?? (() => { throw no('ORDER_NOT_FOUND', 404); })();
  const isOver = (o) => ['finished', 'expired', 'refund_owed', 'refunded'].includes(o.state);
  function view(o) {
    const tip = (txid) => w.node.txs.get(txid)?.confirmations ?? 0;
    return {
      code: o.code, state: o.state, pack: { ...PACK, id: o.facts.pack.id, units: o.facts.pack.units }, unlockHash: sha256(o.secret), readyAt: iso(o.readyAt), startedAt: iso(o.startedAt), endsAt: iso(o.endsAt),
      claimedAt: iso(o.claimedAt), used: o.used,
      legs: o.signature ? partsOf(o).map((p, i) => ({ seq: i + 1, role: p.role, address: p.address, amount: (p.amountSats / 1e8).toFixed(8), txid: o.paid[p.role] ?? null, needed: o.needed, confirmations: o.paid[p.role] ? tip(o.paid[p.role]) : null })) : [],
    };
  }
  let n = 0;
  w.j41 = {
    orders, view: (code) => view(get(code)),
    /** `facts`: what this order says that isn't as it should be. */
    order({ packId = 'p1', facts = {}, text = null } = {}) {
      const { packs } = readPacks(w.listing.entry, COIN);
      const pack = packs.find((p) => p.id === packId);
      const code = `J41-${String(++n).padStart(8, '0')}`;
      const fee = Math.round(pack.priceSats * 0.05) - n; // each order has an amount of its own
      const its = {
        code, seller: SELLER, form: w.listing.form, service: w.listing.service, termsHash: w.listing.termsHash,
        pack: { id: pack.id, unit: pack.unit, units: pack.units, days: pack.days, nameHash: packNameHash(pack.name) },
        pay: [{ role: 'seller', amountSats: pack.priceSats - fee, address: SELLER }, { role: 'platform', amountSats: fee, address: TESTNET_FEE_ADDRESS }],
        currency: 'VRSCTEST', host: null, refundHours, stopped, expiresAt: Math.floor((at.now + 7 * DAY) / 1000), ...facts,
      };
      const secret = crypto.randomBytes(32).toString('base64url');
      orders.set(code, { code, secret, facts: its, text: text ?? buildPackOffer(its), signature: null, state: 'unsigned', paid: {}, needed: 0, readyAt: null, startedAt: null, endsAt: null, claimedAt: null, used: null });
      return { code, secret };
    },
  };
  /** That part is in a transaction. `more`: what the node says of it. */
  w.pay = (code, role = 'seller', { sats, more = {}, isSeen = true } = {}) => {
    const o = get(code);
    const part = partsOf(o).find((p) => p.role === role);
    const txid = crypto.randomBytes(32).toString('hex');
    w.node.txs.set(txid, { txid, vout: [outputTo(part.address, sats ?? part.amountSats), outputTo('RWfwnMvcP2MjhgT2zWyuVDJuHsF1GzDYVN', 777)], confirmations: 0, ...more });
    if (isSeen) { o.paid[role] = txid; o.state = partsOf(o).every((p) => o.paid[p.role]) ? (o.startedAt ? 'active' : 'paid') : 'part_paid'; }
    return txid;
  };
  w.lose = (code, role = 'seller') => { const o = get(code); w.node.txs.delete(o.paid[role]); delete o.paid[role]; o.state = Object.keys(o.paid).length ? 'part_paid' : 'open'; };

  const client = {
    async getPackOfferText(code) { const o = get(code); return { code, text: o.text, signature: o.signature }; },
    async signPackOffer(code, signature) {
      const o = get(code);
      if (!checkSignedBy({ by: SELLER, address: key.address, text: o.text, signature })) throw no('INVALID_SIGNATURE', 401);
      if (o.signature) return view(o);
      if (o.state !== 'unsigned') throw no('ORDER_OVER');
      Object.assign(o, { signature, state: 'open' });
      return view(o);
    },
    async getOrder(code) { return view(get(code)); },
    async readyOrder(code) {
      const o = get(code);
      if (isOver(o)) throw no('ORDER_OVER');
      if (!o.paid.seller) throw no('ORDER_NOT_PAID');
      o.readyAt ??= at.now;
      return view(o);
    },
    async unlockOrder(code, secret) {
      const o = get(code);
      if (secret !== o.secret) throw no('WRONG_SECRET', 403);
      if (o.state === 'active') return view(o);
      if (isOver(o)) throw no('ORDER_OVER');
      if (o.state !== 'paid') throw no('ORDER_NOT_PAID');
      Object.assign(o, { state: 'active', startedAt: at.now, endsAt: at.now + o.facts.pack.days * DAY });
      return view(o);
    },
    async getUsedText(code, { used, state }) {
      const o = get(code);
      const ts = Math.floor(at.now / 1000);
      if (!o.startedAt) throw no('ORDER_NOT_RUNNING');
      if (o.used && o.used.state !== 'open') throw no('ORDER_OVER');
      if (o.used && used < o.used.used) throw no('USED_BEFORE');
      if (state === 'over' && o.endsAt > at.now) throw no('NOT_OVER_YET');
      return { text: buildPackUsed({ code, units: o.facts.pack.units, used, state, ts }), ts };
    },
    async signUsed(code, { used, state, ts, signature }) {
      const o = get(code);
      const text = buildPackUsed({ code, units: o.facts.pack.units, used, state, ts });
      if (!checkSignedBy({ by: SELLER, address: key.address, text, signature })) throw no('INVALID_SIGNATURE', 401);
      o.used = { used, state, at: iso(at.now), text, signature };
      if (state !== 'open') o.state = 'finished';
      return view(o);
    },
    async listMyOrders({ state, cursor = '0', limit = 50 }) {
      const all = [...orders.values()].filter((o) => o.state === state);
      const from = Number(cursor);
      return { data: all.slice(from, from + limit).map(view), nextCursor: from + limit < all.length ? String(from + limit) : null };
    },
  };
  const counted = w.client = Object.fromEntries(Object.entries(client).map(([name, call]) => [name, async (...args) => {
    w.calls.push([name, ...args]);
    if (w.away) throw w.away;
    return (clientOver?.[name] ?? call)(...args);
  }]));

  // ── the program ───────────────────────────────────────────────────────────
  const packKey = keyOf({ wif: key.wif, iAddress: SELLER }, signerOver);
  const pack = createPackSigner({ key: packKey, seller: SELLER });
  const signer = {
    signOffer: async (text) => { w.signed.push(text); return pack.signOffer(text); },
    signUsed: async (text, offerText) => { w.signed.push(text); return pack.signUsed(text, offerText); },
    isOwn: async (text, signature) => checkSignedBy({ by: SELLER, address: key.address, text, signature }),
  };
  /** The program anew, over the files that are there. */
  w.boot = () => {
    w.orders?.stop();
    w.orders = createOrders({
      dir, network: 'verustest', node: () => w.node, agents: () => [agent, ...more], client: async () => counted, signer: async () => signer, published: () => published,
      isSoldHere: (_id, listing) => w.isSold && (listing === undefined || listing === LISTING), whyNoAnswer: async () => w.whyNoAnswer, whyNotNow: () => w.whyNotNow, jobPaying: () => (txid) => w.jobs.get(txid) ?? null,
      areSold: async () => w.isOn, feeProblem: (address) => (address === TESTNET_FEE_ADDRESS ? null : 'Junction41 names another address for its fee than this computer knows.'),
      now: () => at.now, log: (line) => w.said.push(line), ...over,
    });
    return w.orders;
  };
  w.boot();
  t.after(() => w.orders.stop());
  /** Everything up to a pack that runs. */
  w.begun = async (o = {}) => {
    const { code, secret } = w.j41.order(o);
    await w.orders.sign(agent, code);
    w.pay(code, 'seller');
    await w.orders.ready(agent, code);
    w.pay(code, 'platform');
    await w.orders.unlock(agent, code, secret);
    return { code, secret };
  };
  w.count = (name) => w.calls.filter(([n2]) => n2 === name).length;
  return w;
}

const isNo = (code) => (e) => e.name === 'OrderNo' && e.code === code;

module.exports = { packWorld, isNo, outputTo, ENTRY, LISTING, PACK, DAY };
