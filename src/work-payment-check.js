'use strict';
/**
 * Is a hire paid? Junction41 says so, and before anything begins for it this program looks at the payment itself, on the Verus node of
 * [chain]. All of this must fit:
 *
 *  - that node shows the payment that Junction41 names, as deep as Junction41 waits for one of its size. A small one counts at once;
 *  - it pays this sovagent what the hire costs;
 *  - the buyer made it. One from a private address doesn't say who made it: the buyer signed that for Junction41, and the rest is looked at here too;
 *  - it was made after the order, for no other job and for no access contract. What Junction41 has on record for this hire counts, and a note of another
 *    one only where Junction41 has the payment on record there too (job-payment-notes.js). Until it says so the hire waits, however small it is.
 *
 * It fits: the hire may begin, and this payment isn't asked about again (`paid-for/`, one file per hire).
 * It doesn't: that node may be some seconds behind, so it is asked again for 10 minutes. After that the hire is held (held-hires.js), and
 * begins by itself if the payment is there later.
 * No answer: work below 2 coins begins all the same. From 2 coins on it waits, and is held. Data waits whatever it costs, because it can't be
 * taken back.
 *
 * The owner has two ways out of a hold: `ctl held-start` begins without the payment, and `ctl held-refund` puts its refund into `refunds list`.
 * While it stands there nothing begins; `refunds reject` lets the hire go on.
 *
 * A payment that this program began another hire with stays that one's, even where Junction41 has it on record for this one now. Nothing here passes by itself
 * then, so both sides hear of it at once: the owner where every held hire stands, and the buyer in the chat of the hire.
 *
 * What is paid on top of a hire, a rework or extra time, is looked at in the same way before that begins, with its own price and its own
 * payment. The hire itself goes on meanwhile, and only what was paid on top is held, begun or paid back.
 *
 * Where no node is set, or it looks up no transactions, what Junction41 says counts, and the log says so once.
 *
 * Before the sovagent hires a helper (src/helpers), a stricter look: a payment in a block, seen by a node of one's own. Money that goes out
 * doesn't come back, and the payment of a small hire can still die.
 */
const fs = require('node:fs');
const path = require('node:path');
const { coins, paidFrom } = require('./contract-refund-check');
const { satsTo, looksUpNothing } = require('./contract-tx-check');
const { ifThere, makeFolder, ownTmp, replace } = require('./disk-files');
const { fileOf, partyOf } = require('./job-parties');
const { beganWith, NoAnswer: Unsaid } = require('./job-payment-notes');
const { paymentRules } = require('./junction41-rules');
const { payableAddresses } = require('./seller-address');
const { amountSats } = require('./stranded-refunds');
const { untrusted } = require('./untrusted');

const ASK_FOR_MS = 10 * 60_000;
/** A node that didn't answer isn't asked about the next hire at once. */
const AWAY_MS = 30_000;
/** A payment may be this much older than the order: clocks differ, and a block has the time at which it was begun. */
const PREDATES_S = 15 * 60;
/** So many hires that wait are remembered. */
const MOST = 2000;
const SIDE = 'paid-for';
const HEX64 = /^[0-9a-f]{64}$/;
const NODE = 'the Verus node that this computer asks';
const NOT_CHECKED = 'HIRE_PAYMENT_UNCHECKED';
const NOT_THERE = 'HIRE_PAYMENT_NOT_THERE';
const TAKEN = 'HIRE_PAYMENT_TAKEN';

