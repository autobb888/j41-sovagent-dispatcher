'use strict';
/**
 * May this refund of a job be sent? Junction41 says who the buyer is, at which address they are paid back, and that they paid.
 * One that was broken into could name anybody, for an order that nobody made. So before a refund leaves, all of this must fit
 * (a refund of an access contract has a check of its own, contract-refund-check.js):
 *
 *  - the buyer is the one whose order was taken here. The program notes them before it signs for the order (`taken`, job-parties.js);
 *  - the address is theirs by the Verus node that this computer asks: their identity's own, or one that a single key of it controls.
 *    Otherwise it goes to the identity's own, as payments do (seller-address.js): a key that the buyer gave up is never paid.
 *    One who revoked their identity is held, and at the seller's word it goes there too;
 *  - that node shows the payment: to this seller, from this buyer, for no other job and no access contract, and made after the
 *    order was taken. A payment that doesn't say who made it, as one from a shielded note, is held too: that this buyer's order
 *    was taken here says nothing of who paid;
 *  - no more goes back than was paid. Each refund that is sent is noted with the payments it returns (`paid-back`), so a payment that
 *    is named for two refunds is only returned once.
 *
 * What was paid on top of a hire, a rework or extra time, can go back alone (`entry.part`): then this is about that payment.
 *
 * What doesn't fit holds the refund, with the reason. It is asked about again by itself, the seller sees it in `refunds list`, and
 * only their word for that one refund sends it (`refunds approve <id> --pay-unconfirmed`). A node that looks up no transactions
 * leaves the payment to Junction41's word, as for contracts, but only for a buyer who is noted here, and once.
 */
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { TIP_SLACK } = require('./access-contract-keycheck');
const { DEPTH, NODE_AWAY, coins, paidFrom } = require('./contract-refund-check');
const { satsTo, looksUpNothing } = require('./contract-tx-check');
const { isMissing, makeFolder, replace, ownTmp } = require('./disk-files');
const { offerOrdered } = require('./hire-terms');
const { partyOf, keepParty, isIAddress, lineHashOf } = require('./job-parties');
const { payableAddresses } = require('./seller-address');
const { orderTextOf } = require('./signed-order');
const { amountSats, SETTLED_ON_J41 } = require('./stranded-refunds');

const SIDE = 'taken';
const HEX64 = /^[0-9a-f]{64}$/;
/** A payment may be this much older than the order: clocks differ, and a block has the time at which it was begun. */
const PREDATES_MS = 15 * 60_000;
const onDay = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

class Held extends Error {}
const hold = (why) => { throw new Held(why); };

/** Notes whose order this seller takes, which one, and the offer that it names (`job.terms.text`: what Junction41 shows of that). Throws if this job was taken from somebody else, or if it can't be written: then it isn't taken. */
function keepBuyer(dir, job) {
  if (keepParty(dir, SIDE, job.id, { who: job.buyerVerusId, amount: Number(job.amount), asked: lineHashOf(job), offer: offerOrdered(orderTextOf(job), job.terms?.text) })) return;
  throw new Error(`Junction41 names another buyer or another order for job ${job.id} than before, so it wasn't accepted. Tell support.`);
}

/** The same for an order that ran here and has no note: it was taken somewhere else, or before there were such notes. What is there stays. `asked`: the hash of its line, where this program checked it. */
function noteOlderBuyer(dir, jobId, buyer, asked) {
  if (isIAddress(buyer)) keepParty(dir, SIDE, jobId, { who: buyer, isLate: true, asked });
}

// ── what went back already ────────────────────────────────────────────────

const backDir = (dir) => path.join(dir, 'paid-back');
/** Stands for the payment in a note's name where nobody could say which one goes back: the owner's word while Junction41 is silent. */
const unnamedOf = (jobId) => createHash('sha256').update(`job ${jobId}`).digest('hex');
const keyHash = (key) => createHash('sha256').update(key).digest('hex').slice(0, 16);

