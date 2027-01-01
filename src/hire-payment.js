'use strict';
/**
 * One job, one payment. A note per job (<dispatcher folder>/payments/<job id>.json) is on disk before the money moves, and
 * the signed transaction is in it before that leaves. A run that was cut off is finished by the next one: it sends the very
 * same transaction again, which cannot pay twice, and reports it. A new payment is possible only once the first is called dead,
 * and only with --pay-again.
 *
 * Whoever calls it dead may be wrong or lie: Junction41 was given the transaction, so it could keep it back and send both later,
 * and a Verus node without `txindex` doesn't know a mined one. So a new payment spends a coin of the first: of the two only one
 * can ever be mined. `coins` in a note is what every payment for this job so far has in common, and each new one has to spend one
 * of these: read from its own bytes (tx-coins.js) before it leaves. It outlives the transaction, and is kept also of one that
 * Junction41 says it refused. `earlier`: the transactions that the one in the note took the place of; if one of them was mined
 * after all, that one is the payment. Only the owner's word (`mayPayTwice`) sends one that spends none of them.
 *
 * A note of an older program has no transaction: that one waits for the owner (--pay-again after two hours, or --txid). One
 * process pays a job at a time, and one payment leaves a wallet at a time. Extensions, reworks and going on after a pause use it
 * too (buyer-extend.js, buyer-rework.js, buyer-reactivate.js). The contract buyer does the same in its own store.
 *
 * What 2.38.0 had on file for a job is taken over into a note first, whichever function is asked (older-payments.js).
 *
 * If the job was paid with another transaction, ours stays in the note as `ours` until it is dead by the same rule, and is
 * looked for with every run: somebody who paid twice must get to know it. `otherTxid`: it did go out.
 *
 * `rawhex` in a note is a signed payment: it is in no log, error or answer, and leaves the disk once nobody can need it.
 */
const fs = require('node:fs');
const path = require('node:path');
const { planHirePayment, sendOutcome, unplacedWords } = require('./hire-pay');
const { acquireFileLock, releaseFileLock } = require('./file-lock');
const { lookAt } = require('./chain-rpc');
const { flushFolder, makeFolder } = require('./disk-files');
const { submitSameTxid, sessionRefusal } = require('./money-outcome');
const { coinsWait } = require('./coins-wait');
const { oneSpelling } = require('./job-id');
const { FOLDER, blocked: oldBlocks, olderPayments, olderStamp } = require('./older-payments');
const { DEAD_AFTER_BLOCKS } = require('./payment-expiry');
const { coinsOf, outpoints } = require('./tx-coins');
const { sumOf } = require('./buy/max-total');

const ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,79}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const NOTE = /^[A-Za-z0-9-]+\.json$/;
/** How long nobody may pay again after a send whose transaction isn't in the note. One can be mined for about an hour. */
const SETTLE_MS = 2 * 60 * 60 * 1000;
/** The last block of a new payment is at most this many after the node's: 60, and what is mined while it is made. */
const OPEN_BLOCKS = 70;
const DEAD_ANSWERS = 3;

const asId = (id) => {
  if (typeof id !== 'string' || !ID.test(id)) throw new Error('Not a job id');
  return oneSpelling(id);
};
const noteFile = (dir, id) => path.join(dir, `${asId(id)}.json`);
/** The folder for the payment notes of one job's extensions. */
const extensionNotes = (dir, jobId) => path.join(dir, `extensions-${asId(jobId)}`);
/** And for those of its reworks. Both are named after the extension that Junction41 made for it. */
const reworkNotes = (dir, jobId) => path.join(dir, `rework-${asId(jobId)}`);
/** And for what going on after a pause cost, each named after its invoice. */
const reactivationNotes = (dir, jobId) => path.join(dir, `reactivation-${asId(jobId)}`);
const OF_ONE_JOB = /^(?:extensions|rework|reactivation)-/;
/** The payments folder that this one is in, or is. */
const rootOf = (dir) => (OF_ONE_JOB.test(path.basename(dir)) ? path.dirname(dir) : dir);
const kindOf = (dir) => ({ extensions: 'extension', rework: 'rework', reactivation: 'reactivation' })[(OF_ONE_JOB.exec(path.basename(dir)) || [''])[0].slice(0, -1)] || 'job';
/** The job that a payment is for. */
const jobOf = ({ dir, jobId }) => (OF_ONE_JOB.test(path.basename(dir)) ? path.basename(dir).replace(OF_ONE_JOB, '') : jobId);

/** What a transaction spends; none if it can't be read, and then no payment can take its place but by the owner's word. */
const coinsIn = (rawhex) => { try { return coinsOf(rawhex); } catch { return []; } };
/** What a note leaves to every one that comes after it for the same job, whatever becomes of its payment. */
const leftBy = (note) => (note && !note.broken ? { coins: note.coins, earlier: note.earlier, fromNote: note.fromNote } : {});

/** null when there is none; { broken: true, at } when it is there and cannot be read. */
function readNote(file) {
  let text;
  let at = Date.now();
  try {
    at = fs.statSync(file).mtimeMs;
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return e.code === 'ENOENT' ? null : { broken: true, at };
  }
  try {
    const n = JSON.parse(text);
    if (n && n.v === 1 && (n.txid === null || HEX64.test(n.txid)) && Number.isFinite(n.at)) return n.rawhex && !n.coins ? { ...n, coins: coinsIn(n.rawhex) } : n;
  } catch { /* below */ }
  return { broken: true, at };
}

/** The note of a payment that may have gone out. 'building': it was cut off before there was a transaction to send. */
const begun = (file) => {
  const note = readNote(file);
  return note && note.state === 'building' ? null : note;
};

/** On the disk itself, whole and with its name, when this returns. `first` fails when there is one already. */
function writeNote(file, note, { first = false } = {}) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(note));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (first) fs.linkSync(tmp, file); else fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
  flushFolder(path.dirname(file));
}

/** A note that isn't whole yet. */
const HALF = /\.json\.\d+\.tmp$/;

/** The files of a folder; none only if there is no folder. */
const namesIn = (dir) => {
  try { return fs.readdirSync(dir); } catch (e) {
    if (e.syscall && e.code !== 'ENOENT') throw e;
    return [];
  }
};
const retired = (dir, id) => namesIn(dir).filter((f) => f.startsWith(`${asId(id)}.before-`));
/** How many times a payment of this job was started here. */
const attemptsOf = (dir, id) => retired(dir, id).length + (begun(noteFile(dir, id)) ? 1 : 0);

/** The notes of a folder nobody was told the end of: [{ id, ...note }], a broken one with broken: true. */
function openPayments(dir) {
  return namesIn(dir).filter((f) => NOTE.test(f))
    .map((f) => ({ id: f.slice(0, -5), ...readNote(path.join(dir, f)) }))
    .filter((n) => !n.toldAt && n.state !== 'building');
}

