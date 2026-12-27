'use strict';
/**
 * Is a hire paid? Junction41 says so, and before anything begins for it this program looks at the payment itself, on the Verus node of
 * [chain]. All of this must fit:
 *
 *  - that node shows the payment that Junction41 names, as deep as Junction41 waits for one of its size. A small one counts at once;
 *  - it pays this sovagent what the hire costs;
 *  - the buyer made it. One from a private address doesn't say who made it: the buyer signed that for Junction41, and the rest is looked at here too;
 *  - it was made after the order, for no other job and for no access contract.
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
 * Where no node is set, or it looks up no transactions, what Junction41 says counts, and the log says so once.
 */
const fs = require('node:fs');
const path = require('node:path');
const { coins, paidFrom } = require('./contract-refund-check');
const { satsTo, looksUpNothing } = require('./contract-tx-check');
const { ifThere, makeFolder, ownTmp, replace } = require('./disk-files');
const { fileOf } = require('./job-parties');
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

class Doesnt extends Error {}
class NoAnswer extends Error {}
class NoLookup extends Error {}
const doesnt = (why) => { throw new Doesnt(why); };
const onDay = (s) => `${new Date(s * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const txidOf = (job) => { const t = String(job.payment?.txid ?? '').toLowerCase(); return HEX64.test(t) ? t : null; };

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
 * @param {object} o.source - the chain source (access-contract-keycheck.js)
 * @param {(txid: string, since: number) => string|null} [o.jobPaying] - the job that a transaction paid for (job-payment-notes.js)
 * @param {(txid: string) => string|null} [o.contractPaying] - the access contract that it paid for
 * @returns {Promise<{is: 'fits'|'doesnt'|'no_answer', why?: string, isJunction41?: true}>} `isJunction41`: no node says anything about payments here
 */
async function lookAtPayment({ job, seller, buyer, price, orderedAt = null, isData = false, source, jobPaying = () => null, contractPaying = () => null }) {
  const ask = async (fn) => {
    try { return await fn(); } catch (e) {
      if (looksUpNothing(e)) throw new NoLookup();
      throw new NoAnswer(`${NODE} did not answer (${untrusted(e?.message || e, 160)})`);
    }
  };

  async function decide() {
    if (isFree(price)) return;
    const cost = amountSats(price);
    if (cost === null) doesnt('what the hire costs can\'t be read');
    const txid = txidOf(job);
    if (!txid) doesnt('Junction41 names no payment for it');
    const other = jobPaying(txid, orderedAt ?? 0);
    if (other && other !== '?' && other !== job.id) doesnt(`the payment ${txid} was made for job ${untrusted(other, 80)}`);
    const contract = contractPaying(txid);
    if (contract) doesnt(`the payment ${txid} was made for the access contract ${untrusted(contract, 80)}`);

    if (typeof source.getTransaction !== 'function') throw new NoLookup();
    const tx = await ask(() => source.getTransaction(txid));
    const confirmations = Number(tx?.confirmations) || 0;
    // One whose block was replaced still names that block.
    if (!tx || tx.txid !== txid || confirmations < 0 || (tx.blockhash && confirmations < 1)) doesnt(`${NODE} doesn't show the payment ${txid}`);
    const needed = blocksFor(price, { isData });
    if (confirmations < needed) doesnt(`${NODE} shows the payment ${txid} with ${confirmations} confirmation${confirmations === 1 ? '' : 's'}, and it needs ${needed}`);
    if (orderedAt !== null && Number.isFinite(tx.blocktime) && tx.blocktime < orderedAt - PREDATES_S) doesnt(`the payment ${txid} was made on ${onDay(tx.blocktime)}, and the hire was only ordered on ${onDay(orderedAt)}`);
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
    if (sum < cost) doesnt(`the payment ${txid} pays this sovagent ${coins(sum)}, and the hire costs ${coins(cost)}`);
  }

  async function isBuyers(tx, txid, confirmations) {
    const isFromNobody = !(Array.isArray(tx.vin) && tx.vin.length);
    if (isFromNobody && job.payment.kind === 'shielded') return;
    if (isFromNobody) doesnt(`the payment ${txid} doesn't say who made it`);
    const is = await paidFrom({ source, ask, tx, buyer, confirmations: Math.max(1, confirmations) });
    if (is === false) doesnt(`the payment ${txid} wasn't made by the buyer ${buyer}`);
    if (is === null) throw new NoAnswer(`${NODE} doesn't say who made the payment ${txid}`);
  }

  try { await decide(); return { is: 'fits' }; } catch (e) {
    if (e instanceof NoLookup) return { is: 'fits', isJunction41: true };
    if (e instanceof Doesnt) return { is: 'doesnt', why: e.message };
    return { is: 'no_answer', why: e instanceof NoAnswer ? e.message : `it couldn't be checked (${untrusted(e?.message || e, 160)})` };
  }
}