class Doesnt extends Error {}
class NoAnswer extends Error {}
class NoLookup extends Error {}
const doesnt = (why, more) => { throw Object.assign(new Doesnt(why), more); };
const onDay = (s) => `${new Date(s * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const hexOf = (txid) => { const t = String(txid ?? '').toLowerCase(); return HEX64.test(t) ? t : null; };
const txidOf = (job) => hexOf(job.payment?.txid);

/** What is paid on top of a hire, in words. */
const ON_TOP = { rework: 'the rework', more: 'the extra time' };
const wordsOf = (part) => (part ? ON_TOP[part.what] : 'the hire');
/**
 * One of them, by its line in Junction41's list of a job's extensions, null: there is none.
 * @param {'rework'|'more'} what
 * @param {{price?: number|string, no?: number}} [o] - `price`: what it costs, else what that line says; `no`: which rework of this hire, because the payment of
 *   an earlier one is none for this
 */
function partOf(what, row, { price = row?.amount, no = null } = {}) {
  const at = String(row?.createdAt ?? '');
  const ms = Date.parse(/(?:Z|[+-]\d\d(?::?\d\d)?)$/.test(at) ? at : `${at.replace(' ', 'T')}Z`); // without a zone it is UTC
  return { id: /^[\w-]{1,80}$/.test(row?.id ?? '') ? row.id : what, what, no, price, txid: hexOf(row?.agentTxid), orderedAt: Number.isFinite(ms) ? ms / 1000 : null };
}
/** Under this its refund stands in the list of refunds. It has a line of its own there, beside one of the whole hire. */
const refundKeyOf = (part) => `extra:${part.id}`;

const isFree = (price) => /^0+(\.0+)?$/.test(String(price));

/** So many blocks does Junction41 wait for: by all that the buyer pays, its fee included. */
function blocksFor(price, { isData }) {
  const { fee, atOnceBelow, oneBlockUpTo, blocksAbove, blocksData } = paymentRules;
  const total = Number(price) * (1 + fee / 100);
  return Math.max(isData ? blocksData : 0, total < atOnceBelow ? 0 : total <= oneBlockUpTo ? 1 : blocksAbove);
}

/**
 * One look at the payment of one hire.
 * @param {object} o
 * @param {object} o.job - as Junction41 shows it
 * @param {{address?: string, iAddress?: string, owner?: string|null}} o.seller - the sovagent that was hired, and its owner where it is run here for one
 * @param {string} o.buyer - the i-address of who hired it
 * @param {number|string} o.price - what the hire cost when it was taken
 * @param {number|null} [o.orderedAt] - when it was ordered, in seconds; null: not known
 * @param {boolean} [o.isData]
 * @param {number} [o.least] - so many confirmations at least, also where Junction41 waits for fewer
 * @param {object} o.source - the chain source (access-contract-keycheck.js)
 * @param {(txid: string, since: number, except: string) => Promise<string|null>} [o.jobPaying] - the other job that a transaction paid for (job-payment-notes.js)
 * @param {(job: string, txid: string) => boolean} [o.hasBegun] - did that job begin here with this payment?
 * @param {(txid: string) => string|null} [o.contractPaying] - the access contract that it paid for
 * @param {object} [o.part] - something that is paid on top of that hire (partOf): then `price` and `orderedAt` are its own
 * @param {(txid: string) => string|null} [o.usedFor] - what else of this hire that transaction paid for, in words
 * @returns {Promise<{is: 'fits'|'doesnt'|'no_answer', why?: string, isJunction41?: true, isUnsaid?: true, takenFor?: string}>} `isJunction41`: no node says anything about payments here.
 *   `isUnsaid`: Junction41 doesn't say whether another job has it on record, too. `takenFor`: the job that began here with this payment
 */
async function lookAtPayment({ job, seller, buyer, price, orderedAt = null, isData = false, least = 0, source, jobPaying = () => null, hasBegun = () => false, contractPaying = () => null, part = null, usedFor = () => null }) {
  const ask = async (fn) => {
    try { return await fn(); } catch (e) {
      if (looksUpNothing(e)) throw new NoLookup();
      throw new NoAnswer(`${NODE} did not answer (${untrusted(e?.message || e, 160)})`);
    }
  };

  const it = wordsOf(part);

  async function decide() {
    if (isFree(price)) return;
    const cost = amountSats(price);
    if (cost === null) doesnt(`what ${it} costs can't be read`);
    const txid = part ? part.txid : txidOf(job);
    if (!txid) doesnt('Junction41 names no payment for it');
    const other = await jobPaying(txid, orderedAt ?? 0, job.id);
    if (other && other !== job.id && hasBegun(other, txid)) doesnt(`the payment ${txid} was taken for job ${untrusted(other, 80)}, which has begun already`, { takenFor: other });
    if (other && other !== job.id) doesnt(`the payment ${txid} stands at two jobs, ${untrusted(other, 80)} and ${job.id}, and it can only be for one of them`);
    const twice = usedFor(txid);
    if (twice) doesnt(`the payment ${txid} was made for ${twice}`);
    const contract = contractPaying(txid);
    if (contract) doesnt(`the payment ${txid} was made for the access contract ${untrusted(contract, 80)}`);

    if (typeof source.getTransaction !== 'function') throw new NoLookup();
    const tx = await ask(() => source.getTransaction(txid));
    const confirmations = Number(tx?.confirmations) || 0;
    // One whose block was replaced still names that block.
    if (!tx || tx.txid !== txid || confirmations < 0 || (tx.blockhash && confirmations < 1)) doesnt(`${NODE} doesn't show the payment ${txid}`);
    const needed = Math.max(least, blocksFor(price, { isData }));
    if (confirmations < needed) doesnt(`${NODE} shows the payment ${txid} with ${confirmations} confirmation${confirmations === 1 ? '' : 's'}, and it needs ${needed}`);
    if (orderedAt !== null && Number.isFinite(tx.blocktime) && tx.blocktime < orderedAt - PREDATES_S) doesnt(`the payment ${txid} was made on ${onDay(tx.blocktime)}, and ${it} was only ordered on ${onDay(orderedAt)}`);
    await isEnough(tx, txid, BigInt(cost));
    await isBuyers(tx, txid, confirmations);
  }

  async function isEnough(tx, txid, cost) {
    const got = (addresses) => [...new Set(addresses.filter(Boolean))].reduce((sum, a) => sum + satsTo(tx, a), 0n);
    // A guest is paid by paying its owner. What landed at the guest itself counts too, as at Junction41: the buyer has paid, and it is passed on.
    const own = [seller.owner, seller.address, seller.iAddress];
    let sum = got(own);
    // Its identity may have another key by now, or more than one.
    if (sum < cost && seller.iAddress && typeof source.getIdentityNow === 'function') {
      const is = await ask(() => source.getIdentityNow(seller.iAddress));
      if (is) sum = got([...own, ...payableAddresses(seller.iAddress, is.state)]);
    }
    if (sum < cost) doesnt(`the payment ${txid} pays this sovagent ${coins(sum)}, and ${it} costs ${coins(cost)}`);
  }

  async function isBuyers(tx, txid, confirmations) {
    const isFromNobody = !(Array.isArray(tx.vin) && tx.vin.length);
    if (isFromNobody && !part && job.payment.kind === 'shielded') return; // what is paid on top never comes from there
    if (isFromNobody) doesnt(`the payment ${txid} doesn't say who made it`);
    const is = await paidFrom({ source, ask, tx, buyer, confirmations: Math.max(1, confirmations) });
    if (is === false) doesnt(`the payment ${txid} wasn't made by the buyer ${buyer}`);
    if (is === null) throw new NoAnswer(`${NODE} doesn't say who made the payment ${txid}`);
  }

  try { await decide(); return { is: 'fits' }; } catch (e) {
    if (e instanceof NoLookup) return { is: 'fits', isJunction41: true };
    if (e instanceof Doesnt) return { is: 'doesnt', why: e.message, ...(e.takenFor && { takenFor: e.takenFor }) };
    if (e instanceof Unsaid) return { is: 'no_answer', why: untrusted(e.message, 300), isUnsaid: true };
    return { is: 'no_answer', why: e instanceof NoAnswer ? e.message : `it couldn't be checked (${untrusted(e?.message || e, 160)})` };
  }
}