/** The command printed how this payment ended. Until then the next run gives the answer again. */
function markTold(dir, id) {
  const file = noteFile(dir, id);
  const note = readNote(file);
  if (note) writeNote(file, { ...note, toldAt: Date.now() });
}

const told = (p) => ({
  what: `job ${p.jobId}`,
  again: `j41-dispatcher pay ${p.buyer} ${p.jobId} --pay-again`,
  report: `j41-dispatcher pay ${p.buyer} ${p.jobId}`,
  ...p.hint,
});

function unknown(p, txid, why, { mayPayAgain = true, sentNow = false } = {}) {
  const t = told(p);
  return {
    ok: false, code: 'PAY_UNKNOWN', txid: txid || null, mayPayAgain,
    message: `A payment for ${t.what} may have gone out${txid ? ` (transaction ${txid})` : ''}: ${why}. ${sentNow ? '' : 'Nothing was sent now. '}`
      + `Check your wallet's transactions first. If that payment never went out, send a new one with: ${t.again}`,
  };
}

/** The signed payment is in no text, also when somebody else's answer quotes it. */
const textOf = (e, note) => {
  const text = (e && e.message) || String(e);
  return note.rawhex ? text.split(note.rawhex).join('...') : text;
};

const ifItStays = (p) => `If it stays like this, ${p.node?.lookAt ?? lookAt()}.`;
/** Whom a payment asks how far the chain is: Junction41, if no node is configured (seller-address.js, ownNode). */
const isByJunction41 = (p) => Boolean(p.node && p.node.isJunction41);
const nodeSilent = (p) => (isByJunction41(p) ? 'Only Junction41 can say that it never will, and it did not answer.'
  : `Only the Verus node that this computer asks can say that it never will, and it did not answer. ${ifItStays(p)}`);
const nobodyKnows = (p) => (isByJunction41(p) ? 'Junction41 does not know it' : 'neither the Verus node that this computer asks nor Junction41 knows it');
const inMinutes = (blocks) => (blocks > 1 ? `in about ${blocks} minutes` : 'in about a minute');
/**
 * The end of a payment whose transaction is in the note is not known: what that means, and what to do. `height` is the
 * chain's by our own node, or null; `silent`: whose word is missing, that node's or Junction41's; `noMore` says why the job takes no payment any more.
 */
function waiting(p, note, why, height, { noMore = null, silent = null } = {}) {
  const t = told(p);
  if (isDead(note)) {
    return {
      ok: false, code: 'PAY_EXPIRED', txid: note.txid, mayPayAgain: true,
      message: `The payment for ${t.what} (transaction ${note.txid}) did not go through, and it never will: its last block was ${note.expiryHeight}, and ${nobodyKnows(p)}. ${noMore ? `${noMore}.` : `Send a new one with: ${t.again}`}`,
    };
  }
  const dead = note.expiryHeight + DEAD_AFTER_BLOCKS;
  const says = (text) => ({
    ok: false, code: 'PAY_UNKNOWN', txid: note.txid, mayPayAgain: false,
    message: `A payment for ${t.what} may have gone out (transaction ${note.txid}): ${why.replace(/\.$/, '')}. Do not pay in another way. ${text}`,
  });
  const run = `${t.report}.${note.rawhex ? ' It sends this same transaction again if it has to, which cannot pay twice.' : ''}`;
  if (height < dead) { // also without one
    return says(`Run this again in a few minutes: ${run} If it never goes through, a new payment is possible from block ${dead} on${height === null ? `. ${nodeSilent(p)}` : `, ${inMinutes(dead - height)}.`}`);
  }
  if (silent) return says(`${silent === 'node' ? nodeSilent(p) : 'Nothing new is paid while Junction41 does not answer.'} Run this again in a few minutes: ${run}`);
  const left = DEAD_ANSWERS - (note.gone ? note.gone.times : 0);
  return says(`Run this again in two minutes: ${t.report}. If the network still does not know it then${left > 1 ? ', and once more two minutes later' : ''}, a new payment is possible.`);
}

/** Its transaction has a last block, so the chain says when it is dead. An older program's note, or one that the owner named, has none. */
const isTracked = (tx) => Number.isInteger(tx.expiryHeight);
const isDead = ({ gone }) => Boolean(gone) && gone.times >= DEAD_ANSWERS;
/** How often our own node has said, at rising heights, that it doesn't know a transaction which can't be mined any more. Every other answer starts it again. */
function countGone({ gone, expiryHeight }, st, height) {
  if (isDead({ gone })) return gone;
  if (st !== 'gone' || height === null) return undefined;
  if (height < expiryHeight + DEAD_AFTER_BLOCKS) return undefined; // the higher one from before was wrong, or this one is
  if (gone && height === gone.height) return gone;
  // A lower height than before: one of the two was wrong.
  return { times: gone && height > gone.height ? gone.times + 1 : 1, height };
}

/** One process at a time; null when another one holds it. */
async function locked(lockPath, lockMs, fn) {
  const token = await acquireFileLock(lockPath, { timeoutMs: lockMs, staleMs: Math.floor(lockMs / 2) });
  if (!token) return null;
  try { return await fn(); } finally { releaseFileLock(lockPath, token); }
}
const busy = (what, lockPath) => ({
  ok: false, code: 'PAY_BUSY', txid: null, retryable: true,
  message: `${what} Nothing was sent now; try again in a minute. If it stays like this and no other dispatcher command is running, delete ${lockPath}`,
});
const ofJob = (p, fn) => {
  const file = noteFile(p.dir, p.jobId);
  makeFolder(p.dir);
  const work = () => {
    // What a program left that was killed while it wrote. Only the one with the lock writes here.
    for (const f of namesIn(p.dir)) if (f.startsWith(`${p.jobId}.json.`) && HALF.test(f)) fs.rmSync(path.join(p.dir, f), { force: true });
    return fn(file);
  };
  return locked(`${file}.lock`, p.lockMs || 2000, work).then((r) => (r === null ? busy(`Another process is paying ${told(p).what} right now.`, `${file}.lock`) : r.result));
};

