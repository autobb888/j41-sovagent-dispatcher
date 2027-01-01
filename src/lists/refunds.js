'use strict';
/**
 * Refunds that wait for somebody, or that may have been sent: what `refunds list` prints, as data. Only files are read, so it says the
 * same with the dispatcher running and without.
 */
const fs = require('node:fs');
const path = require('node:path');
const { readRefundLedger } = require('../refund-ledger');
const { loadDisputeReports, reportAgeMs: disputeAgeMs, STALE_DISPUTE_REPORT_MS } = require('../dispute-refund-reports');
const { loadStrandedReports, reportAgeMs, STALE_REPORT_MS } = require('../stranded-refunds');
const { OWN_NODE } = require('../chain-rpc');
const { ownerPaysText } = require('../hosting/refunds');
const { DEAD_AFTER_BLOCKS } = require('../payment-expiry');
const { isShareOpen } = require('../refund');
const { untrusted } = require('../untrusted');

const LOCKS = 'refund-locks';
const OPEN = ['pending_approval', 'needs_review', 'approved', 'owner_pays'];
const TXID = /^[0-9a-f]{64}$/i;

const markerPath = (dir, key) => path.join(dir, LOCKS, `${String(key).replace(/[^A-Za-z0-9._-]/g, '_')}.inflight.json`);

/** What was noted before a refund was sent whose end isn't known. null: there is none. One that can't be read still says that there may be a payment. */
function readMarker(dir, key) {
  try { return JSON.parse(fs.readFileSync(markerPath(dir, key), 'utf8')); } catch (e) {
    return e.code === 'ENOENT' ? null : { unreadable: true, error: String(e.message).slice(0, 200) };
  }
}

/** The transaction that a marker is about: the one that its send named, or the one that was signed for it. Null where nobody can say. */
function txidIn(m) {
  if (TXID.test(m?.txid ?? '')) return m.txid;
  if (!m?.rawhex) return null;
  try { return require('../signer/ask-node').idOf(m.rawhex); } catch { return null; }
}

/** Is what was signed for it here, and can it still get into a block? Then no other transaction takes its place. */
const canStillPay = (m) => Boolean(m?.rawhex) && !m.isOver && txidIn(m) !== null;

/**
 * Was it sent, and waits for a block? It counts once one has it, and goes on by itself. One that can't get there any more, or whose money something else
 * spent, needs a person, and so does one of an older version, whose signed transaction isn't here: nobody could say when that one is over.
 */
const isOnItsWay = (m) => canStillPay(m) && Boolean(m.sentAt) && !m.spentAt;

/** The keys of markers that no entry of the queue belongs to: what is left where the queue was lost. */
function markersWithout(dir, keys) {
  let names = [];
  try { names = fs.readdirSync(path.join(dir, LOCKS)); } catch { /* there are none */ }
  return names.filter((f) => f.endsWith('.inflight.json')).map((f) => {
    const name = f.slice(0, -'.inflight.json'.length);
    const is = readMarker(dir, name);
    return typeof is?.jobId === 'string' && is.jobId ? is.jobId : name; // the name of a file can't hold a colon
  }).filter((key) => !keys.has(key));
}

/** What was signed for a refund that counts already: its block can still be replaced, so it is kept until it is deep enough (lookAtKeptRefunds in cli.js). */
const keptPath = (dir, key) => markerPath(dir, key).replace(/\.inflight\.json$/, '.kept.json');
/** All of them. `goneAt`: no block has it any more. */
function keptRefunds(dir) {
  let names = [];
  try { names = fs.readdirSync(path.join(dir, LOCKS)); } catch { /* there are none */ }
  return names.filter((f) => f.endsWith('.kept.json')).flatMap((f) => {
    try { return [JSON.parse(fs.readFileSync(path.join(dir, LOCKS, f), 'utf8'))]; } catch { return []; }
  }).filter((is) => typeof is?.jobId === 'string' && is.rawhex && txidIn(is));
}
/** Is there something to say of one that counts? No block has it any more, or Junction41 and the node that is asked here don't agree on it. */
const isNews = (is) => Boolean(is.goneAt || is.differs);
/** Those of them, as items of the list. Where one of the two shows it in a block, it isn't lost. */
const lostBlocks = (dir) => keptRefunds(dir).filter(isNews).map((is) => itemOf(is.jobId, is.isOver && !isUnsettled(is) ? 'lost' : 'on_its_way', {
  jobId: jobOf(is.jobId, is), agentId: is.agentInfoId, amount: is.amount, currency: is.currency, buyer: is.buyerAddress, since: is.goneAt ?? is.differs.since, txid: txidIn(is),
}, { txid: txidIn(is), isCounted: true, differs: is.differs }));