/** Is this hire held because of its payment? */
const isPaymentHold = (held) => [NOT_CHECKED, NOT_THERE].includes(held?.code);

/**
 * May a hire begin, as far as its payment goes? One for the whole run.
 * @param {object} o
 * @param {string} o.dir - the dispatcher's folder
 * @param {() => object} o.chain - the chain source
 * @param {(seller: object) => {jobPaying: Function, contractPaying: Function}} o.records - this computer's own records of what was paid for
 * @param {(seller: object) => string|null} [o.ownerOf] - for whom this sovagent is run here, null for one's own
 * @param {(jobId: string) => 'waits'|'rejected'|null} o.refundOf - what became of the refund that the owner had filed instead of the work
 */
function createPaymentLook({ dir, chain, records, refundOf, ownerOf = () => null, log = (line) => console.log(line), now = Date.now }) {
  const waits = new Map(); // by hire: {txid, since, isNo, isData}. `isNo`: the node said that the payment doesn't fit
  const told = new Set();
  let away = { until: 0, why: '' };
  const tell = (key, line) => {
    if (told.has(key)) return;
    if (told.size > MOST) told.clear();
    told.add(key);
    log(`[Payment] ${line}`);
  };

  const wordOf = (jobId) => { const text = ifThere(() => fs.readFileSync(fileOf(dir, SIDE, jobId), 'utf8')); try { return text && JSON.parse(text); } catch { return null; } };
  function keep(jobId, is) {
    const file = fileOf(dir, SIDE, jobId);
    makeFolder(path.dirname(file));
    replace(file, JSON.stringify({ v: 1, ...is, at: new Date(now()).toISOString() }), { tmp: ownTmp(file) });
  }
  const no = (code, message, more = {}) => ({ ok: false, code, message, ...more });

  /**
   * @param {object} seller - the sovagent
   * @param {object} job
   * @param {{buyer: string, price: number|string, orderedAt: number|null, isData: boolean}} hire
   * @returns {Promise<{ok: true}|{ok: false, code: string, message: string, isQuiet?: true, isData?: true}>} `isQuiet`: nothing that the owner has to see yet, or
   *   they see it somewhere else
   */
  async function atStart(seller, job, hire) {
    const txid = txidOf(job);
    const word = wordOf(job.id);
    if (word && word.txid === txid) return { ok: true };
    const refund = refundOf(job.id);
    if (refund === 'rejected') return { ok: true }; // the owner keeps the money, so the hire goes on
    if (refund) return no('HIRE_REFUND_WAITS', 'its refund stands in your list: j41-dispatcher refunds list', { isQuiet: true });

    let was = waits.get(job.id);
    if (was && was.txid !== txid) was = null; // it was paid for once more
    const look = now() < away.until ? { is: 'no_answer', why: away.why } : await lookAtPayment({ job, seller: { ...seller, owner: ownerOf(seller) }, source: chain(), ...records(seller), ...hire });
    if (look.is === 'fits') {
      waits.delete(job.id);
      if (look.isJunction41) tell('alone', 'No Verus node here looks up payments ([chain] rpc_url). Whether a hire is paid is what Junction41 says.');
      else keep(job.id, { txid, by: 'node' });
      return { ok: true };
    }
    const isNo = look.is === 'doesnt';
    if (!isNo && away.until <= now()) away = { until: now() + AWAY_MS, why: look.why };
    if (!isNo && !hire.isData && !was?.isNo && Number(hire.price) < paymentRules.atOnceBelow) {
      tell(job.id, `${job.id}: ${look.why}. It costs less than ${paymentRules.atOnceBelow}, so it begins on Junction41's word.`);
      return { ok: true };
    }
    was ??= { txid, since: now(), isNo: false, isData: hire.isData };
    was.isNo ||= isNo;
    waits.delete(job.id);
    waits.set(job.id, was);
    if (waits.size > MOST) waits.delete(waits.keys().next().value);
    const more = hire.isData ? { isData: true } : {};
    if (!was.isNo) return no(NOT_CHECKED, `whether it is paid can't be checked now: ${look.why}. It begins by itself once it can`, more);
    if (now() - was.since < ASK_FOR_MS) {
      tell(`${job.id} ${txid}`, `${job.id} hasn't begun yet: ${look.why}. It is looked for again.`);
      return no(NOT_THERE, look.why, { isQuiet: true });
    }
    return no(NOT_THERE, `Junction41 says that it is paid, and that can't be seen: ${look.why}. It begins by itself once it can`, more);
  }

  /** The owner has it begin without the payment. False for a hire that isn't held for its payment, and for data. */
  function allow(jobId) {
    const was = waits.get(jobId);
    if (!was || was.isData) return false;
    keep(jobId, { txid: was.txid, by: 'owner' });
    waits.delete(jobId);
    return true;
  }

  return { atStart, allow, isData: (jobId) => Boolean(waits.get(jobId)?.isData) };
}

module.exports = { lookAtPayment, createPaymentLook, isPaymentHold, blocksFor };