/** Takes one of an older version into the note of ours: on the disk here before it goes there. A result that says why nothing can be paid now, or null. */
function mergeOlder(p, file, old) {
  const fresh = { v: 1, jobId: old.id, buyer: p.buyer, outputs: null, ...leftBy(readNote(file)), ...old.note };
  const { txid } = fresh;
  const wait = (why) => ({
    ok: false, code: 'PAY_UNKNOWN', txid: null, mayPayAgain: false,
    message: `A payment for ${told(p).what} may have gone out: ${why}. Nothing was sent now. Look at your wallet's transactions, and run this again in two hours: ${told(p).report}`,
  });
  const note = begun(file);
  if (!note) { writeNote(file, fresh); return null; }
  // Both programs were in use. What the older one sent may be the payment, so ours isn't sent again beside it.
  if (note.broken) throw oldBlocks(old.file, `it names a payment for ${told(p).what}, and the note ${file} can't be read`);
  if (txid && [note.txid, note.otherTxid, note.ours && note.ours.txid].includes(txid)) return null;
  if (txid && (note.ours || note.otherTxid)) throw oldBlocks(old.file, `for ${told(p).what} it names transaction ${txid}, and there are two others in ${file}`);
  if (txid && note.reportedAt) writeNote(file, { ...note, ours: { txid, at: fresh.at }, toldAt: undefined });
  else if (txid) writeNote(file, { ...takeOver(note, txid), ...fresh, outputs: note.outputs });
  else {
    if (Date.now() - fresh.at < SETTLE_MS) return wait('an older version of this program was cut off while it was sending one, beside the one that is noted here');
    if (note.rawhex) writeNote(file, { ...note, rawhex: undefined });
    writeNote(path.join(p.dir, `${old.id}.before-${retired(p.dir, old.id).length + 1}`), fresh, { first: true }); // it counts for the spend limits, and support can see it
  }
  return null;
}

/**
 * What 2.38.0 had on file for this payment becomes a note of ours, before anything else looks for one. Null, or a result that
 * says why nothing can be paid now. `p.olderIn`: the folders to look in, for a buyer that isn't an agent of this computer.
 */
async function takeOlder(p) {
  const jobId = jobOf(p);
  const base = path.dirname(rootOf(p.dir));
  const mine = p.olderIn || (FOLDER.test(p.buyer) ? [path.join(base, 'agents', p.buyer)] : []);
  const kind = kindOf(p.dir);
  const look = () => olderPayments({ folders: [...mine, path.join(base, 'pay-jobs')], jobId }).filter((old) => old.kind === kind);
  const stamps = () => (kind === 'job' ? mine.map((folder) => olderStamp({ folder, jobId })).filter(Boolean) : []);
  try {
    for (const { id, file: from } of look()) {
      const r = await ofJob({ ...p, jobId: id }, async (file) => {
        // Read again with the lock: another program may have taken it, or the older one has just added the transaction.
        for (let old; (old = look().find((o) => o.id === id && o.file === from));) {
          if (old.isBeingSent) {
            return { result: { ok: false, code: 'PAY_BUSY', txid: null, retryable: true,
              message: `An older version of this program is paying ${told(p).what} right now. Nothing was sent now; try again in a few minutes.` } };
          }
          const no = mergeOlder(p, file, old);
          if (no) return { result: no };
          old.drop();
        }
        return { result: null };
      });
      if (r) return r;
    }
    // Without an entry the stamp is all that is left of it.
    if (stamps().length > 0 && !begun(noteFile(p.dir, jobId))) {
      const r = await ofJob(p, async (file) => {
        const [stamp] = stamps();
        if (stamp && !begun(file)) writeNote(file, { v: 1, jobId, buyer: p.buyer, outputs: null, ...leftBy(readNote(file)), ...stamp });
        return { result: null };
      });
      if (r) return r;
    }
  } catch (e) {
    if (e.code !== 'PAY_OLD_NOTES') throw e;
    return { ok: false, code: e.code, txid: null, mayPayAgain: false, message: e.message };
  }
  return null;
}

/** Junction41's answers that say: this transaction is a payment of something else. */
const NOT_THIS = new Set(['SENDER_MISMATCH', 'TXID_ALREADY_USED', 'TX_PREDATES_JOB']);
/** And every other answer that stays the same when it is asked again: too little, or nothing to pay any more. */
const REFUSED = new Set([...NOT_THIS, 'INVALID_PAYMENT', 'INSUFFICIENT_PAYMENT', 'INSUFFICIENT_FEE', 'JOB_NOT_PAYABLE', 'EXTENSION_NOT_PAYABLE', 'LEG_ALREADY_RECORDED',
  'REACTIVATION_NOT_PAYABLE', 'REACTIVATION_INVOICE_NOT_OPEN']);

/** Between two reports of the same transaction: this long, and then twice this long. */
const REPORT_AGAIN_MS = process.env.NODE_ENV === 'test' ? 0 : 2000;
/**
 * Tells Junction41 of a transaction, three times at most and always of the same one. An answer that got lost is no failure:
 * it is asked what it has on record. Throws its answer if it doesn't have it.
 */
async function report(p, txid) {
  const r = await submitSameTxid({
    submit: () => p.report(txid), confirm: p.askPlatform ? async () => (await p.askPlatform()) === txid : null, delayMs: REPORT_AGAIN_MS,
  });
  if (!r.ok) throw r.error;
}

async function reported(p, file, note, resumed) {
  const t = told(p);
  try {
    await report(p, note.txid);
  } catch (e) {
    const why = textOf(e, note).replace(/\.$/, '');
    const final = REFUSED.has(e && e.code);
    if (final) soft(p, note.txid, 'refusal', () => writeNote(file, { ...note, refused: e.code }));
    return {
      ok: false, code: 'PAY_NOT_REPORTED', txid: note.txid, mayPayAgain: false, why,
      message: `The payment went out (transaction ${note.txid}), but Junction41 ${final ? 'refused' : 'did not take'} the report: ${why}. `
        + `Do not pay again. Run: ${t.report}. It reports the same payment and sends nothing.${final ? ' If it is refused again, show support this transaction.' : ''}`,
    };
  }
  return done(p, file, note, resumed);
}

/** Junction41 has the report. */
function done(p, file, note, resumed) {
  try { writeNote(file, { ...note, state: 'sent', reportedAt: Date.now(), refused: undefined, isUnbooked: stillUnbooked(p, note) }); } catch { /* the next call reports it again */ }
  // The wallet was held for a payment with no known transaction: now it has one, and is freed when that is seen.
  const held = p.stamps ? p.stamps.load() : null;
  if (held && held.jobId === p.jobId && !held.txid) { try { p.stamps.save({ ...held, txid: note.txid }); } catch { /* it ends by itself */ } }
  return settledNote(note, resumed);
}
/** `otherTxid`: ours went out as well. `openTxid`: it still may. */
const settledNote = (note, resumed = true) => ({
  ok: true, txid: note.txid, resumed, ...othersOf({ otherTxid: note.otherTxid, openTxid: note.ours && note.ours.txid }),
});
/** Only these two, of any result. */
const othersOf = ({ otherTxid, openTxid } = {}) => ({ ...(otherTxid ? { otherTxid } : {}), ...(openTxid ? { openTxid } : {}) });
/** What the owner must know of another transaction that this machine sent; null without one. */
function besides({ txid, otherTxid, openTxid } = {}) {
  if (otherTxid) return `This machine also sent transaction ${otherTxid}, and Junction41 has ${txid}. Check both in your wallet. If both went out, show support the two ids.`;
  if (openTxid) return `This machine also sent transaction ${openTxid}. The network does not know it now, but for about an hour it may still go through. Run the same command again after that: it says whether you paid twice.`;
  return null;
}

