'use strict';
/**
 * Fix batch W3 (I1 d): may this access-contract refund be sent?
 *
 * Junction41 says which refunds a seller owes and how much, from the payments it has recorded. A payment it has wrong
 * (never made, somebody else's, counted twice) would make the seller return money it never received. So before a send
 * the Verus node that the seller's computer asks (the dispatcher's chain source) must show that money: a refund is held, with the reason, while it
 * asks for more than the node shows the contract received and the seller still holds for it. Only the owner's explicit word
 * for that one refund (`refunds approve <id> --pay-unconfirmed`) sends it anyway.
 *
 * What the seller still holds for a contract:
 *     every payment Junction41 credits to it, read from the node again now: DEPTH deep, to the contract's pay address,
 *     made by its buyer and after it was accepted, and named by no other contract, by no refund of anything else and by
 *     no job this dispatcher has read and that has it on record (job-payment-notes.js);
 *   + the balance it carried in, as far as the same sum over the earlier contract allows;
 *   - the last checkpoint both sides signed; - what it carried on to a renewal; - its other refunds, sent or not.
 * Late money the contract was never credited with (contract:<id>:late:<txid>) is a refund of that one payment, read the
 * same way. A pass is refunded (its unused time) only when its seller ended it, so one with no end by this seller on
 * record is held.
 *
 * What the seller's own records show to be wrong needs no node, so it is looked at first, also with no node to ask: a
 * payment made for a job or named for something else too, a pass this seller did not end, a refund to somebody who is not
 * the buyer. For the rest, with no chain source or a node that does not look up transactions (getrawtransaction) there is
 * nothing to check against: Junction41's word stands, as it does when payments are credited (contract-tx-check.js).
 */

const { satsTo, looksUpNothing } = require('./contract-tx-check');
const { toSats } = require('./access-contract-seller');
const { STRANDED_PREFIX, amountSats, contractOfLegId, isSettledOnJ41 } = require('./stranded-refunds');

/** As deep as Junction41 needs a payment before it lists its refund. */
const DEPTH = 6;
/** A payment may be this much older than the accept: the life of a request, and the clock slack Junction41 allows. */
const PREDATES_S = 900 + 600;
/** A held refund is asked about at each sweep (5 minutes) at first, then after a twelfth of its age, at most 6 hours. */
const RECHECK_MIN_MS = 60_000;
const RECHECK_MAX_MS = 6 * 3600_000;
const LATE_RE = /:late:([0-9a-f]{64})$/;
const HEX64 = /^[0-9a-f]{64}$/;

/** Why a refund waits that no node answered for. */
const NODE_AWAY = (e) => `the Verus node that this computer asks did not answer (${String((e && e.message) || e).slice(0, 160)})`;

class Held extends Error {}
const hold = (why) => { throw new Held(why); };
/** Thrown when the node does not look up transactions: Junction41's word stands. */
const NO_LOOKUP = new Error('no transaction lookup');

function coins(sats) {
  const frac = (sats % 100000000n).toString().padStart(8, '0').replace(/0+$/, '');
  return `${sats / 100000000n}${frac ? `.${frac}` : ''}`;
}
const ledgerOf = (rec) => rec.ledger || {};
const settlementKey = (rec) => `${STRANDED_PREFIX}contract:${rec.id}`;
const lateKey = (rec, txid) => `${settlementKey(rec)}:late:${txid}`;

const addressesOf = (part) => [...(Array.isArray(part?.addresses) ? part.addresses : []), part?.address].filter((a) => typeof a === 'string' && a);
/** A payment is made of earlier ones that it spends. So many of them are looked up, where the node doesn't say whose they were. */
const MAX_SPENT = 100;