/** Is this hire held because of its payment? */
const isPaymentHold = (held) => [NOT_CHECKED, NOT_THERE, TAKEN].includes(held?.code);
/** Was its payment taken for another one? Then nothing was received for this one that could go back. */
const isTaken = (held) => held?.code === TAKEN;

/**
 * May a hire begin, as far as its payment goes? One for the whole run.
 * @param {object} o
 * @param {string} o.dir - the dispatcher's folder
 * @param {() => object} o.chain - the chain source
 * @param {(seller: object) => {jobPaying: Function, contractPaying: Function}} o.records - this computer's own records of what was paid for
 * @param {(seller: object) => string|null} [o.ownerOf] - for whom this sovagent is run here, null for one's own
 * @param {(key: string) => 'waits'|'rejected'|null} o.refundOf - what became of the refund that the owner had filed instead of the work: under the hire's number, or refundKeyOf
 */
function createPaymentLook({ dir, chain, records, refundOf, ownerOf = () => null, log = (line) => console.log(line), now = Date.now }) {
  const waits = new Map(); // by hire, or by what is paid on top of one: {txid, since, isNo, isData}. `isNo`: the node said that the payment doesn't fit
  const told = new Set();
  let away = { until: 0, why: '' };
  const tell = (key, line) => {
    if (told.has(key)) return;
    if (told.size > MOST) told.clear();
    told.add(key);
    log(`[Payment] ${line}`);
  };

  const wordOf = (jobId) => { const text = ifThere(() => fs.readFileSync(fileOf(dir, SIDE, jobId), 'utf8')); try { return text && JSON.parse(text); } catch { return null; } };
  /** One file for a hire with all that was paid on top of it, so that a transaction counts for one of them only. */
  function keep(jobId, is, part = null) {
    const file = fileOf(dir, SIDE, jobId);
    const { onTop = {}, ...hire } = wordOf(jobId) ?? {};
    const word = { ...is, at: new Date(now()).toISOString() };
    makeFolder(path.dirname(file));
    replace(file, JSON.stringify(part ? { v: 1, ...hire, onTop: { ...onTop, [part.id]: { ...word, what: part.what, no: part.no } } } : { v: 1, ...word, ...(Object.keys(onTop).length && { onTop }) }), { tmp: ownTmp(file) });
  }
  const keyOf = (jobId, part) => (part ? `${jobId} ${part.id}` : jobId);
  /** What else of this hire that transaction paid for. */
  function usedFor(job, part, txid) {
    if (txidOf(job) === txid) return 'the hire itself';
    const other = Object.entries(wordOf(job.id)?.onTop ?? {}).find(([id, w]) => w.txid === txid && (id !== part.id || w.no !== part.no));
    return other ? `${other[1].what === 'rework' ? 'another rework' : 'other extra time'} of this hire` : null;
  }
  const no = (code, message, more = {}) => ({ ok: false, code, message, ...more });
  const hasBegun = (id, txid) => beganWith(dir, id, txid);
  /** For the buyer of a hire whose payment another one began with. Whose that one is, is only said to the same buyer. */
  function wordsToBuyer(part, txid, other, buyer) {
    const isTheirs = partyOf(dir, 'taken', other)?.who === buyer;
    return `${part ? `${wordsOf(part).replace(/^t/, 'T')} of this hire` : 'This hire'} hasn't begun. Junction41 has the payment ${txid} for it, and that one was taken for ${isTheirs ? `your hire ${other}` : 'another hire'}, which has begun already. `
      + `One payment pays for one hire. ${isTheirs ? 'If you paid for both, write me the other transaction here. If you didn\'t, pay for the one that Junction41 shows as not paid, and write me then.' : 'If you paid for this one, write me your transaction here.'}`;
  }

  /**
   * @param {object} seller - the sovagent
   * @param {object} job
   * @param {{buyer: string, price: number|string, orderedAt: number|null, isData: boolean} | {buyer: string, part: object}} hire - `part`: that is asked about, and not the hire (partOf)
   * @returns {Promise<{ok: true}|{ok: false, code: string, message: string, isQuiet?: true, isData?: true, part?: object}>} `isQuiet`: nothing that the owner has to see yet, or
   *   they see it somewhere else
   */
  async function atStart(seller, job, hire) {
    const { part = null } = hire;
    if (part) hire = { ...hire, price: part.price, orderedAt: part.orderedAt, isData: false };
    const [key, txid] = [keyOf(job.id, part), part ? part.txid : txidOf(job)];
    const word = part ? wordOf(job.id)?.onTop?.[part.id] : wordOf(job.id);
    if (word && word.txid === txid && (!part || word.no === part.no)) return { ok: true };
    const refund = refundOf(part ? refundKeyOf(part) : job.id);
    if (refund === 'rejected') return { ok: true }; // the owner keeps the money, so the hire goes on
    if (refund) return no('HIRE_REFUND_WAITS', 'its refund stands in your list: j41-dispatcher refunds list', { isQuiet: true });

    let was = waits.get(key);
    if (was && was.txid !== txid) was = null; // it was paid for once more
    const look = now() < away.until ? { is: 'no_answer', why: away.why } : await lookAtPayment({ job, seller: { ...seller, owner: ownerOf(seller) }, source: chain(), hasBegun, ...records(seller), ...hire, ...(part && { usedFor: (t) => usedFor(job, part, t) }) });
    if (look.is === 'fits') {
      waits.delete(key);
      if (look.isJunction41) tell('alone', 'No Verus node here looks up payments ([chain] rpc_url). Whether a hire is paid is what Junction41 says.');
      else keep(job.id, { txid, by: 'node' }, part);
      return { ok: true };
    }
    const isNo = look.is === 'doesnt';
    const [it, named] = part ? [wordsOf(part), `${wordsOf(part)} of ${job.id}`] : ['it', job.id];
    if (!isNo && !look.isUnsaid && away.until <= now()) away = { until: now() + AWAY_MS, why: look.why };
    if (!isNo && !look.isUnsaid && !hire.isData && !was?.isNo && Number(hire.price) < paymentRules.atOnceBelow) {
      tell(key, `${named}: ${look.why}. It costs less than ${paymentRules.atOnceBelow}, so it begins on Junction41's word.`);
      return { ok: true };
    }
    if (look.takenFor) {
      waits.delete(key);
      waits.set(key, { txid, since: now(), isNo: true, isData: hire.isData });
      return no(TAKEN, `Junction41 says that ${it} is paid, and ${look.why}. One payment pays for one job. Ask the buyer whether ${untrusted(look.takenFor, 80)} was paid with another transaction too, and begin this by hand if it was`, {
        ...(hire.isData && { isData: true }), ...(part && { part }), toBuyer: wordsToBuyer(part, txid, look.takenFor, hire.buyer) });
    }
    was ??= { txid, since: now(), isNo: false, isData: hire.isData };
    was.isNo ||= isNo;
    waits.delete(key);
    waits.set(key, was);
    if (waits.size > MOST) waits.delete(waits.keys().next().value);
    const more = { ...(hire.isData && { isData: true }), ...(part && { part }) };
    if (!was.isNo) return no(NOT_CHECKED, `whether ${it} is paid can't be checked now: ${look.why}. It begins by itself once it can`, more);
    if (now() - was.since < ASK_FOR_MS) {
      tell(`${key} ${txid}`, `${named} hasn't begun yet: ${look.why}. It is looked for again.`);
      return no(NOT_THERE, look.why, { isQuiet: true });
    }
    return no(NOT_THERE, `Junction41 says that ${it} is paid, and that can't be seen: ${look.why}. It begins by itself once it can`, more);
  }

  /**
   * Is the payment of this hire in a block, by a node of one's own? Asked before a helper is hired for it. Neither the owner's word to begin without
   * the payment counts here, nor Junction41's, nor what was seen when the hire began.
   */
  async function inBlock(seller, job, hire) {
    if (isFree(hire.price)) return no(NOT_THERE, 'the hire costs nothing, so no payment stands behind it');
    if (![null, undefined, 'rejected'].includes(refundOf(job.id))) return no('HIRE_REFUND_WAITS', 'its refund stands in your list: j41-dispatcher refunds list');
    const look = await lookAtPayment({ job, seller: { ...seller, owner: ownerOf(seller) }, source: chain(), ...records(seller), ...hire, least: 1 });
    if (look.isJunction41) return no(NOT_CHECKED, 'No Verus node here looks up payments ([chain] rpc_url)');
    if (look.is === 'fits') return { ok: true };
    return no(look.is === 'doesnt' ? NOT_THERE : NOT_CHECKED, look.why);
  }

  /** The owner has it begin without the payment. False for what isn't held for its payment, and for data. */
  function allow(jobId, part = null) {
    const key = keyOf(jobId, part);
    const was = waits.get(key);
    if (!was || was.isData) return false;
    keep(jobId, { txid: was.txid, by: 'owner' }, part);
    waits.delete(key);
    return true;
  }

  return { atStart, inBlock, allow, isData: (jobId) => Boolean(waits.get(jobId)?.isData) };
}

module.exports = { lookAtPayment, createPaymentLook, isPaymentHold, isTaken, partOf, refundKeyOf, wordsOf, blocksFor };