/** 'mined', 'seen', 'gone' (the network does not know it, or its block was dropped), or 'no answer'. */
async function seen(lookup, txid) {
  try {
    const st = await lookup(txid);
    if (st && st.orphaned === true) return 'gone';
    return st && st.confirmations >= 1 ? 'mined' : 'seen';
  } catch (e) {
    return e && e.code === 'TX_NOT_FOUND' ? 'gone' : 'no answer';
  }
}
const isThere = (st) => st === 'mined' || st === 'seen';
/** The chain's height by our own node, or null. */
const heightOf = async (p) => {
  const h = p.node ? await p.node.height().catch(() => null) : null;
  return Number.isInteger(h) ? h : null;
};
/**
 * What became of a transaction, by Junction41 and by our own node. `st`: whichever knows it, else what Junction41 says. If either
 * knows it, it isn't dead: our node may be on a wrong branch of the chain. `both`: 'gone' only if both answered and neither knows
 * it. `silent`: whose answer is missing for that.
 */
async function look(p, txid) {
  const own = p.node ? await seen(p.node.lookup, txid) : 'no answer';
  const theirs = await seen(p.lookup, txid);
  const silent = own === 'no answer' ? 'node' : theirs === 'no answer' ? 'Junction41' : null;
  const st = isThere(own) && !isThere(theirs) ? own : theirs;
  return { st, silent, both: silent || isThere(st) ? 'no answer' : 'gone' };
}

/** Looks for the transaction of ours that another one took the place of. Once it is seen, somebody has to be told again. */
async function lookForOurs(p, note) {
  if (!note.ours) return note;
  const { ours, ...rest } = note;
  const height = await heightOf(p); // first, as in findOut
  const { st, both } = await look(p, ours.txid);
  const found = isThere(st) ? ours.txid : await backFrom(p, { earlier: ours.before });
  if (found) return { ...rest, otherTxid: found, toldAt: undefined };
  if (!isTracked(ours)) return both === 'gone' && Date.now() - ours.at >= SETTLE_MS ? rest : note;
  const gone = countGone(ours, both, height);
  if (!isDead({ gone })) return { ...rest, ours: { ...ours, gone } };
  return ours.isBeside ? rest : { ...rest, earlier: [...(rest.earlier || []), ours.txid] };
}

/** The note with this transaction as the payment. One that the owner only named isn't ours. */
async function withTx(p, note, txid) {
  if (note.txid === txid) return lookForOurs(p, note);
  return lookForOurs(p, takeOver(note, txid)); // Junction41 knows of what came after ours
}
function takeOver(note, txid) {
  const { txid: before, at, expiryHeight, gone, earlier = [] } = note;
  const isOurs = before && note.state !== 'named' && !note.otherTxid;
  // One that ours took the place of: they have a coin in common, so ours can't be mined beside it, and nobody waits for it.
  const isBack = earlier.includes(txid);
  const ours = note.ours || (isOurs && !isBack ? { txid: before, at, expiryHeight, gone } : undefined);
  const others = isBack ? [...earlier.filter((id) => id !== txid), ...(isOurs ? [before] : [])] : earlier;
  return { ...note, txid, earlier: others.length ? others : undefined, isShielded: undefined, rawhex: undefined, expiryHeight: undefined, gone: undefined, reportedAt: undefined, refused: undefined, isFinal: undefined, toldAt: undefined, ours };
}

/** One that the payment in the note took the place of, and that the network knows after all; null if there is none. */
async function backFrom(p, { earlier = [] }) {
  for (const txid of [...earlier].reverse()) if (isThere((await look(p, txid)).st)) return txid;
  return null;
}
/** Then that one is the payment, and is reported. */
function isPaymentAgain(p, file, note, txid) {
  const now = { ...takeOver(note, txid), state: 'sent', isUnbooked: note.unbooked === txid || undefined, unbooked: undefined };
  soft(p, txid, 'payment note', () => writeNote(file, now));
  return reported(p, file, now, true);
}

/** The line for the spend limits that a send could not write is written by the next run. True if it still isn't. */
const stillUnbooked = (p, note) => (note.isUnbooked && !(p.recordSend && soft(p, note.txid, 'spend record', () => p.recordSend(note.txid))) ? true : undefined);

/** It did go out: what a send writes down, and one that was cut off could not. */
function wentOut(p, file, note, st) {
  const now = { ...note, state: 'sent', gone: undefined, ...(st === 'mined' ? { rawhex: undefined } : {}) };
  soft(p, note.txid, 'payment note', () => writeNote(file, now));
  if (note.state === 'sending' && p.recordSend) soft(p, note.txid, 'spend record', () => p.recordSend(note.txid));
  return now;
}

/** Somebody said no, and will again. Every other failure passes: no line, a session that is over or isn't taken, too many questions. */
const isRefusal = (e) => !e.passes && !sessionRefusal({ ok: false, error: e }) && (Boolean(e.why) || /^[A-Z][A-Z0-9_]+: /.test(e.message)
  || (e.statusCode >= 400 && e.statusCode < 500 && ![408, 429].includes(e.statusCode)));

/** What became of a payment whose transaction has a last block. Looks for it, sends that same one again, and counts how often it isn't known. */
async function findOut(p, file, note) {
  // Asked first, so that the answer about the transaction is at least as new.
  const height = await heightOf(p);
  const { st, both, silent } = await look(p, note.txid);
  if (isThere(st) || (st === 'no answer' && note.state === 'sent')) return reported(p, file, wentOut(p, file, note, st), true);
  const back = await backFrom(p, note);
  if (back) return isPaymentAgain(p, file, note, back);
  let why = note.rawhex ? 'it was sent again just now, and nobody confirmed that it arrived' : 'the network does not know it now';
  let noMore = null;
  let mayResend = Boolean(note.rawhex);
  let elsewhere = null;
  try { elsewhere = p.askPlatform ? await p.askPlatform() : null; } catch (e) {
    // Its first sentence says why. What comes after that is for somebody who hasn't paid.
    const [reason] = textOf(e, note).replace(/^[A-Z][A-Z0-9_]+: /, '').split(/\.(?:\s|$)/);
    why = `the network does not know it now, and it was not sent again: ${reason}`;
    if (isRefusal(e)) noMore = reason;
    mayResend = false;
  }
  if (elsewhere) return resume({ ...p, platformTxid: elsewhere }, file);
  if (mayResend) {
    const sent = await p.resend(note.rawhex).then(() => true, () => false);
    if (sent) return reported(p, file, wentOut(p, file, note), true);
  }
  // A refusal says nothing about the first sending. Only the chain does, once its last block is over.
  const now = { ...note, gone: countGone(note, both, height) };
  if (isDead(now)) now.rawhex = undefined;
  if (JSON.stringify(now) !== JSON.stringify(note)) writeNote(file, now);
  return waiting(p, now, why, height, { noMore, silent });
}

/** The command that a payment was sent with: only the same one can spend its coins again. */
const ownWay = (p, note) => `j41-dispatcher ${note.isShielded ? `pay-shielded ${p.buyer} ${p.jobId} --yes` : `pay ${p.buyer} ${p.jobId}`}`;