/** Whether this buyer made the payment, by their keys of then or of now. Null: it can't be said, as for one from a shielded note. */
async function paidFrom({ source, ask, tx, buyer, confirmations }) {
  const spent = Array.isArray(tx.vin) ? tx.vin : [];
  if (spent.some((v) => addressesOf(v).includes(buyer))) return true;
  if (!spent.length || typeof source.getIdentityAt !== 'function') return null;
  const theirs = new Set([buyer]);
  const tip = await ask(() => source.getHeight());
  for (const at of [tip - confirmations + 1, tip]) {
    const id = await ask(() => source.getIdentityAt(buyer, at));
    for (const a of id?.primaryaddresses || []) theirs.add(a);
  }
  const isTheirs = (a) => theirs.has(a);
  if (spent.some((v) => addressesOf(v).some(isTheirs))) return true;
  const unnamed = spent.filter((v) => !addressesOf(v).length);
  let isKnown = unnamed.length <= MAX_SPENT;
  for (const { txid, vout } of unnamed.slice(0, MAX_SPENT)) {
    const before = HEX64.test(txid) && Number.isInteger(vout) ? await ask(() => source.getTransaction(txid)) : null;
    const from = before && before.txid === txid ? addressesOf(before.vout?.[vout]?.scriptPubKey) : [];
    if (from.some(isTheirs)) return true;
    if (!from.length) isKnown = false;
  }
  return isKnown ? false : null;
}

/** Every address that paid with this transaction. Null where one can't be named, as for a payment from a private address. */
async function payersOf({ source, ask, tx }) {
  const spent = Array.isArray(tx.vin) ? tx.vin : [];
  if (!spent.length || spent.length > MAX_SPENT) return null;
  const payers = new Set();
  for (const v of spent) {
    let from = addressesOf(v);
    if (!from.length && HEX64.test(v?.txid) && Number.isInteger(v.vout)) {
      const before = await ask(() => source.getTransaction(v.txid));
      from = before?.txid === v.txid ? addressesOf(before.vout?.[v.vout]?.scriptPubKey) : [];
    }
    if (!from.length) return null;
    for (const a of from) payers.add(a);
  }
  return payers;
}

/** True when a held refund is due to be asked about again. `held` = {reason, since, checkedAt}, in ms. */
function recheckDue(held, now = Date.now()) {
  const since = Number(held && held.since) || 0;
  const checkedAt = Number(held && held.checkedAt) || 0;
  return now - checkedAt >= Math.min(RECHECK_MAX_MS, Math.max(RECHECK_MIN_MS, (checkedAt - since) / 12));
}

/**
 * What one run of checks reads once.
 * @param {object} o
 * @param {object[]} o.records - the selling agent's contract records
 * @param {object} o.entries - the pending-refunds ledger
 * @param {Set<string>} o.paid - the keys of refunds already sent (an entry may be gone by then)
 * @param {string[]} o.own - the agent's own pay addresses (the record of a contract it refused keeps none)
 * @param {(txid: string, since: number) => Promise<string|null>} [o.jobPaying] - the job a transaction paid for (job-payment-notes.js)
 * @param {(txid: string) => string|null} [o.returning] - the refund of a job that returns a transaction (refund-payee.js)
 * @param {object} [o.run] - kept by the caller across the books of one run: the payments read, and that the node is away
 */
function refundBooks({ records, entries, paid, own, jobPaying = () => null, returning = () => null, run = {} }) {
  run.txs = run.txs || new Map();
  run.seen = run.seen || new Map();
  const sold = new Map(records.filter((r) => r.role === 'seller').map((r) => [r.nonce, r]));
  const named = new Map(); // txid → what names it: {nonce} a contract credited with it, {key} a refund of it
  const name = (txid, by) => { const t = String(txid).toLowerCase(); if (HEX64.test(t)) named.set(t, [...(named.get(t) || []), by]); };
  for (const r of sold.values()) for (const t of ledgerOf(r).creditedTxids || []) name(t, { nonce: r.nonce });
  // A refund that was turned down takes no money, unless Junction41 turned it down as already paid.
  const open = (key) => paid.has(key) || Boolean(entries[key] && (entries[key].status !== 'rejected' || isSettledOnJ41(entries[key])));
  for (const key of new Set([...Object.keys(entries), ...paid])) {
    if (!open(key)) continue;
    for (const t of new Set([(LATE_RE.exec(key) || [])[1], entries[key] && entries[key].strandedTxid])) name(t, { key });
  }
  return { sold, byId: new Map([...sold.values()].map((r) => [r.id, r])), entries, own, named, open, jobPaying, returning, run };
}

/**
 * @param {object} o
 * @param {{getTransaction?, getHeight?, getIdentityAt?}} o.source - the chain source (access-contract-keycheck.js)
 * @returns {(entry: object, books: object) => Promise<null|string>} null: the node shows the money, or there is none to
 *   ask and the seller's records show nothing wrong; else why it is held
 */