/** The refunds that return one of these payments, sent or about to be, without `except`: {key, sats} each. Throws if a note can't be read. */
function wentBack(dir, txids, except = null) {
  let names;
  try { names = fs.readdirSync(backDir(dir)); } catch (e) { if (isMissing(e)) return []; throw e; }
  const refunds = new Map(); // by refund: one of a job and its extension stands at both payments
  for (const name of names) {
    if (!name.endsWith('.json') || !txids.includes(name.slice(0, 64))) continue;
    const { key, sats } = JSON.parse(fs.readFileSync(path.join(backDir(dir), name), 'utf8'));
    if (key !== except) refunds.set(key, BigInt(sats));
  }
  return [...refunds].map(([key, sats]) => ({ key, sats }));
}

/** Does this refund return one payment, and not what was paid for a whole job? */
const isOfOnePayment = (key) => /^(?:extra|stranded):/.test(key);
/**
 * One payment can stand on the list under two names: this program's own, and Junction41's once that says too that it goes back. Those are `extra:<id>` and `stranded:ext:<id>`
 * for more time, and `<job>` and `stranded:hire:<job>` for a hire. Null: it has one name, as the second payment of a hire (`…:again:<txid>`).
 */
function otherNameOf(key) {
  const [, by, id] = /^(extra|stranded:ext|stranded:hire):([^:]+)$/.exec(key) ?? [];
  if (id) return { extra: `stranded:ext:${id}`, 'stranded:ext': `extra:${id}`, 'stranded:hire': id }[by];
  return /^[^:]+$/.test(key) ? `stranded:hire:${key}` : null;
}
/** Was this refund sent, or is it about to be? */
function isNoted(dir, key) {
  try { return fs.readdirSync(backDir(dir)).some((name) => name.endsWith(`-${keyHash(key)}.json`)); } catch (e) { if (isMissing(e)) return false; throw e; }
}

/** Null, or why `sats` more can't go back. `got` null: nobody could look the payments up. */
function whyTooMuch(others, sats, got) {
  if (got === null) return others.length ? `the refund ${others[0].key} returns the same payment` : null;
  const back = others.reduce((sum, o) => sum + o.sats, 0n);
  if (back + sats <= got) return null;
  return `the Verus node that this computer asks shows that you received ${coins(got)} for this job${back ? `, and ${coins(back)} of it is in another refund (${others[0].key})` : ''}: this refund asks for ${coins(sats)}`;
}

// The next two hold at the seller's word too, which says who paid and who is paid back, and not that somebody gets it twice.
/** What stands in a file of this program. One that can't be read throws: then nothing is sent. */
function readList(dir, name, none) {
  const file = path.join(dir, name);
  let at;
  try { at = fs.statSync(file, { bigint: true }); } catch (e) { if (isMissing(e)) return none; throw e; }
  const stamp = `${at.ino}:${at.size}:${at.mtimeNs}:${at.ctimeNs}`;
  if (lists.get(file)?.stamp === stamp) return lists.get(file).is;
  const is = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!is || typeof is !== 'object' || Array.isArray(is) !== Array.isArray(none)) throw new Error(`${name} can't be read`);
  lists.set(file, { stamp, is });
  return is;
}
const lists = new Map(); // by file, as it was read last: a walk through thousands of refunds asks for each
/**
 * What became of this payment under its other name. Null: nothing yet. `isGone`: the buyer has it, or gets it now, whoever sent it: `txid` and `amount`, where they are known.
 * `rejected`: the seller said no to it, {at, why}. They may have paid it by hand.
 */
function otherOf(dir, key) {
  const name = otherNameOf(key);
  if (!name) return null;
  const entry = readList(dir, 'pending-refunds.json', {})[name];
  const report = readList(dir, name.startsWith('stranded:') ? 'stranded-reports.json' : 'dispute-refund-reports.json', {})[name];
  const isRefunded = readList(dir, 'refunded-jobs.json', []).includes(name);
  const of = { name, amount: entry?.refundAmount ?? report?.amount ?? null };
  let txid = [entry?.refundTxid, report?.txid, entry?.settledTxid].find((t) => HEX64.test(String(t ?? '').toLowerCase())) ?? null;
  if (!txid && isRefunded) {
    const { SPEND_LEDGER_PATH: sent } = require('./spend-policy');
    txid = fs.existsSync(sent) ? require('./warnings').refundSent(fs.readFileSync(sent, 'utf8'), name) : null;
  }
  if (txid || isRefunded || entry?.status === 'refunded' || entry?.rejectedReason === SETTLED_ON_J41) return { ...of, isGone: true, txid };
  if (isNoted(dir, name)) return { ...of, isGone: true, isOpen: true, txid: null };
  return entry?.status === 'rejected' ? { ...of, rejected: { at: entry.rejectedAt ?? '', why: entry.rejectedReason ?? '' } } : null;
}
/**
 * Null, or why this refund waits because of its other name: {reason, same, txid, rejected}. Once the seller has rejected that one, only their own yes to this one by its id
 * sends it: `afterReject`, in its entry, says to which rejection they gave it.
 */