/**
 * A payment from a shielded note is sent again and reported in another way than one from the wallet, so the other command
 * doesn't touch it. It says which one goes on, or that a new payment is possible. Null if it is this command's own.
 */
async function ofOtherWay(p, note) {
  if (!note || note.broken || Boolean(note.isShielded) === Boolean(p.isShielded)) return null;
  const isUp = isThere((await look(p, note.txid)).st);
  if (p.platformTxid) return p.platformTxid === note.txid ? settledNote(note) : null; // as every other one that took the place of ours
  const own = ownWay(p, note);
  if (isDead(note) && !isUp) return waiting({ ...p, hint: { ...p.hint, again: `${own} --pay-again` } }, note, '', null);
  return {
    ok: false, code: 'PAY_PENDING', txid: note.txid || null, mayPayAgain: false,
    message: `A payment for ${told(p).what} ${note.isShielded ? 'from a shielded note' : 'from the wallet'} may have gone out${note.txid ? ` (transaction ${note.txid})` : ''}. Nothing was sent now. Do not pay in another way. What became of it says: ${own}`,
  };
}

async function resume(p, file) {
  const before = begun(file);
  const other = await ofOtherWay(p, before);
  if (other) return other;
  const left = before ? null : readNote(file); // one that Junction41 called refused, or that was to be replaced when this program was stopped
  if (p.platformTxid && (!before || before.broken) && !(left && left.earlier || []).includes(p.platformTxid)) {
    return { ok: false, code: 'PAY_ALREADY_SENT', txid: p.platformTxid, mayPayAgain: false,
      message: `Junction41 already has a payment for ${told(p).what} (transaction ${p.platformTxid}). Nothing was sent now.` };
  }
  if (!before) {
    const back = left && (p.platformTxid || await backFrom(p, left));
    return back ? isPaymentAgain(p, file, left, back) : null;
  }
  const settled = Date.now() - before.at >= SETTLE_MS;
  const soon = settled ? '' : '; it may still go through, so wait two hours';
  if (before.broken) return unknown(p, null, `its note ${file} cannot be read${soon}`, { mayPayAgain: settled });
  const note = await withTx(p, before, p.platformTxid || before.txid);
  if (note !== before) soft(p, note.txid, 'payment note', () => writeNote(file, note));
  if (p.platformTxid) return note.reportedAt ? settledNote(note) : reported(p, file, isTracked(note) ? wentOut(p, file, note) : note, true);
  if (isTracked(note)) return findOut(p, file, note);
  if (!note.txid) return unknown(p, null, `it was cut off while it was being sent${soon}`, { mayPayAgain: settled });
  const { st, silent } = await look(p, note.txid);
  // The one in place of ours is gone, and ours did go out: ours is the payment again.
  if (st === 'gone' && note.otherTxid && isThere(await seen(p.lookup, note.otherTxid))) return reported(p, file, { ...note, txid: note.otherTxid, otherTxid: undefined, state: 'sent' }, true);
  if (st === 'gone' && note.ours) {
    return { ok: false, code: 'PAY_UNKNOWN', txid: note.txid, mayPayAgain: false,
      message: `The network does not know the payment for ${told(p).what} (transaction ${note.txid}) any more, but another one of this machine, ${note.ours.txid}, may still go through. Nothing was sent now. Run this again in about an hour: ${told(p).report}` };
  }
  if (st === 'gone' && note.isFinal) {
    return { ok: false, code: 'PAY_UNKNOWN', txid: note.txid, mayPayAgain: false,
      message: `The payment for ${told(p).what} was sent before the last update of this program (transaction ${note.txid}), and the network does not know it (yet, or any more). Nothing was sent now. `
        + `A payment from back then has no last block, so it can still go through, and this program never pays for it a second time. What you can do: Run this again later: ${told(p).report}. It reports that transaction once the network knows it. `
        + 'If your wallet shows another transaction that paid for this, run it with --txid <id>. If it stays like this, show support this transaction, and do not pay in another way before they answer.' };
  }
  if (st === 'gone' && silent) return unknown(p, note.txid, `Junction41 does not know it (yet, or any more), and ${isByJunction41(p) ? 'it' : 'the Verus node that this computer asks'} did not answer. Until it does, no new one is sent${soon}`, { mayPayAgain: false });
  if (st === 'gone') return unknown(p, note.txid, `the network does not know it (yet, or any more)${soon}`, { mayPayAgain: settled });
  if (st === 'no answer' && note.state !== 'sent') return unknown(p, note.txid, 'it could not be looked up right now', { mayPayAgain: false });
  const r = await reported(p, file, note, true);
  return r.ok || note.state !== 'named' ? r : unknown(p, note.txid, `you named this transaction, and Junction41 did not take it: ${r.why}${soon}`, { mayPayAgain: settled });
}

/**
 * Junction41 has the whole payment: nothing is left to do but to forget the signed transaction, and to look for one of ours
 * beside it. null without a note.
 */
async function settlePayment(p) {
  const no = await takeOlder(p);
  if (no) return no;
  if (!begun(noteFile(p.dir, p.jobId))) return null;
  return ofJob(p, async (file) => {
    const before = begun(file);
    if (!before || before.broken) return { result: null };
    const note = await withTx(p, before, p.platformTxid || before.txid);
    if (isTracked(note)) wentOut(p, file, note, 'mined');
    else if (note !== before) writeNote(file, note);
    return { result: settledNote(note) };
  });
}

/**
 * For a folder's notes that somebody was told of: those with one of ours that did go out after all are to be told again. What
 * an older version had on file is in there afterwards, or the result says why nothing can be paid now.
 */
async function settleTold(p) {
  const no = await takeOlder(p);
  if (no) return no;
  for (const f of namesIn(p.dir).filter((name) => NOTE.test(name))) {
    const note = readNote(path.join(p.dir, f));
    if (note && note.ours && note.toldAt) await settlePayment({ ...p, jobId: f.slice(0, -5) });
  }
  return null;
}

/** Takes away what nobody needs two hours later: a signed transaction that Junction41 has on record, and half-written notes. Never in the way of a payment. */
async function tidyUp({ dir }) {
  const root = rootOf(dir);
  const isOld = (at) => Date.now() - at >= SETTLE_MS;
  const isDone = (note) => note && note.rawhex && note.reportedAt && isOld(note.at);
  try {
    for (const folder of [root, ...namesIn(root).filter((f) => OF_ONE_JOB.test(f)).map((f) => path.join(root, f))]) {
      for (const f of namesIn(folder)) {
        const at = path.join(folder, f);
        if (HALF.test(f) && isOld(fs.statSync(at).mtimeMs)) fs.rmSync(at, { force: true });
        if (!NOTE.test(f) || !isDone(readNote(at))) continue;
        await ofJob({ dir: folder, jobId: f.slice(0, -5), lockMs: 100 }, async (file) => {
          const note = readNote(file);
          if (isDone(note)) writeNote(file, { ...note, rawhex: undefined });
          return { result: null };
        });
      }
    }
  } catch { /* the next payment does it */ }
}

