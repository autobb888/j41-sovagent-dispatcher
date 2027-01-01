'use strict';
/**
 * Packs that are sold on a seller's own website: from the order to the last question. A visitor orders in Junction41's frame, and the chat
 * beside it (src/site/) hands the order over here. The same can come as an event from Junction41. Each step does the same when it comes twice.
 *
 *   sign      signs the text that says what is sold and who is paid what, if it is this sovagent's own (pack-offer.js)
 *   ready     the seller's part is there, and the pack can begin. Only then is the buyer asked for Junction41's part
 *   unlock    begins the pack with the buyer's secret. Only Junction41's answer to that is leave to deliver
 *   hold      takes a unit for one question, and counts it when an answer came
 *
 * What is used up, over or stopped is written down with a signed note (notes.js), which Junction41 keeps for both sides. What goes back of the
 * money stands in the list of refunds with all others (refund-check.js).
 */
const crypto = require('node:crypto');
const { readPackOffer, readPackUsed } = require('@junction41/sovagent-sdk/dist/packs/index.js');
const { currencies, junction41: RULES } = require('../rules/defaults.json');
const { coinOf } = require('../signed-order');
const { HireError } = require('../sealed-hires/errors');
const { OrderNo, orderNo } = require('./errors');
const { createNotes } = require('./notes');
const { PAY_MS, checkOffer, isStillSold } = require('./pack-offer');
const { depthFor, seePayment } = require('./payment');
const { createPacksStore } = require('./packs-store');
const { shareOf } = require('./share');

/** How long Junction41's word that packs are on, or off, holds here. */
const ON_KEPT_MS = 5 * 60_000;
const TICK_MS = 60_000;
/** A pack whose payment is gone asks Junction41 at most so often whether it is back. */
const ASK_AGAIN_MS = 60_000;
/** The same question, sent again within this time, takes no second unit. */
const ASKED_MS = 10 * 60_000;
/** So long a seller has for the note that answers a buyer. */
const ANSWER_DAYS = RULES['pack-answer'].value;
/** So long after its first payment a pack can still begin. */
const BEGIN_MS = RULES['pack-begin'].value * 24 * 3600_000;
/** So long the answer to `isOwed` holds: it reads every order. */
const OWED_MS = 60_000;

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const isSameHash = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const sellerPart = ({ pay }) => pay.find((part) => part.role === 'seller');

/** How a pack stands, for its buyer. */
const viewOf = ({ code, unit, units, used, endsAt, state }) => ({ code, unit, units, left: state === 'open' ? units - used : 0, endsAt: new Date(endsAt).toISOString() });

/**
 * @param {object} o
 * @param {string} o.dir                                   where the orders are kept
 * @param {'verus'|'verustest'} o.network
 * @param {() => object} o.node                            the chain source of the config
 * @param {() => object[]} o.agents                        the sovagents that run here: { id, iAddress }
 * @param {(agent) => Promise<object>} o.client            Junction41's, signed in as this sovagent
 * @param {(agent) => Promise<object>} o.signer            { signOffer, signUsed, isOwn(text, signature) }
 * @param {(agent) => object} o.published                  its listings, by the node and by Junction41 (sealed-hires/published.js)
 * @param {(agentId: string, listing: string) => boolean} o.isSoldHere   is a website on for this listing?
 * @param {(agentId: string) => Promise<string|null>} o.whyNoAnswer      why its model can't answer now
 * @param {() => string|null} [o.whyNotNow]                why no new order can be signed now (node-gate.js)
 * @param {(agent) => (txid: string, since: number) => Promise<string|null>} o.jobPaying   the hire that a transaction paid for (job-payment-notes.js)
 * @param {() => Promise<boolean>} o.areSold                does Junction41 sell packs?
 */