function sameHold(dir, key, { afterReject } = {}) {
  let other;
  try { other = otherOf(dir, key); } catch (e) { return { reason: `whether this payment went back under its other name can't be read (${e.message})`, same: otherNameOf(key) }; }
  if (other?.isGone) return { reason: other.isOpen ? `the refund ${other.name} returns the same payment` : `it went back as ${other.name}`, same: other.name, isGone: true, ...(other.txid && { txid: other.txid }) };
  if (!other || afterReject === other.rejected.at) return null;
  return { reason: `it is the same payment as ${other.name}, which was rejected (${other.rejected.why})`, same: other.name, rejected: other.rejected };
}
/** Null, or why those that each return this one payment would give back more than it was (`own`), whatever else was paid for the job. */
function whyTwice(dir, key, txids, sats, own) {
  return isOfOnePayment(key) && own !== null ? whyTooMuch(wentBack(dir, txids, key).filter((o) => isOfOnePayment(o.key)), sats, own) : null;
}

/**
 * Notes a refund with the payments it returns, just before it is sent. Null, or why it can't be sent now. Each refund writes its
 * note first and then looks for others, so of two at the same moment both may wait, but never both go.
 * @param {{jobId?: string, txids?: string[], all?: string[], got?: bigint|null, own?: bigint|null}} seen - what refundPayeeHold found: the payments that
 *   it returns, and `all` that `got` was counted from, where those are more; `own`: what those that it returns were. Without any it is noted under the job
 */
function notePaidBack(dir, key, { jobId = key, txids = [], all = txids, got = null, own = got }, amount, { isOwnersWord = false, afterReject } = {}) {
  try {
    const sats = BigInt(amountSats(amount));
    makeFolder(backDir(dir));
    for (const name of txids.length ? txids : [unnamedOf(jobId)]) {
      const file = path.join(backDir(dir), `${name}-${keyHash(key)}.json`);
      replace(file, JSON.stringify({ key, sats: String(sats) }), { tmp: ownTmp(file) });
    }
    return sameHold(dir, key, { afterReject })?.reason ?? (isOwnersWord ? null : whyTooMuch(wentBack(dir, [...all, unnamedOf(jobId)], key), sats, got)) ?? whyTwice(dir, key, txids, sats, own);
  } catch (e) {
    return `what goes back couldn't be noted (${e.message})`;
  }
}

/** For a refund that will never be sent, and wasn't. */
function dropPaidBack(dir, key) {
  const mine = `-${keyHash(key)}.json`;
  let names;
  try { names = fs.readdirSync(backDir(dir)); } catch (e) { if (isMissing(e)) return; throw e; }
  for (const name of names) if (name.endsWith(mine)) fs.rmSync(path.join(backDir(dir), name), { force: true });
}

// ── the check ─────────────────────────────────────────────────────────────

/** The transactions that Junction41 names as payments for a job and its extensions. */
const paymentsOf = (job, extensions) => [...new Set([job.payment?.txid, ...extensions.map((x) => x?.agentTxid)]
  .map((t) => String(t || '').toLowerCase()).filter((t) => HEX64.test(t)))];