/** Finish a payment this machine already started for the job. null when there is none. */
async function resumeJobPayment(p) {
  const no = await takeOlder(p);
  if (no) return no;
  return readNote(noteFile(p.dir, p.jobId)) || p.platformTxid ? ofJob(p, async (file) => ({ result: await resume(p, file) })) : null;
}

/** The shielded note that an earlier payment for this job was taken from: the next one has to spend the same. Null if there is none. */
const noteOfPayment = ({ dir, jobId }) => leftBy(readNote(noteFile(dir, jobId))).fromNote || null;

/**
 * The payment that this machine sent for a job, or may have: {txid, isReported, isRefused, isShielded}. Null if there is none, or if it can
 * never go through any more. Sends and reports nothing. A result with `code` when it can't be said.
 */
async function paymentOnFile(p) {
  const no = await takeOlder(p);
  if (no) return no;
  const note = begun(noteFile(p.dir, p.jobId));
  return note && !isDead(note) ? { txid: note.txid || null, isReported: Boolean(note.reportedAt), isRefused: Boolean(note.refused), isShielded: Boolean(note.isShielded) } : null;
}

/**
 * What this computer paid for a job on top of its price, for more time, for reworks and for going on after a pause, whichever command or program did it: [{what, txid, amount, at}].
 * Only payments that went out for certain: Junction41 has them, or refused them.
 */
function paidOnTop({ dir, jobId }) {
  return [['more', extensionNotes(dir, jobId)], ['rework', reworkNotes(dir, jobId)], ['reactivation', reactivationNotes(dir, jobId)]].flatMap(([what, folder]) => namesIn(folder).filter((f) => NOTE.test(f))
    .map((f) => readNote(path.join(folder, f)))
    .filter((note) => note.txid && (note.reportedAt || note.refused) && !isDead(note))
    .map(({ txid, amount, at }) => ({ what, txid, amount, at })));
}

/**
 * The owner found the payment's transaction: look it up, report it, and keep it. One that Junction41 says belongs to
 * something else changes nothing here. One it does not take for another reason is kept as 'named': a plain pay reports it
 * again instead of paying, and --pay-again ends that. Sends nothing.
 */
async function adoptPayment({ txid, ...more }) {
  const p = { ...more, txid: String(txid || '').toLowerCase() };
  if (!HEX64.test(p.txid)) throw new Error('Not a transaction id');
  const no = await takeOlder(p);
  if (no) return no;
  return ofJob(p, async (file) => {
    const note = begun(file);
    const other = await ofOtherWay(p, note);
    if (other && !other.mayPayAgain) return { result: other };
    // One of ours that the network does not know makes room for the one that the owner found. It is not sent again for that.
    const isLost = note && (isTracked(note) || note.isFinal) && !p.platformTxid && await seen(p.lookup, note.txid) === 'gone';
    if (!isLost && (p.platformTxid || (note && note.state === 'sent' && note.txid))) {
      const r = await resume(p, file);
      if (!r.mayPayAgain) return { result: r };
    }
    const base = note && !note.broken ? note : { v: 1, jobId: p.jobId, buyer: p.buyer, outputs: null, amount: p.amount, legs: p.legs, txid: null, ...leftBy(readNote(file)) };
    const keepName = (refused) => { if (!note || note.state === 'named') writeNote(file, { ...base, txid: p.txid, state: 'named', at: Date.now(), refused }); };
    const st = await seen(p.lookup, p.txid);
    if (!isThere(st)) {
      keepName();
      return { result: unknown(p, p.txid, st === 'gone' ? 'the network does not know it' : 'it could not be looked up right now', { mayPayAgain: false }) };
    }
    const kept = { ...await withTx(p, base, p.txid), state: 'sent', at: Date.now() };
    try {
      await report(p, p.txid);
    } catch (e) {
      const why = textOf(e, base).replace(/\.$/, '');
      const no = { ok: false, code: 'PAY_NOT_REPORTED', txid: p.txid, mayPayAgain: false };
      if (NOT_THIS.has(e && e.code)) return { result: { ...no, message: `Junction41 refused transaction ${p.txid} for ${told(p).what}: ${why}. Nothing was changed or sent. Check the id in your wallet.` } };
      keepName(REFUSED.has(e && e.code) ? e.code : undefined);
      return { result: { ...no, message: `Junction41 did not take the report of transaction ${p.txid}: ${why}. Nothing was sent. If the id is right, do not pay again: run the same command again later. If it is wrong, run it with the right one.` } };
    }
    return { result: await done(p, file, kept, true) };
  });
}

/** Each part of a payment names an address and an amount. */
const saysWhom = (outputs) => Array.isArray(outputs) && outputs.length > 0 && outputs.every((o) => typeof o?.address === 'string' && o.address && Number.isFinite(o.amount) && o.amount > 0);

/**
 * Pay a job. Throws only when nothing was sent. `outputs`: [{address, amount}], what goes to whom. `stamps` is the agent's wallet stamp { load, save, clear, lockPath }: it
 * keeps every other spend of this wallet waiting. `recordSend(txid | null)` writes the spend ledger; null is a payment
 * that may be live. `unsent()` is called if this call sent nothing: the place that the spend gate took is given back. `again` sends a new payment in place of one that can never go through; `mayPayTwice`: also if it can spend no
 * coin of that one, by the owner's word; `force` ignores the stamp.
 * `askPlatform` gives the transaction Junction41 has for this payment by now: it may have been paid on the website or a phone.
 * `seenNow` gives the one that it has seen on the chain and that waits for its block (paymentSeen in hire-pay.js). Neither is paid beside, whatever was said.
 * `send(onBuilt, {spendOneOf})` hands the signed transaction to onBuilt before it leaves, and spends one of these coins if there
 * are any (the SDK's option); `resend(rawhex)` sends the same one again, and `node` is the Verus node that this computer asks:
 * {height(), lookup(txid), lookAt} (seller-address.js, ownNode). `isShielded`: it is paid from a shielded note (hire-shield-run.js), not
 * from the wallet, and `fromNote` says from which. `stamps.bring(sats)`, where there is one: see walletStamps of cli.js. A caller without `resend` has a `send` that doesn't name its transaction.
 */
async function payJobOnce(p) {
  let mayHaveLeft = false;
  try {
    if (!saysWhom(p.outputs)) throw Object.assign(new Error('This program lost whom to pay and how much, so nothing was sent. Bring it up to date and try again.'), { code: 'PAY_NO_OUTPUTS' });
    return await payOnce({ ...p, leaves: () => { mayHaveLeft = true; } });
  } finally {
    if (!mayHaveLeft && p.unsent) soft(p, null, 'that nothing was sent', p.unsent);
  }
}