/**
 * Which of the queue is shown: what waits, what is blocked, and markers without an entry.
 * @param {Record<string, object>} entries @param {(key: string) => object|null} markerOf
 */
function choose(entries, markerOf, { all = false } = {}) {
  const rows = Object.entries(entries).map(([jobId, entry]) => ({ jobId, ...entry }));
  const blocked = rows.filter((e) => markerOf(e.jobId) !== null);
  const isBlocked = new Set(blocked.map((e) => e.jobId));
  return { blocked, isBlocked, visible: all ? rows : rows.filter((e) => isBlocked.has(e.jobId) || OPEN.includes(e.status)) };
}

const run = (what) => `j41-dispatcher refunds ${what}`;
const said = (v, most = 300) => untrusted(v ?? '', most);

/**
 * `differs`, in a marker or in what is kept of a refund: since when Junction41 and the node that is asked here don't say the same of its transaction. `who`
 * shows it in a block: 'junction41' or 'node'. Null: the node doesn't answer. `why`: config.toml names none that could.
 * One of them is often a block behind the other. So a person hears it at the second look of a running dispatcher, which looks every 5 minutes.
 */
const OFTEN_OVER_MS = 4 * 60_000;
const isYoursNow = ({ since, why }) => Boolean(why) || Date.now() - since >= OFTEN_OVER_MS;
/** Where one of the two shows it in a block it isn't over, whatever was noted before. */
const isUnsettled = ({ differs, isOver }) => Boolean(differs && (differs.who || !isOver));
function differsText(differs, txid) {
  const { who, node, since, why, isOwn } = differs;
  const Node = `${node[0].toUpperCase()}${node.slice(1)}`;
  const at = `since ${(isoOf(since) ?? '').slice(0, 16).replace('T', ' ')} UTC`;
  const [is, helps] = who === 'junction41' ? [`Junction41 shows ${txid} in a block, and ${node} doesn't, ${at}`, null]
    : who === 'node' ? [`${Node} shows ${txid} in a block, and Junction41 doesn't, ${at}`, 'If it stays so, tell Junction41.']
    : why ? [`Whether a block has ${txid} can't be seen: ${why}`, 'Mend that in config.toml, and start the dispatcher again.']
    : [`${Node} hasn't answered ${at}, so nobody can say whether a block has ${txid}`, null];
  return `${is}. Until both say the same it stays as it is here, and nothing else is sent for it. ${
    isYoursNow(differs) ? helps ?? `If it stays so, ${isOwn ? OWN_NODE : 'name another Verus node as rpc_url under [chain] in config.toml, and start the dispatcher again'}.` : 'That is usual for a few minutes.'}`;
}