function createRefundCheck({ source }) {
  const asks = Boolean(source) && typeof source.getTransaction === 'function';

  return async function check(entry, books) {
    let nodeless = !asks;
    const ownKey = STRANDED_PREFIX + entry.legId;
    const late = (LATE_RE.exec(entry.legId) || [])[1] || null;
    const entryAt = (key) => (key === ownKey ? entry : books.entries[key]);

    const ask = async (fn) => {
      if (books.run.down) hold(books.run.down);
      try {
        return await fn();
      } catch (e) {
        if (looksUpNothing(e)) throw NO_LOOKUP;
        // One run asks a node that is away once, however many refunds wait for it.
        books.run.down = NODE_AWAY(e);
        return hold(books.run.down);
      }
    };

    async function lookUp(txid) {
      if (!books.run.txs.has(txid)) books.run.txs.set(txid, await ask(() => source.getTransaction(txid)));
      return books.run.txs.get(txid);
    }

    /** Nothing from before this can have paid for the contract (seconds). */
    function earliest(rec) {
      const accepted = /\|Ts:([0-9]{1,12})$/.exec(String((rec && rec.answer && rec.answer.text) || ''));
      return accepted ? Number(accepted[1]) - PREDATES_S : 0;
    }

    /**
     * Held when this dispatcher's job payments name this one (`rec`: the contract it is said to be for, if there is one). Fix
     * round 3: with no node to say when it was made (`nodeless`), a payment of any age is looked for.
     */
    async function notForAJob(txid, rec) {
      let job;
      let refund;
      try { job = await books.jobPaying(txid, nodeless ? 0 : earliest(rec)); refund = books.returning(txid); } catch (e) { hold(`this dispatcher cannot say whether a payment was made for a job: ${e.message}`); }
      if (job) hold(`the payment ${txid} was made for job ${job}, not for this contract`);
      if (refund) hold(`the payment ${txid} goes back with the refund ${refund} already`);
    }

    /** Held when anything else is said to be paid with this payment. */
    function notForAnother(txid, rec) {
      const other = (books.named.get(txid) || []).find((by) => (by.key ? by.key !== settlementKey(rec) && by.key !== lateKey(rec, txid) : by.nonce !== rec.nonce));
      if (other) hold(`Junction41 names the payment ${txid} for ${other.key ? `the refund ${other.key.slice(STRANDED_PREFIX.length)}` : `contract ${books.sold.get(other.nonce).id}`} too`);
    }

    /** What the seller's own records show to be wrong with this refund (the head comment). */
    async function ownRecords(rec, named) {
      if (!rec) {
        if (HEX64.test(named)) await notForAJob(named, null);
        return;
      }
      if (rec.buyer !== entry.buyerAddress) hold(`the refund is addressed to ${entry.buyerAddress}; the contract's buyer is ${rec.buyer}`);
      // tries: an end that was sent, also when its answer was lost.
      if (!late && rec.mode === 'pass' && !(rec.sellerEnd && rec.sellerEnd.tries > 0)) {
        hold('this dispatcher has no end of this pass by you on record, and Junction41 owes a pass refund only when its seller ended it');
      }
      const clean = async (txid, r) => { notForAnother(txid, r); await notForAJob(txid, r); };
      if (late && !paymentsOf(rec).has(late)) return clean(late, rec);
      // Its payments, and those of the contracts whose balance it carried in (as heldFor reads them).
      const line = new Set();
      for (let r = rec; r && !line.has(r); r = carriedIn(r) > 0n ? books.sold.get(r.pred) : null) {
        line.add(r);
        for (const txid of paymentsOf(r)) await clean(txid, r);
      }
    }

    /** The satoshis the node shows this payment gave the contract; held when there is any doubt about it. */
    async function received(txid, rec) {
      const memo = `${rec.nonce}:${txid}`;
      if (books.run.seen.has(memo)) return books.run.seen.get(memo);
      const tx = await lookUp(txid);
      if (!tx || tx.txid !== txid) hold(`the Verus node that this computer asks does not show the payment ${txid} that Junction41 reports`);
      const confirmations = Number(tx.confirmations) || 0;
      if (confirmations < DEPTH) hold(`the Verus node that this computer asks shows the payment ${txid} with ${confirmations} confirmations; a refund waits for ${DEPTH}`);
      const pays = rec.pay ? [rec.pay] : books.own;
      const sats = pays.reduce((sum, a) => sum + satsTo(tx, a), 0n);
      if (sats === 0n) hold(`the payment ${txid} pays nothing to ${pays.join(' or ')}`);
      if (Number.isFinite(tx.blocktime) && tx.blocktime < earliest(rec)) hold(`the payment ${txid} was made before the contract`);
      if (await paidFrom({ source, ask, tx, buyer: rec.buyer, confirmations }) === false) hold(`the payment ${txid} was not sent by the contract's buyer`);
      books.run.seen.set(memo, sats);
      return sats;
    }

    /** Every payment Junction41 credits to the contract, and the one its settlement names. */
    function paymentsOf(rec) {
      const s = entryAt(settlementKey(rec));
      const named = s && (s === entry || books.open(settlementKey(rec))) ? [String(s.strandedTxid).toLowerCase()] : [];
      return new Set([...(ledgerOf(rec).creditedTxids || []), ...(rec.unconfirmed || []), ...named.filter((t) => HEX64.test(t))]);
    }

    const carriedIn = (rec) => (rec.carry === 'all' ? BigInt(ledgerOf(rec).carriedSats || '0') : 0n);

    /** What the seller still holds for a contract (the head comment), but for this refund. `next`: the renewal that asks. */
    async function heldFor(rec, next = null) {
      const L = ledgerOf(rec);
      const payments = paymentsOf(rec);
      let got = 0n;
      for (const txid of payments) got += await received(txid, rec);
      const carried = carriedIn(rec);
      if (carried > 0n) {
        const before = books.sold.get(rec.pred);
        if (!before || before === rec) hold(`this dispatcher has no record of the contract it carried ${coins(carried)} in from`);
        const { left } = await heldFor(before, rec);
        got += left < carried ? left : carried;
      }
      let gone = rec.mode !== 'pass' && L.checkpoint ? toSats(String(L.checkpoint.price)) : 0n;
      for (const r of books.sold.values()) {
        if (r.pred === rec.nonce && r.carry === 'all' && (!next || r.nonce !== next.nonce)) gone += BigInt(ledgerOf(r).carriedSats || '0');
      }
      let back = 0n;
      for (const key of [settlementKey(rec), ...[...payments].map((t) => lateKey(rec, t))]) {
        if (key === ownKey || !books.open(key)) continue;
        const sats = books.entries[key] ? amountSats(books.entries[key].refundAmount) : null;
        if (sats === null) hold(`another refund of contract ${rec.id} was sent, and its amount is no longer on record here`);
        back += BigInt(sats);
      }
      const left = got - gone - back;
      return { got, gone, back, left: left > 0n ? left : 0n };
    }

    const named = late || String(entry.strandedTxid).toLowerCase();
    const rec = books.byId.get(contractOfLegId(entry.legId));
    async function decide() {
      await ownRecords(rec, named);
      if (!asks) return null;
      // Then the payment this refund names: a node that looks up nothing decides nothing, whatever else the records lack.
      if (HEX64.test(named)) await lookUp(named);
      if (!rec) hold('this dispatcher has no record of this contract, so it cannot check what you received for it');
      const sats = amountSats(entry.refundAmount); // what is sent
      if (sats === null) hold('its amount cannot be read');
      const asked = BigInt(sats);
      if (late && !paymentsOf(rec).has(late)) {
        const got = await received(late, rec);
        if (asked > got) hold(`the payment ${late} pays ${coins(got)} to you; the refund asks for ${coins(asked)}`);
        return null;
      }
      const h = await heldFor(rec);
      if (asked > h.left) {
        hold(`the Verus node that this computer asks shows you received ${coins(h.got)} for this contract, ${coins(h.gone)} of it is used or carried on${h.back ? ` and ${coins(h.back)} is in its other refunds` : ''}: `
          + `the refund asks for ${coins(asked)}, at most ${coins(h.left)} is left`);
      }
      return null;
    }

    try {
      return await decide().catch(async (e) => {
        if (e !== NO_LOOKUP) throw e;
        nodeless = true;
        await ownRecords(rec, named);
        return null;
      });
    } catch (e) {
      if (e instanceof Held) return e.message;
      throw e;
    }
  };
}

module.exports = { createRefundCheck, refundBooks, recheckDue, DEPTH, NODE_AWAY, coins, paidFrom, payersOf };