async function payOnce(p) {
  await tidyUp(p);
  const no = await takeOlder(p);
  if (no) return no;
  return ofJob(p, async (file) => {
    const earlier = await resume(p, file);
    if (earlier && !(p.again && earlier.mayPayAgain)) return { result: earlier };
    const later = p.isShielded ? null : await p.stamps.bring?.(Number(sumOf(p.outputs)));
    if (later) return { result: { txid: null, ...later } };
    const inWallet = async () => {
      const paidElsewhere = p.askPlatform ? await p.askPlatform() : null;
      if (paidElsewhere) return { refused: await resume({ ...p, platformTxid: paidElsewhere }, file) };
      const onItsWay = await p.seenNow?.();
      return onItsWay ? { refused: seenAlready(p, onItsWay) } : send(p, file, Boolean(earlier));
    };
    const r = p.stamps.lockPath ? await locked(p.stamps.lockPath, p.lockMs || 2000, inWallet) : await inWallet();
    if (r === null) return { result: busy('Another payment is leaving this wallet right now.', p.stamps.lockPath) };
    if (r.refused) return { result: r.refused };
    const end = r.unclear || await reported(p, file, r.note, false);
    if (!r.unsaved.length) return { result: end };
    // The money left, and something here doesn't know it. That is no success, whatever Junction41 has.
    return { result: {
      ...end, ok: false, code: end.ok ? 'PAY_LOCAL_WRITE_FAILED' : end.code, txid: end.txid, recorded: end.ok, mayPayAgain: false,
      message: `${end.ok ? `The payment for ${told(p).what} went out (transaction ${end.txid}), and Junction41 has it on record.` : end.message} But this machine could not write down: ${r.unsaved.join(', ')}. Do not pay again, and keep this transaction id.`,
    } };
  });
}

/** Why nothing is paid beside a payment that Junction41 has seen and that waits for its block, or that it can't place (paymentSeen in hire-pay.js). */
function seenAlready(p, { txid, side, unplaced = null }) {
  const { what, report: lookAgain } = told(p); // never `hire`: that would order once more
  if (unplaced) return { ok: false, code: 'PAY_UNPLACED', txid, mayPayAgain: false, message: unplacedWords(unplaced, what, 'Nothing was sent now.') };
  return {
    ok: false, code: 'PAY_ALREADY_SENT', txid, mayPayAgain: false, retryable: true,
    message: `${side === 'fee' ? `Junction41's part for ${what} is paid already` : `There is a payment for ${what} already`} (transaction ${txid}). It waits for its block, and counts then. Nothing was sent now. To look again in a few minutes: ${lookAgain}`,
  };
}

/** False if it failed, which is said. */
function soft(p, txid, what, fn) {
  try { fn(); return true; } catch (e) {
    console.error(`[pay] ${told(p).what}: ${what} not saved (${e.message}); transaction ${txid || 'unknown'}`);
    return false;
  }
}

/**
 * The payments that a new one must not be mined beside, as [{file, note}], this job's own first. An extension or a rework whose
 * payment is dead is bought anew under another id, so those of the same job count too, until another payment has spent a coin of them.
 */
function toShutOut(p, file) {
  const own = readNote(file);
  const all = kindOf(p.dir) === 'job' ? [] : namesIn(p.dir).filter((f) => NOTE.test(f)).map((f) => path.join(p.dir, f)).filter((f) => f !== file)
    .map((f) => ({ file: f, note: readNote(f) })).filter(({ note }) => note && note.coins);
  const isOut = ({ note }) => !all.some((o) => !isDead(o.note) && o.note.state !== 'building' && o.note.coins.some((c) => note.coins.includes(c)));
  return [
    // A transaction that is there has coins; if they can't be read, none will do.
    ...(own && !own.broken && (own.coins || isTracked(own)) ? [{ file, note: { ...own, coins: own.coins || [] } }] : []),
    ...all.filter((o) => (isDead(o.note) || o.note.state === 'building') && isOut(o)),
  ];
}

/** No coin of the earlier payment can be spent again: most likely they are spent, or they hold another currency too, which a payment would lose. */
const isNotPlain = (e) => e?.code === 'COIN_NOT_PLAIN';
const isNotSpendable = (e) => e?.code === 'COIN_NOT_SPENDABLE' || isNotPlain(e);

/** No coin of an earlier payment can be spent again. What that means for the buyer's money, and what the other way risks. */
function cannotReplace(p, { txid, note, failure }) {
  const t = told(p);
  const no = (why) => ({
    ok: false, code: 'PAY_COINS_SPENT', txid: txid || null, mayPayAgain: false,
    message: `A new payment for ${t.what} has to spend a coin of the first one${txid ? ` (transaction ${txid})` : ''}, so that only one of the two can ever go through, and it can't: ${why}`,
  });
  const risk = `${t.again.replace(/ --pay-again$/, '')} --pay-again --risk-paying-twice. That one doesn't shut the first one out: if the first one goes through as well, you pay twice.`;
  if (Boolean(note.isShielded) !== Boolean(p.isShielded)) {
    return no(`that one was paid ${note.isShielded ? 'from a shielded note' : 'from the wallet'}. Nothing was sent now. Send the new one the same way: ${ownWay(p, note)} --pay-again. To pay in this way all the same: ${risk}`);
  }
  if (isNotPlain(failure)) return no(`they hold another currency too, which a payment would lose. Nothing was sent now. By what Junction41 says they aren't spent, so the first one hasn't gone through. To pay from your other coins: ${risk}`);
  const why = note.coins.length === 0 ? 'this computer can\'t read which coins it spent.' : p.isShielded ? 'its shielded note isn\'t the one that would be spent now.' : 'Junction41 says that they are spent.';
  return no(`${why} Nothing was sent now. Most likely the first payment went through. Look at your wallet's transactions: if it is there, or another one that paid for this, run: ${t.report} --txid <id>. `
    + `If there is none, the coins were spent on something else, and the first payment can never go through. Only then: ${risk}`);
}