/** What is to be done: `do` is the command, `isYours` says that it goes on only with a person. */
function stepOf(state, key, { reason, txid, txids, isByHand, isKept, isAtOwnNode, isOver, spentAt, owner, isCounted, sees, differs, isShareOpen: isOpen, same, sentAs } = {}) {
  if (isUnsettled({ differs, isOver }) && (state === 'blocked' || state === 'on_its_way')) return { isYours: isYoursNow(differs), text: differsText(differs, txid), do: null };
  switch (state) {
    case 'blocked': return isOver ? { isYours: true, text: `It was signed as ${txid}, and that one can't be mined any more, so it isn't sent again. Unblock it, and the refund is sent anew.`, do: run(`unblock ${key}`), or: run(`report ${key} <txid>`) }
      : spentAt ? { isYours: true, text: `Something else spent the money that ${txid} was to pay with, so that one can't go through. From block ${spentAt + DEAD_AFTER_BLOCKS} on (one comes about every minute) unblock it, and the refund is sent anew.`, do: run(`unblock ${key}`) }
      : isKept && TXID.test(txid ?? '')
      ? { isYours: false, text: `${isAtOwnNode ? 'It is on its way from your own Verus node' : 'It was signed'} as ${txid}, and no block has it yet. Until one has, the same transaction is sent again by itself. Then it counts as refunded, and is noted. There is nothing for you to do.`, do: null }
      : TXID.test(txid ?? '')
      ? { isYours: true, text: `It was sent as ${txid}, and the chain doesn't show that yet. It is noted by itself once it does.`, do: run(`report ${key} <txid>`) }
      : { isYours: true, text: 'It may have been sent, and nobody can say. Look at that address on the chain. If the money arrived, report it; if it didn\'t, unblock it, and it is sent again.', do: run(`report ${key} <txid>`), or: run(`unblock ${key}`) };
    case 'on_its_way': return { isYours: false, text: isCounted ? `It was refunded as ${txid}, and no block has that one now: the chain can still replace its newest blocks. The same transaction is sent again by itself until a block has it.` : `It was sent as ${txid}, and no block has it yet. Until one has, the same transaction is sent again by itself. Then it counts as refunded, and is noted.`, do: null };
    case 'lost': return { isYours: true, text: `It was refunded as ${txid}. The chain replaced the block that had it, and no other one can have it any more. First look on the chain whether the buyer has the money. If not, pay them yourself, and note that transaction here.`, do: run(`report ${key} <txid>`) };
    case 'pending_approval': return isOpen ? { isYours: true, text: `This hire promises no share of its price, so you say how much goes back: the amount here is the most.${reason ? ` ${said(reason)}` : ''}`, do: run(`approve ${key} --refund-percent <1-100>`), or: run(`reject ${key}`) } : { isYours: true, text: `It waits for your yes.${reason ? ` ${said(reason)}` : ''}`, do: run(`approve ${key}`), or: run(`reject ${key}`) };
    case 'held': if (same?.rejected) return { isYours: true, text: `It is held: ${said(reason, 400)}. If you paid it by hand, report that transaction. If the buyer doesn't have it, approve this one by its id.`, do: run(`report ${key} <txid>`), or: run(`approve ${key}`) };
      if (same) return { isYours: !same.txid, text: `It is held: ${said(reason, 400)}. Nothing is sent for it a second time.`, do: same.txid ? null : run(`report ${key} <txid>`) };
      return { isYours: true, text: `It is held: ${said(reason, 400)}. It is asked about again by itself. Only if you know that you were paid, and that this address is the buyer's, send it anyway.`, do: run(`approve ${key} --pay-unconfirmed`), or: run(`reject ${key}`) };
    case 'maybe_paid': return { isYours: true, text: `${said(reason, 1000)}. Nothing is sent meanwhile. Look at it on the chain. If it paid this refund, report it. If it didn't, say so at a terminal, and the refund goes out.`, do: run(`report ${key} ${txids.length === 1 ? said(txids[0], 64) : '<txid>'}`), or: run(`approve ${key}`) };
    case 'needs_review': return { isYours: true, text: `This program can't send it.${reason ? ` ${said(reason)}` : ''} Pay it yourself, and report the transaction.`, do: run(`report ${key} <txid>`), or: run(`reject ${key}`) };
    case 'owner_pays': return { isYours: false, text: `${ownerPaysText(said(owner || 'Its owner', 100))} There is nothing for you to pay. Take it off this list with: ${run(`reject ${key}`)}`, do: null, or: run(`reject ${key}`) };
    case 'approved': return { isYours: false, text: 'You said yes, and it goes out by itself.', do: null };
    case 'not_recorded': return { isYours: false, text: `It was sent as ${said(txid, 64)}, and Junction41 hasn't noted that yet. It is told again by itself.`, do: null };
    case 'not_found': return { isYours: true, text: `It was sent as ${said(txid, 64)}, and Junction41 still hasn't noted that. Look for the transaction on the chain: if it isn't there, the buyer wasn't paid. Then pay them, and report that transaction.`, do: run(`report ${key} <txid>`) };
    case 'not_accepted': return { isYours: true, text: `It was paid as ${said(txid, 64)}, and Junction41 doesn't take that as this refund (${said(reason)}). Look at the transaction, and report the right one.`, do: run(`report ${key} <txid>`), ...(isByHand && { or: run(`approve ${key}`) }) };
    default: return { isYours: false, text: state === 'refunded' ? (sentAs ? `It went back as ${said(sentAs)}.` : sees ? `You said that the buyer was paid with ${said(txid, 64)}. What the chain shows: ${said(sees)}.` : 'It was sent.') : state === 'rejected' ? `You said no.${reason ? ` ${said(reason)}` : ''}` : 'This program doesn\'t know this state.', do: null };
  }
}

const isoOf = (at) => (Number.isFinite(new Date(at ?? NaN).getTime()) ? new Date(at).toISOString() : null);