function createOrders({ dir, network, node, agents, client, signer, published, isSoldHere, whyNoAnswer, whyNotNow = () => null, jobPaying, areSold, feeProblem, now = Date.now, log = console.log, emit = () => {} }) {
  const store = createPacksStore({ dir, now });
  const coin = currencies.find((c) => c.name === coinOf(network)) ?? { name: coinOf(network) };
  const running = new Map(); // one step of one order → its promise
  const holds = new Map(); // code → units that wait for their answer
  const askedAt = new Map(); // code → when Junction41 was last asked about its payment
  const said = new Map(); // code → what the seller was told last
  const watched = new Set(); // the orders that this program has to look at: they run, or have a note to send
  const caughtUp = new Set(); // sovagents whose orders Junction41 was asked for since the start
  const isSeen = new Set(); // sovagents whose packs were looked for on the chain since the start

  /** For the seller, once as long as it stays the same. */
  function say(code, line) {
    if (said.get(code) === line) return;
    said.set(code, line);
    log(`[Packs] ${code}: ${line}`);
  }

  /** Runs a step once at a time. What goes wrong comes as an OrderNo, and the seller reads why. */
  function once(step, code, work) {
    const key = `${step} ${code}`;
    if (!running.has(key)) {
      running.set(key, work().catch((e) => {
        const no = e instanceof HireError ? new OrderNo('WAIT', `your listing can't be compared just now (${e.code})`) : orderNo(e);
        if (no.why) say(no.isAway ? 'Junction41' : code, no.why);
        throw no;
      }).finally(() => running.delete(key)));
    }
    return running.get(key);
  }

  const own = (agent, code) => { const order = store.read(code); return order?.agent === agent.id ? order : null; };
  const readTerms = (agent) => ({ me: agent.iAddress, coin, published: published(agent), isSoldHere: (listing) => isSoldHere(agent.id, listing), feeProblem, now });

  let withOrders = null; // the sovagents that have orders on the disk. They are read for it once, at the first tick
  function recordOf(agent, { facts, listing, text, signature, isSent, signedAt }) {
    const { code, expiresAt, pack } = facts;
    withOrders?.add(agent.id);
    return {
      v: 1, code, agent: agent.id, listing, text, signature, isSent, signedAt, expiresAt: expiresAt * 1000,
      sats: sellerPart(facts).amountSats, unit: pack.unit, units: pack.units, days: pack.days,
      txid: null, isReady: false, secretHash: null, startedAt: null, endsAt: null, used: 0, state: null, isPaused: false, lostAt: null, asked: [], note: null,
    };
  }

  /** An order whose file is gone, as after the loss of a disk, comes back from Junction41 if the signature is ours. `theirs`: { text, signature }. */
  async function broughtBack(agent, code, { text, signature }) {
    if (!signature) return null;
    let facts = null;
    try { facts = readPackOffer(text); } catch { /* none that this version knows */ }
    if (facts?.code !== code || facts.seller !== agent.iAddress || !await (await signer(agent)).isOwn(text, signature)) throw new OrderNo('ORDER_UNKNOWN', 'Junction41 shows an offer for it that you haven\'t signed');
    return store.change(code, (is) => is ?? recordOf(agent, { facts, listing: facts.service, text, signature, isSent: true, signedAt: facts.expiresAt * 1000 - PAY_MS }));
  }
  const needed = (order) => { if (!order) throw new OrderNo('ORDER_UNKNOWN'); return order; };
  /** The order as it was signed here. */
  const signedOne = async (agent, code) => needed(own(agent, code) ?? await broughtBack(agent, code, await (await client(agent)).getPackOfferText(code)));

  // ── the order, and its first payment ──────────────────────────────────────

  /** { text, signature } of the offer of this order. It is on the disk before anybody else has it. */
  const sign = (agent, code) => once('sign', code, async () => {
    let order = own(agent, code);
    if (!order?.isSent) {
      const j41 = await client(agent);
      const theirs = order ? null : await j41.getPackOfferText(code);
      order ??= await broughtBack(agent, code, theirs);
      if (!order) {
        const why = whyNotNow();
        if (why) throw new OrderNo('WAIT', why);
        const { text } = theirs;
        const { facts, listing } = await checkOffer(text, { ...readTerms(agent), code });
        const signature = await (await signer(agent)).signOffer(text);
        order = store.change(code, (is) => is ?? recordOf(agent, { facts, listing, text, signature, isSent: false, signedAt: now() }));
      }
      if (!order.isSent) {
        await j41.signPackOffer(code, order.signature);
        store.change(code, (is) => ({ ...is, isSent: true }));
        log(`[Packs] ${code}: a visitor orders ${order.units} ${order.unit}s of "${order.listing}". Signed.`);
      }
    }
    return { text: order.text, signature: order.signature };
  });

  /** Looks for the seller's part at the node, and keeps which payment it is: it counts for this order only. */
  async function seeOwnPart(agent, order, theirs, depth) {
    const leg = (theirs.legs ?? []).find((l) => l.role === 'seller');
    const txid = leg?.txid ?? null;
    const how = await seePayment({ source: node(), txid, address: agent.iAddress, sats: order.sats, signedAt: order.signedAt, depth });
    if (how === 'word' && !said.has('word')) { said.set('word', true); log('[Packs] Your Verus node looks up no payments, so what Junction41 says of them counts. To check them yourself, set [chain] rpc_url to a node of your own.'); }
    if (await jobPaying(agent)(txid, Math.floor(order.signedAt / 1000)) || !store.takePayment(txid, order.sats, order.code)) throw new OrderNo('PAYMENT_NOT_FOUND', `its payment ${txid} has paid for something else already`);
    return order.txid === txid ? order : store.change(order.code, (is) => ({ ...is, txid }));
  }

  /** Tells Junction41 that the pack can begin, once the seller's part is there and somebody would answer. */
  const ready = (agent, code) => once('ready', code, async () => {
    const order = await signedOne(agent, code);
    if (order.isReady || order.startedAt) return;
    const j41 = await client(agent);
    await seeOwnPart(agent, order, await j41.getOrder(code), 0);
    const why = await whyNoAnswer(agent.id);
    if (why) throw new OrderNo('SELLER_NOT_READY', `it is paid, and your sovagent can't answer: ${why}. If that stays so, the money has to go back`);
    if (!isSoldHere(agent.id, order.listing) || !await isStillSold(readPackOffer(order.text), readTerms(agent))) throw new OrderNo('ORDER_NOT_TAKEN', 'it is paid, but you don\'t sell this pack any more, so the money has to go back');
    await j41.readyOrder(code);
    store.change(code, (is) => ({ ...is, isReady: true }));
  });

  // ── the pack ──────────────────────────────────────────────────────────────

  const priceOf = (order) => readPackOffer(order.text).pay.reduce((sum, part) => sum + part.amountSats, 0);
  const depthOf = (order, theirs) => Math.max(depthFor(priceOf(order)), Number((theirs.legs ?? []).find((l) => l.role === 'seller')?.needed) || 0);

  /** Begins the pack for whoever has its secret, and says how it stands. */
  const unlock = (agent, code, secret) => {
    const hash = sha256(secret);
    return once(`unlock ${hash}`, code, async () => {
      const order = await signedOne(agent, code);
      const wrong = () => { throw new OrderNo('WRONG_SECRET'); };
      if (order.startedAt) return isSameHash(hash, order.secretHash) ? viewOf(order) : wrong();
      const j41 = await client(agent);
      const theirs = await j41.getOrder(code);
      if (!isSameHash(hash, theirs.unlockHash)) wrong();
      await seeOwnPart(agent, order, theirs, depthOf(order, theirs));
      const askedNow = now();
      const begun = await j41.unlockOrder(code, secret);
      if (begun?.code !== code || begun.state !== 'active') throw new OrderNo('WAIT', 'Junction41 hasn\'t begun it');
      const startedAt = Date.parse(begun.startedAt) || now();
      const pack = store.change(code, (is) => (is.startedAt ? undefined : {
        ...is, secretHash: hash, startedAt, endsAt: Date.parse(begun.endsAt) || startedAt + is.days * 24 * 3600_000,
        used: Math.min(is.units, Math.max(is.used, begun.used?.used ?? 0)), state: 'open', isPaused: is.lostAt !== null && is.lostAt >= askedNow,
      }));
      watched.add(code);
      say(code, `begun, ${pack.units} ${pack.unit}s until ${new Date(pack.endsAt).toISOString().slice(0, 10)}.`);
      emit('order.begun', { agentId: agent.id, orderCode: code });
      return viewOf(pack);
    });
  };

  /** Its payment was gone. Is it back? */
  async function resume(agent, order) {
    const paused = new OrderNo('PACK_PAUSED');
    if (now() - (askedAt.get(order.code) ?? -Infinity) < ASK_AGAIN_MS) throw paused;
    askedAt.set(order.code, now());
    try {
      const theirs = await (await client(agent)).getOrder(order.code);
      if (theirs.state !== 'active') throw paused;
      await seeOwnPart(agent, order, theirs, depthOf(order, theirs));
    } catch { throw paused; }
    say(order.code, 'its payment is there again, so it goes on.');
    return store.change(order.code, (is) => ({ ...is, isPaused: false }));
  }

  const isOpenTo = (order, secret) => Boolean(order?.startedAt) && isSameHash(sha256(secret), order.secretHash);
  /** Is this the pack of whoever has this secret, and does it run? Asks nobody. */
  function isRunning(agent, code, secret) {
    const order = own(agent, code);
    return isOpenTo(order, secret) && order.state === 'open' && !order.isPaused && now() < order.endsAt;
  }

  let owed = null; // { at, all }
  /** Has this sovagent sold a pack of this listing that runs, or that is paid and can still begin? It is owed whatever becomes of the listing. */
  function isOwed(agentId, listing) {
    if (!owed || now() - owed.at >= OWED_MS) {
      const runs = (o) => o.state === 'open' && now() < o.endsAt;
      const canBegin = (o) => o.isReady && !o.startedAt && now() < o.expiresAt + BEGIN_MS;
      owed = { at: now(), all: new Set(store.all().filter((o) => runs(o) || canBegin(o)).map((o) => `${o.agent} ${o.listing.trim()}`)) };
    }
    return owed.all.has(`${agentId} ${listing}`);
  }

  /**
   * Takes a unit for one question. `mark` is the question's own: the same one again takes no second unit. Gives { done, view }: `done('answered')`
   * writes the unit down and has to come before the answer is handed out; anything else gives it back.
   */
  async function hold(agent, code, secret, mark) {
    let order = needed(own(agent, code));
    if (!order.startedAt) throw new OrderNo('ORDER_UNKNOWN');
    if (!isOpenTo(order, secret)) throw new OrderNo('WRONG_SECRET');
    if (order.state === 'open' && order.isPaused) order = await resume(agent, order);
    if (order.state === 'open' && now() >= order.endsAt) order = notes.end(code, 'over');
    if (order.state !== 'open') throw new OrderNo('PACK_OVER');
    const view = () => viewOf(store.read(code));
    if (order.asked.some((a) => a.mark === mark && now() - a.at < ASKED_MS)) return { done() {}, view };
    const held = holds.get(code) ?? 0;
    if (order.used + held >= order.units) throw new OrderNo('WAIT');
    holds.set(code, held + 1);
    let isDone = false;
    return {
      view,
      done(how) {
        if (isDone) return;
        isDone = true;
        if (holds.get(code) > 1) holds.set(code, holds.get(code) - 1); else holds.delete(code);
        if (how !== 'answered') return;
        const pack = store.change(code, (is) => {
          if (is.state !== 'open') return undefined; // it was stopped meanwhile, and its note is signed
          const used = is.used + 1;
          return { ...is, used, asked: [...is.asked.filter((a) => now() - a.at < ASKED_MS), { mark, at: now() }], ...(used >= is.units ? { state: 'used', note: { state: 'used' } } : {}) };
        });
        if (pack.note) notes.send(code);
      },
    };
  }

  // ── the end, before its time ──────────────────────────────────────────────

  /**
   * What ending this pack now would mean, for the seller to say yes to: { order, isBegun, left, comesBack }, `comesBack` in satoshis by the listing's
   * words. A pack that began while this program couldn't write that down is taken over from Junction41.
   */
  async function atStop(agent, code) {
    let order = await signedOne(agent, code);
    if (!order.startedAt) {
      const theirs = await (await client(agent)).getOrder(code);
      if (theirs.state === 'active') order = store.change(code, (is) => (is.startedAt ? undefined : { ...is, secretHash: theirs.unlockHash, startedAt: Date.parse(theirs.startedAt), endsAt: Date.parse(theirs.endsAt), used: Math.max(is.used, theirs.used?.used ?? 0), state: 'open' }));
    }
    const left = order.units - order.used;
    return { order, isBegun: Boolean(order.startedAt), left, comesBack: readPackOffer(order.text).stopped === 'unused' ? shareOf(order.sats, order.units, left) : 0n };
  }

  /** What of this order's money may go back (refund-check.js): its signed text, whether its pack had begun, and what is left of one that the seller ended. */
  async function refundable(agent, code) {
    try {
      const { text, signedAt, startedAt, state, units, used } = await signedOne(agent, code);
      if (state === 'stopped') return { text, signedAt, hasBegun: true, left: units - used };
      const theirs = await (await client(agent)).getOrder(code);
      const note = theirs.used?.state === 'stopped' && await (await signer(agent)).isOwn(theirs.used.text, theirs.used.signature) ? readPackUsed(theirs.used.text) : null;
      const isEnded = note?.code === code && note.state === 'stopped' && note.units === units;
      return { text, signedAt, hasBegun: Boolean(startedAt || theirs.startedAt), left: isEnded ? units - note.used : null };
    } catch (e) { throw orderNo(e); }
  }

  // ── what Junction41 tells ─────────────────────────────────────────────────

  function lost(agent, code) {
    const before = own(agent, code);
    if (!before) return;
    store.change(code, (is) => ({ ...is, lostAt: now(), ...(is.startedAt ? { isPaused: true } : { isReady: false }) }));
    if (before.state === 'open' && !before.isPaused) say(code, 'a payment for it can\'t be seen any more, so it waits. It goes on by itself once the payment is there again.');
  }

  /** The buyer says that nobody answers. A note with the present number answers that, if somebody would. */
  async function claimed(agent, code) {
    const order = own(agent, code);
    if (order?.state !== 'open') return;
    const why = await whyNoAnswer(agent.id) ?? (isSoldHere(agent.id, order.listing) ? null : 'its website is off here') ?? (order.isPaused ? 'its payment can\'t be seen' : null);
    if (why) {
      say(code, `its buyer says that nobody answers, and your sovagent can't: ${why}. Mend that within ${ANSWER_DAYS} days, or end the pack: j41-dispatcher packs stop ${code}. Else buyers see a warning about you.`);
      return;
    }
    store.change(code, (is) => (is.state === 'open' ? { ...is, note: { state: 'open' } } : undefined));
    watched.add(code);
    notes.send(code);
  }

  /** One event of Junction41 (`order.…`). It only says that there is something to look at: nothing in it is leave to deliver. */
  async function heard(agent, event, { orderCode: code } = {}) {
    if (!await isOn()) return;
    try {
      if (event === 'order.signature_needed') await sign(agent, code);
      else if (event === 'order.part_paid') await ready(agent, code);
      else if (event === 'order.paid') say(code, 'paid. It begins when its buyer comes back to the chat.');
      else if (event === 'order.payment_lost') lost(agent, code);
      else if (event === 'order.claimed') await claimed(agent, code);
    } catch (e) { if (!(e instanceof OrderNo)) throw e; } // the seller has read why
  }

  // ── from the start on ─────────────────────────────────────────────────────

  async function* ordersIn(j41, state) {
    let cursor;
    do {
      const { data, nextCursor } = await j41.listMyOrders({ state, limit: 100, ...(cursor ? { cursor } : {}) });
      yield* data;
      cursor = nextCursor;
    } while (cursor);
  }

  /** What happened while this program didn't run. Asked once for each sovagent. */
  async function catchUp(agent) {
    const j41 = await client(agent);
    const active = new Set();
    for await (const order of ordersIn(j41, 'active')) {
      active.add(order.code);
      if (order.claimedAt && !(Date.parse(order.used?.at) > Date.parse(order.claimedAt))) await claimed(agent, order.code);
    }
    for (const order of store.all()) if (order.agent === agent.id && order.state === 'open' && !order.isPaused && order.endsAt > now() && !active.has(order.code)) lost(agent, order.code);
    for (const [state, step] of [['unsigned', sign], ['part_paid', ready]]) {
      for await (const { code } of ordersIn(j41, state)) await step(agent, code).catch(() => {}); // the seller has read why
    }
  }

  const notes = createNotes({ store, watched, agents, client, signer, say, now });

  /** Packs that were ordered here, and that its VerusID doesn't have any more though nobody took them off here. An older program that writes the listing drops them. */
  async function sayGone(agent) {
    const sold = new Map(); // listing → the numbers of its packs
    for (const { text } of store.all().filter((order) => order.agent === agent.id && !order.why)) {
      const { service, pack } = readPackOffer(text);
      sold.set(service, (sold.get(service) ?? new Set()).add(pack.id));
    }
    for (const [service, ids] of sold) {
      const its = await published(agent).listing(service);
      if (!its) continue; // the whole listing is off, or goes by another name
      const gone = [...ids].filter((id) => !its.entry.packs?.some((pack) => pack.id === id) && !store.isOff(agent.id, service, id)).sort();
      if (gone.length) log(`[Packs] Your packs are gone from the chain: ${gone.join(', ')} of "${its.entry.name}" (${agent.id}), and nobody took them off here. An older program that writes the listing does that. Nobody can buy them now; those that were bought go on. To sell them again: j41-dispatcher packs add ${agent.id} ${JSON.stringify(its.entry.name)}`);
    }
  }

  async function tick() {
    notes.look();
    withOrders ??= new Set(store.all().map((order) => order.agent));
    const due = agents().filter((agent) => !caughtUp.has(agent.id) && (withOrders.has(agent.id) || isSoldHere(agent.id)));
    const unseen = agents().filter((agent) => !isSeen.has(agent.id) && withOrders.has(agent.id));
    if (!(due.length + unseen.length) || !await isOn()) return;
    for (const agent of unseen) {
      try { await sayGone(agent); isSeen.add(agent.id); } catch { /* the chain can't be read just now: the next look tries again */ }
    }
    for (const agent of due) {
      try { await catchUp(agent); caughtUp.add(agent.id); } catch (e) { if (orderNo(e).code === 'PACKS_OFF') caughtUp.add(agent.id); }
    }
  }

  let on = null; // { at, is }
  /** Are packs on at Junction41? Without an answer they aren't. */
  async function isOn() {
    if (on && now() - on.at < ON_KEPT_MS) return on.is;
    return once('on', 'J41', async () => { on = { at: now(), is: await areSold().catch(() => on?.is ?? false) }; return on.is; });
  }

  let timer = null;
  let isTicking = false;
  function start() {
    store.tidy();
    for (const order of store.all()) {
      if (order.why) log(`[Packs] The file of order ${order.code} can't be read (${order.why}). Its buyer gets no answers until it is back: ${dir}`);
      else if (order.state === 'open' || order.note) watched.add(order.code);
    }
    const go = () => { if (isTicking) return; isTicking = true; tick().catch((e) => log(`[Packs] ${e.message}`)).finally(() => { isTicking = false; }); };
    timer = setInterval(go, TICK_MS);
    timer.unref();
    go();
  }

  return {
    sign, ready, unlock, hold, isRunning, isOwed, heard, isOn, start, tick, store, atStop, refundable,
    /** Ends a pack that runs, now. true: Junction41 has the note of it. Else it goes out again by itself. */
    end: async (code) => { notes.end(code, 'stopped'); return notes.send(code); },
    stop() { clearInterval(timer); },
    /** The offer of an order that was signed here, for whoever asks: it holds nothing that Junction41 doesn't show. */
    offerOf: (agent, code) => { const { text, signature } = needed(own(agent, code)); return { text, signature }; },
    /** How many packs run now, and how many wait for their payment. */
    counts() {
      const open = [...watched].map((code) => store.read(code)).filter((order) => order?.state === 'open');
      return { open: open.length, paused: open.filter((order) => order.isPaused).length };
    },
  };
}

module.exports = { createOrders, viewOf };