async function send(p, file, replaces) {
  const { dir, jobId, stamps, kind = 'hire-pay' } = p;
  const tip = p.resend ? await heightOf(p) : null;
  if (p.resend && tip === null) {
    return { refused: { ok: false, code: 'PAY_NOT_CHECKED', txid: null, retryable: !p.node?.refused,
      message: p.node?.refused ? `How far the chain is couldn't be checked: ${p.node.refused}. Nothing was paid.`
        : isByJunction41(p) ? 'How far the chain is couldn\'t be checked: Junction41 did not answer. Nothing was paid. Try again in a few minutes.'
          : `How far the chain is couldn't be checked: the Verus node that this computer asks did not answer. Nothing was paid. Try again in a few minutes. ${ifItStays(p)}` } };
  }
  const held = stamps.load();
  if (!(replaces && held && held.jobId === jobId)) {
    const plan = planHirePayment({ pending: held, now: Date.now(), force: Boolean(p.force) });
    if (!plan.ok) return { refused: { ok: false, code: plan.code, txid: null, retryable: true, message: plan.reason, why: plan.why } };
  }
  const last = readNote(file);
  const others = p.resend ? toShutOut(p, file) : [];
  /** What they all have in common: a payment that spends one of these can't be mined beside any of them. Null: there are none. */
  const coins = others.length ? others.map((o) => o.note.coins).reduce((a, b) => a.filter((c) => b.includes(c))) : null;
  /** Their transactions, the last one first. */
  const theirs = others.flatMap(({ note: { txid, state, earlier = [] } }) => [...(txid && state !== 'named' ? [txid] : []), ...[...earlier].reverse()]);
  const before = last && !last.broken && last.txid && last.state !== 'named' ? [last.txid] : [];
  const earlier = [...(leftBy(last).earlier || []), ...before];
  const note = { v: 1, jobId, buyer: p.buyer, isShielded: p.isShielded || undefined, ...leftBy(last), earlier: earlier.length ? earlier : undefined, outputs: p.outputs, amount: p.amount, legs: p.legs, state: p.resend ? 'building' : 'sending', txid: null, at: Date.now() };
  // The old note is kept beside the new one, and there is no moment with no note.
  const old = replaces ? path.join(dir, `${jobId}.before-${retired(dir, jobId).length + 1}`) : null;
  if (old) fs.linkSync(file, old);
  let hasLeft = false;
  const putBack = () => {
    if (hasLeft) {
      // Junction41 says that it refused it, and has it. So it leaves behind what every payment does, and counts for nothing else.
      const was = old ? readNote(old) : null;
      const kept = was && !was.broken ? was : { v: 1, jobId, buyer: p.buyer, isShielded: note.isShielded, outputs: null, state: 'building', txid: null, at: note.at };
      writeNote(file, { ...kept, coins: note.coins, fromNote: note.fromNote, earlier: [...(kept.earlier || []), note.txid], unbooked: note.txid });
      if (kept === was) fs.rmSync(old, { force: true });
      return;
    }
    if (!old) { if (leftBy(last).coins) writeNote(file, last); else fs.rmSync(file, { force: true }); return; }
    fs.renameSync(old, file); // does nothing where both are still the same file
    fs.rmSync(old, { force: true });
  };
  try { writeNote(file, note, { first: !fs.existsSync(file) }); } catch (e) { putBack(); throw e; }
  const stamp = (txid) => stamps.save({ txid, at: Date.now(), kind, amount: p.amount, jobId, what: told(p).what, finish: told(p).report });
  const undo = () => {
    putBack();
    const now = stamps.load();
    if (!now || now.jobId !== jobId) return; // another payment's stamp
    if (held) stamps.save(held); else stamps.clear();
  };
  // Without a transaction nothing has left, so nothing holds the wallet: a run that is cut off here leaves no trace that counts.
  if (!p.resend) { try { stamp(null); } catch (e) { undo(); throw e; } }
  let isAlone = false; // by the owner's word: it shuts none of them out
  // A throw in here keeps the transaction from leaving.
  const onBuilt = (txid, { rawhex, expiryHeight }) => {
    const spent = coinsIn(rawhex);
    const shared = coins && !isAlone ? spent.filter((c) => coins.includes(c)) : spent;
    if (coins && !isAlone && shared.length === 0) throw Object.assign(new Error('The new payment spends no coin of the first one.'), { code: 'COIN_NOT_SPENDABLE' });
    // Without a last block nobody could ever say that it is dead.
    if (!(Number.isInteger(expiryHeight) && expiryHeight > 0)) throw Object.assign(new Error('Junction41 did not say how far the chain is. Try again in a few minutes.'), { passes: true });
    // Junction41 names it. One that is far off would let a payment go through years from now.
    if (expiryHeight > tip + OPEN_BLOCKS) throw Object.assign(new Error(`Junction41 says that the chain is ${expiryHeight - tip - OPEN_BLOCKS} blocks or more ahead of ${isByJunction41(p) ? 'what it said just before' : 'the Verus node that this computer asks'}. Try again in a few minutes. If it stays like this, tell support.`), { passes: true });
    Object.assign(note, { state: 'sending', txid, rawhex, expiryHeight, coins: shared, fromNote: p.fromNote });
    if (isAlone) { // both may go out, and the owner must hear if they did
      const [{ note: { at, expiryHeight } }] = others;
      Object.assign(note, { earlier: undefined, ours: theirs.length ? { txid: theirs[0], before: theirs.slice(1), at, expiryHeight, isBeside: true } : undefined });
    }
    writeNote(file, note);
    if (isAlone) for (const o of others) if (o.file !== file) writeNote(o.file, { ...o.note, coins: undefined }); // the owner gave them up
    stamp(txid);
    hasLeft = true;
    p.leaves();
  };
  let sent;
  let failure = null;
  try {
    const go = async () => p.send(onBuilt, coins && !isAlone ? { spendOneOf: outpoints(coins) } : {});
    sent = sendOutcome(await go().catch((e) => {
      if (!(coins && isNotSpendable(e) && p.mayPayTwice)) throw e;
      isAlone = true;
      return go();
    }), null);
  } catch (e) {
    if (note.rawhex && e && e.message) e.message = textOf(e, note);
    sent = sendOutcome(null, e);
    if (!sent) {
      undo();
      if (coins && !hasLeft && isNotSpendable(e)) return { refused: cannotReplace(p, { txid: theirs[0], note: others[0].note, failure: e }) };
      if (coinsWait(e)) return { refused: { ok: false, code: 'PAY_PENDING', txid: null, retryable: true, message: e.message } };
      throw e;
    }
    failure = e;
  }
  // From here the money may be gone: nothing below may hide that.
  p.leaves();
  const txid = sent.txid || note.txid;
  const unsaved = [];
  const save = (what, fn) => soft(p, txid, what, fn) || !unsaved.push(what);
  const isBooked = !p.recordSend || save('the line for the spend limits', () => p.recordSend(txid));
  const after = { ...note, state: txid && !failure ? 'sent' : 'unclear', txid, isUnbooked: isBooked ? undefined : true };
  save('its payment note', () => writeNote(file, after));
  if (txid) save('the wallet stamp', () => stamp(txid));
  const why = failure ? failure.message : 'the answer to the broadcast named no transaction';
  if (note.rawhex && failure) return { unsaved, unclear: waiting(p, after, why, await heightOf(p)) };
  if (failure || !txid) return { unsaved, unclear: unknown(p, txid, why, { mayPayAgain: false, sentNow: true }) };
  return { unsaved, note: after };
}

module.exports = { payJobOnce, seenAlready, resumeJobPayment, adoptPayment, settlePayment, settleTold, paymentOnFile, paidOnTop, noteOfPayment, openPayments, markTold, attemptsOf, extensionNotes, reworkNotes, reactivationNotes, isTracked, besides, othersOf };