function itemOf(key, state, more, about) {
  return {
    key, jobId: more.jobId ?? null, agentId: more.agentId ?? null, state, amount: more.amount == null ? null : String(more.amount), currency: more.currency ?? null,
    buyer: more.buyer ? said(more.buyer, 60) : null, buyerName: more.buyerName ? said(more.buyerName, 40) : null, who: more.who ?? more.buyer ?? null, since: isoOf(more.since), txid: TXID.test(more.txid ?? '') ? more.txid : null, ...stepOf(state, key, about),
  };
}

/** The job that a refund is for. A stranded payment has a key of its own, and so has what was paid on top of a hire. */
const jobOf = (key, e) => (String(key).startsWith('stranded:') ? e.strandedJobId ?? null : e.part?.jobId ?? key);

/**
 * @param {object} o
 * @param {string} o.dir - the dispatcher's folder
 * @param {boolean} [o.all] - those that are over too
 * @returns {{items: object[], next: null, notAsked: {what: string, why: string}[]}}
 */
function collect({ dir, all = false }) {
  const items = [];
  const notAsked = [];
  const file = path.join(dir, 'pending-refunds.json');
  const ledger = readRefundLedger(file, path.join(dir, 'refunded-jobs.json'));
  if (!ledger) notAsked.push({ what: 'the refunds that wait', why: `${file}, or refunded-jobs.json beside it, can't be read. Put it back from a copy` });
  const entries = ledger?.entries ?? {};
  const markerOf = (key) => readMarker(dir, key);
  const { isBlocked, visible } = choose(entries, markerOf, { all });
  const lost = lostBlocks(dir);
  for (const e of visible) {
    if (lost.some(({ key }) => key === e.jobId)) continue;
    const marker = isBlocked.has(e.jobId) ? markerOf(e.jobId) : null;
    items.push(itemOf(e.jobId, marker ? (e.status === 'approved' && isOnItsWay(marker) ? 'on_its_way' : 'blocked') : e.held?.txids ? 'maybe_paid' : e.held ? 'held' : e.status ?? 'unknown', {
      jobId: jobOf(e.jobId, e), agentId: e.agentInfoId, amount: marker?.amount ?? e.refundAmount, currency: marker?.currency ?? e.orphan?.currency, buyer: marker?.buyerAddress ?? e.buyerAddress, buyerName: e.buyerDisplayName, who: e.orphan?.buyerVerusId, since: e.enqueuedAt, txid: txidIn(marker) ?? e.refundTxid,
    }, { same: e.held?.same ? e.held : null, sentAs: e.sentAs, reason: e.held?.reason ?? (e.status === 'rejected' ? e.rejectedReason : e.reason), isShareOpen: isShareOpen(e), txid: txidIn(marker) ?? e.refundTxid, sees: e.onYourWord?.sees, isKept: Boolean(marker?.rawhex), isAtOwnNode: marker?.isAtOwnNode, isOver: Boolean(marker?.isOver), spentAt: marker?.spentAt, txids: e.held?.txids, owner: e.ownerName ?? e.owner, differs: marker?.differs }));
  }
  items.push(...lost);
  for (const key of markersWithout(dir, isBlocked)) {
    const m = markerOf(key) ?? {};
    items.push(itemOf(key, 'blocked', { jobId: jobOf(key, m), amount: m.amount, currency: m.currency, buyer: m.buyerAddress, since: m.at, txid: txidIn(m) }, { txid: txidIn(m) }));
  }
  for (const [load, name, isLate] of [
    [loadStrandedReports, 'stranded-reports.json', (r) => reportAgeMs(r) >= STALE_REPORT_MS], [loadDisputeReports, 'dispute-refund-reports.json', (r) => disputeAgeMs(r) >= STALE_DISPUTE_REPORT_MS],
  ]) {
    let reports = {};
    try { reports = load(path.join(dir, name)); } catch (e) { notAsked.push({ what: 'refunds that were sent', why: e.message }); }
    for (const [key, r] of Object.entries(reports)) {
      items.push(itemOf(key, r.refusedAt ? 'not_accepted' : isLate(r) ? 'not_found' : 'not_recorded', {
        jobId: jobOf(key, { ...r, strandedJobId: r.strandedJobId ?? r.jobId }), agentId: r.agentInfoId, amount: r.amount, currency: r.currency, since: r.queuedAt, txid: r.txid,
      }, { txid: r.txid, reason: r.refusedMessage ?? r.refusedCode, isByHand: r.byHand }));
    }
  }
  return { items, next: null, notAsked };
}

module.exports = { canStillPay, collect, choose, differsText, isNews, isOnItsWay, isUnsettled, isYoursNow, keptPath, keptRefunds, lostBlocks, readMarker, markerPath, markersWithout, txidIn };