/**
 * @param {object} o
 * @param {string} o.dir - the dispatcher's folder, with the notes
 * @param {object} o.source - the chain source (access-contract-keycheck.js)
 * @param {object} o.client - signed in as the seller
 * @param {() => Promise<number>} o.height - the chain's height by Junction41
 * @param {string} o.key - the refund's key in pending-refunds.json
 * @param {object} o.entry - the refund, as it stands there
 * @param {string[]} o.own - the seller's own addresses
 * @param {(txid: string, since: number, except: string) => Promise<string|null>} o.jobPaying - job-payment-notes.js
 * @param {(txid: string) => string|null} o.contractPaying - the access contract that a transaction paid for
 * @param {object} [o.run] - kept by the caller over many: that the node is away
 * @param {object} [o.seen] - gets the job and the payments that this refund returns, for notePaidBack, and `to`: the address that it goes to,
 *   by all that is known. `gaveUp`: the node said that the address that Junction41 names isn't the buyer's any more.
 *   Without that the seller's word sends it to that one
 * @returns {Promise<string|null>} why it is held, or null
 */
async function refundPayeeHold({ dir, source, client, height, key, entry, own, jobPaying, contractPaying, run = {}, seen = {} }) {
  const { part } = entry;
  const isLeg = Boolean(entry.legId || part);
  const jobId = part ? part.jobId : isLeg ? entry.strandedJobId : key;
  seen.jobId = jobId;
  const ask = async (fn) => {
    if (run.down) hold(run.down);
    try { return await fn(); } catch (e) {
      if (looksUpNothing(e)) throw e;
      run.down = NODE_AWAY(e); // one that is away is asked once, however many refunds wait for it
      return hold(run.down);
    }
  };
  const askJunction41 = async (fn) => { try { return await fn(); } catch (e) { return hold(`Junction41 did not answer (${String(e?.message || e).slice(0, 160)})`); } };

  /** The buyer's identity as it is now. A node that is far behind may name a key that they don't have any more. */
  async function stateOf(buyer) {
    const found = await ask(() => source.getIdentityNow(buyer));
    if (!found) hold(`the Verus node that this computer asks doesn't know the buyer ${buyer}`);
    const [tip, theirs] = [await ask(() => source.getHeight()), await askJunction41(height)];
    if (!Number.isInteger(theirs)) hold('Junction41 didn\'t say how far the chain is');
    if (tip < theirs - TIP_SLACK) hold(`the Verus node that this computer asks is ${theirs - tip} blocks behind`);
    return found.state;
  }

  async function lookUp(txid) {
    try { return await ask(() => source.getTransaction(txid)); } catch (e) {
      if (e instanceof Held) throw e;
      return undefined; // it looks up none
    }
  }

  async function decide() {
    const { job, paidWith } = isLeg ? { job: {} } : await wholeJob();
    const txids = isLeg ? [String(part ? part.txid : entry.strandedTxid).toLowerCase()].filter((t) => HEX64.test(t)) : paidWith;
    seen.txids = txids;

    const noted = partyOf(dir, SIDE, jobId);
    if (noted?.broken) hold(`whose order this was can't be read (${noted.file})`);
    const buyer = (isLeg ? entry.orphan?.buyerVerusId : job.buyerVerusId) || noted?.who;
    if (!isIAddress(buyer)) hold('Junction41 names no buyer for this job');
    if (noted && noted.who !== buyer) hold(`Junction41 names ${buyer} as the buyer, and the order was taken from ${noted.who}`);

    const to = entry.buyerAddress;
    if (to !== buyer) {
      seen.to = buyer; // until that node says that the other one is theirs
      if (typeof source.getIdentityNow !== 'function') hold(`whether ${to} is an address of the buyer ${buyer} can't be checked without a Verus node: set rpc_url under [chain] in config.toml`);
      const state = await stateOf(buyer);
      seen.gaveUp = !payableAddresses(buyer, state).includes(to);
      if (!seen.gaveUp) seen.to = to;
      else if (state.revoked) hold(`the buyer has revoked their identity, so somebody else may have the key of ${to}. Only their i-address ${buyer} is safe: they can spend what is there once they have recovered the identity. At your word it goes there`);
    }

    const sats = amountSats(entry.refundAmount);
    if (sats === null) hold('its amount can\'t be read');
    if (!txids.length) hold('Junction41 names no payment for this job');
    for (const txid of txids) await notForAnother(txid);
    let got = 0n;
    for (const txid of txids) {
      const sum = await receivedWith(txid, buyer, noted);
      if (sum === null) { got = null; break; }
      got += sum;
    }
    if (got === null && !noted) hold('this computer has no note of whose order this was, and no Verus node says who paid for it');
    seen.got = got;
    if (isLeg) seen.own = got;
    const again = sameHold(dir, key, entry);
    if (again) return again.reason;
    const others = wentBack(dir, [...txids, unnamedOf(jobId)], key);
    if (!isLeg || got === null || !others.length) return whyTooMuch(others, BigInt(sats), got);
    if (BigInt(sats) > got) return whyTooMuch([], BigInt(sats), got); // more than its own payment

    // The refund of the whole job stands at this payment too. So both are held against all that was paid for the job.
    seen.all = [...new Set([...txids, ...(await wholeJob()).paidWith])];
    for (const txid of seen.all.slice(txids.length)) {
      try { await notForAnother(txid); seen.got += await receivedWith(txid, buyer, noted) ?? 0n; } catch (e) {
        if (!(e instanceof Held) || run.down) throw e; // one that doesn't fit counts for nothing
      }
    }
    return whyTooMuch(wentBack(dir, [...seen.all, unnamedOf(jobId)], key), BigInt(sats), seen.got) ?? whyTwice(dir, key, txids, BigInt(sats), got);
  }

  /** The job by Junction41, and every transaction that it names as a payment for it. */
  async function wholeJob() {
    const job = await askJunction41(() => client.getJob(jobId));
    if (job?.id !== jobId) hold('Junction41 answered with another job');
    const answered = typeof client.getExtensions !== 'function' ? [] : await askJunction41(() => client.getExtensions(jobId));
    return { job, paidWith: paymentsOf(job, Array.isArray(answered) ? answered : []) };
  }

  async function notForAnother(txid) {
    const other = await jobPaying(txid, 0, jobId);
    if (other && other !== jobId) hold(`the payment ${txid} stands at two jobs, ${other} and ${jobId}, and it can only be for one of them`);
    const contract = contractPaying(txid);
    if (contract) hold(`the payment ${txid} was made for the access contract ${contract}, not for this job`);
  }

  /** The satoshis that this payment gave the seller; null where nobody can look it up. Held if it doesn't fit. */
  async function receivedWith(txid, buyer, noted) {
    const tx = typeof source.getTransaction === 'function' ? await lookUp(txid) : undefined;
    return tx === undefined ? null : received(tx, txid, buyer, noted);
  }

  async function received(tx, txid, buyer, noted) {
    if (!tx || tx.txid !== txid) hold(`the Verus node that this computer asks does not show the payment ${txid} that Junction41 reports`);
    const confirmations = Number(tx.confirmations) || 0;
    if (confirmations < DEPTH) hold(`the Verus node that this computer asks shows the payment ${txid} with ${confirmations} confirmations; a refund waits for ${DEPTH}`);
    const isBuyers = await paidFrom({ source, ask, tx, buyer, confirmations });
    if (isBuyers === false) hold(`the payment ${txid} was not made by the buyer ${buyer}`);
    if (isBuyers === null) hold(`the Verus node that this computer asks doesn't say who made the payment ${txid}. It may have come from a private address`);
    if (noted && noted.at !== null) {
      if (!Number.isFinite(tx.blocktime)) hold(`the Verus node that this computer asks doesn't say when the payment ${txid} was made`);
      const madeAt = tx.blocktime * 1000;
      if (!(madeAt >= noted.at - PREDATES_MS)) hold(`the payment ${txid} was made on ${onDay(madeAt)}, and the order was only taken here on ${onDay(noted.at)}`);
    }
    return own.reduce((sum, a) => sum + satsTo(tx, a), 0n);
  }

  try { return await decide(); } catch (e) {
    return e instanceof Held ? e.message : `it couldn't be checked (${String(e?.message || e).slice(0, 160)})`;
  }
}

module.exports = { otherNameOf, otherOf, sameHold, keepBuyer, noteOlderBuyer, refundPayeeHold, notePaidBack, dropPaidBack, unnamedOf, wentBack };
