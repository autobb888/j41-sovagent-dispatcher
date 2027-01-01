'use strict';
/**
 * What waits for the owner, from everywhere: purchases that programs of theirs want to make, reviews that these wrote, refunds, hires that are held back, disputes,
 * orders that nobody has paid, data that is paid and not opened, wallets that are empty, sovagents from whom nobody can order, VerusIDs that buy and that nobody can take back, and the Verus node. Complaints whose time to
 * answer is over come first (`isOverdue`), then money that waits, then what has a deadline.
 *
 * An empty list doesn't mean that all is well: `notAsked` names what couldn't be looked at.
 */
const fs = require('node:fs');
const path = require('node:path');
const { amount8 } = require('@junction41/sovagent-sdk/dist/packs/index.js');
const { nobodyTakesBack } = require('../buying/attention');
const { unopened, listPurchases } = require('../data-purchases');
const { isRented, workOrUse } = require('../door/access');
const { createBook } = require('../door/book');
const { feeOn, fixed, satsOf } = require('../door/money');
const { idOf: reviewIdOf } = require('../door/reviews');
const { createRuleSpend } = require('../harness-buylist');
const { guestIn } = require('../hosting/guest');
const { doorTime, junction41Number } = require('../junction41-rules');
const { sayNoToAgain, whatCloses } = require('../hire-terms');
const { createPacksStore } = require('../orders/packs-store');
const { choiceOf, NOT_INVITED } = require('../not-invited');
const { NOT_REDONE, adviceFor } = require('../send-back');
const { complainWith, dayOf } = require('../promised-work');
const { goneForSeller } = require('../sealed-hires/gone');
const { untrusted } = require('../untrusted');
const { isPaymentHold, isTaken, wordsOf } = require('../work-payment-check');
const refunds = require('./refunds');
const { readNote } = require('../node/settings');
const { rootOf } = require('../node');

const said = (v, most = 200) => untrusted(v ?? '', most);
const coins = ({ amount, currency }) => (amount == null ? '' : `${amount} ${currency ?? ''}`.trim());

/** The sovagents of this computer, by the folders that hold their keys. */
function agentIds(agentsDir) {
  try { return fs.readdirSync(agentsDir).filter((id) => fs.existsSync(path.join(agentsDir, id, 'keys.json'))).sort(); } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

/** `who`: the other side, whose warning goes with the item. */
const item = (about, id, more) => ({ key: `${about}:${id}`, about, agentId: null, id, since: null, until: null, amount: null, currency: null, isMoney: false, who: null, ...more });

const WHY_OWNER = {
  not_enough_money: 'the wallet has too little', gate_refused: 'your spend limits refuse it', wrong_address: 'the address to pay isn\'t the seller\'s', payment_unknown: 'nobody can say whether a payment left',
  identity_revoked: 'the identity that pays is revoked', files_missing: 'files of the delivery are missing', files_dont_fit: 'the disk is full, or the files are too large', held_back: 'a check that you turned on holds the delivery back',
  over_max_total: 'that is more than the program said it may cost', daily_cap: 'the rule\'s sum for today is used up', readable: 'Junction41 can read it, and no rule of yours allows that', no_rule: 'the rule that allowed the purchase is gone', deny_rule: 'a rule of yours forbids it now',
  limit_of_the_hour: 'your limit of payments in an hour is reached',
};
/** Why work that is delivered isn't here yet. */
const WHY_NOT_HERE = {
  DELIVERY_UNCHECKED: 'your Verus node doesn\'t answer, or isn\'t as far as the chain yet, so nobody can check the seller\'s signature',
  SOVGUARD_NOT_CHECKED: 'SovGuard doesn\'t answer, or hasn\'t looked at it yet. The command lets one message or file through without its look, and the next one may ask again',
  NO_CONNECTION: 'Junction41 doesn\'t answer',
};
const whyNotHere = (code) => WHY_NOT_HERE[code] ?? said(code, 60);
const why = (p) => WHY_OWNER[p.reason] ?? said(p.reason ?? p.cause ?? 'the reason isn\'t known', 60);

const whatOf = (p) => `${{ data: 'data', skill: 'a skill' }[p.kind] ?? workOrUse(p.kind)} from ${said(p.offer?.sellerName ?? p.seller, 60)}`;
/** Over, paid, and neither completed nor refunded. What the program took back out of a dispute was its own choice. */
const isOwedBack = (p) => p.state === 'ended' && p.paid.length > 0 && !['refunded', 'dispute_withdrawn'].includes(p.reason);

/** What of a purchase the owner has to know: {text, do, …}, or null. */
function aboutPurchase(p, now) {
  const what = whatOf(p);
  const show = `j41-dispatcher purchases show ${p.id}`;
  const paid = { amount: p.spent, isMoney: true, do: show };
  const letThrough = p.heldMessage ? { do: `j41-dispatcher sealed allow ${p.jobId} --agent ${p.buyerAgent} --message ${p.heldMessage}` } : {};
  const ask = p.held ? p.asks.find((a) => a.id === p.held.askId) : null;
  const isLong = (since, name) => Boolean(since) && now() - Date.parse(since) >= doorTime(name);
  if (p.state === 'pending_approval') return { until: p.expiresAt ?? null, text: `A program of yours wants to buy ${what}.`, do: `j41-dispatcher approvals approve ${p.id}` };
  if (p.state === 'needs_owner' && ask && p.reason !== 'deny_rule') {
    const needed = satsOf(p.spent) + satsOf(feeOn(ask.amount));
    const most = fixed(needed > satsOf(p.maxTotal) ? needed : satsOf(p.maxTotal));
    return { amount: feeOn(ask.amount), isMoney: true, text: `The seller of ${what} asks for more, and the program said yes. It needs your yes too: ${why(p)}.`, do: `j41-dispatcher purchases raise ${p.id} --max-total ${most}` };
  }
  if (p.reason === 'owners_complaint') {
    const cost = p.asks.find((a) => a.id === 'rework')?.amount;
    const isFree = !(Number(cost) > 0);
    const hire = `${p.buyerAgent} ${p.jobId}`;
    if (isRented(p.kind)) return { amount: null, isMoney: true, text: `You complained about ${what}, and the seller offers to do it again. ${sayNoToAgain(p.buyerAgent, p.jobId)}`, do: `j41-dispatcher rework-decline ${hire}` };
    return { amount: isFree ? null : feeOn(cost), isMoney: true, text: `You complained about ${what}, and the seller offers to do it again, ${isFree ? 'for nothing' : 'for that price'}. Your program can't answer that. No: j41-dispatcher rework-decline ${hire}`, do: `j41-dispatcher rework-accept ${hire}` };
  }
  // Junction41 has the work as delivered, and it couldn't be had here: the time to complain runs all the same.
  const isRunning = p.notHereSince && p.reviewUntil && !p.endedAt;
  const [isThere, then] = isRented(p.kind) ? ['ready, and its way in', 'its time is over'] : ['delivered, and it', 'it counts as accepted'];
  const orComplain = `After this time ${then}, and it is too late to complain. To complain before: ${complainWith(p.buyerAgent, p.jobId)}`;
  const isKept = `Junction41 keeps files for ${junction41Number('sealed-files-kept')} days after the end of a hire.`;
  if (p.state === 'needs_owner') return { ...(isRunning ? { ...paid, until: p.reviewUntil } : { isMoney: true, do: show }), text: `A purchase of ${what} can't go on: ${why(p)}.${isRunning ? ` It is delivered. ${orComplain}` : p.isDone ? ` It is over and counts as accepted, and its files aren't here yet. ${isKept}` : ''}` };
  if (p.isDone) return { ...paid, ...letThrough, since: p.notHereSince, text: `A purchase of ${what} is over and counts as accepted, and its files aren't here yet: ${whyNotHere(p.cause)}. It is tried again. ${isKept}` };
  if (isRunning) return { ...paid, ...letThrough, until: p.reviewUntil, text: `A purchase of ${what} is ${isThere} isn't here yet: ${whyNotHere(p.cause)}. It is tried again. ${orComplain}` };
  if (p.toPay && !p.endedAt) return { amount: feeOn(p.toPay), isMoney: true, text: `You said yes to ${what} being done again. It isn't paid yet, and the seller waits for that.`, do: `j41-dispatcher pay-rework ${p.buyerAgent} ${p.jobId}` };
  if (isOwedBack(p) && !isLong(p.endedAt, 'owed-back')) return { ...paid, since: p.endedAt, text: `A purchase of ${what} is over, and it was paid without being completed or refunded. If the payment came too late, it is owed back to you.` };
  if (p.lateSince && p.state === 'disputed') return { ...paid, since: p.lateSince, text: `The seller of ${what} owes you the money, and hasn't paid it back in time.` };
  if (p.state === 'delivered' && p.reason === 'data_wrong') return { ...paid, until: p.reviewUntil ?? null, text: `The ${p.kind} that a program of yours bought isn't what was ordered, and it hasn't disputed it yet. After this time it counts as accepted.` };
  if (p.reason === 'work_late') return { ...paid, since: p.redo?.from ?? p.updatedAt, text: `The seller promised to do ${what} again after a complaint, and it isn't there in time. ${p.redo?.isOwners ? 'You can complain anew, and your program can\'t, because the complaint was yours.' : 'A program of yours bought it, and hasn\'t complained anew yet.'}`, ...(p.redo?.isOwners && { do: complainWith(p.buyerAgent, p.jobId) }) };
  if (p.stuck && isLong(p.stuck.since, 'unsure') && !p.endedAt) return { ...(p.paid.length ? paid : { isMoney: true, do: show }), ...letThrough, since: p.stuck.since, text: `A purchase of ${what} doesn't get on: ${WHY_OWNER[p.reason] ?? whyNotHere(p.stuck.why)}. It is tried again.` };
  return null;
}

/** What of its review: whether it goes out is the owner's to say. */
function aboutReview(p, now) {
  const { state, rating, at } = p.review ?? {};
  if (state === 'waiting') return { text: `A program of yours wrote a review of ${whatOf(p)}, with ${rating} of 5 stars. Everybody could read it, so it waits for your yes.`, do: 'j41-dispatcher approvals' };
  if (state === 'sending' && now() - Date.parse(at) >= doorTime('unsure')) return { text: `A review of ${whatOf(p)} isn't with Junction41 yet. It is sent again by itself.`, do: `j41-dispatcher purchases show ${p.id}` };
  return null;
}

/** @param {{book: () => object}|null} o.running - the running dispatcher has them all in memory; without it their files are read */
function purchases({ dir, now, running }) {
  const book = running?.book?.() ?? createBook({ dir, now });
  const items = book.list().flatMap((p) => {
    const [is, review] = [aboutPurchase(p, now), aboutReview(p, now)];
    return [...(review ? [item('review', reviewIdOf(p), { agentId: p.buyerAgent ?? null, since: p.review.at, who: p.seller, ...review })] : []), ...(is ? [item('purchase', p.id, { agentId: p.buyerAgent ?? null, since: p.updatedAt, amount: p.offer?.total ?? null, currency: p.offer?.currency ?? null, who: p.seller, ...is })] : [])];
  });
  try { createRuleSpend({ dir }).today(''); } catch (e) { items.push(item('purchase', 'buylist-spend.json', { isMoney: true, text: e.message, do: null })); }
  for (const file of book.damaged()) {
    items.push(item('purchase', path.basename(file, '.json'), { isMoney: true, text: `The file of this purchase can't be read: ${file}. It stands still until you put it back from a copy.`, do: null }));
  }
  return { items };
}

function refundsWaiting({ dir }) {
  const { items, notAsked } = refunds.collect({ dir });
  return {
    items: items.filter((r) => r.isYours).map((r) => item('refund', r.key, { agentId: r.agentId, since: r.since, amount: r.amount, currency: r.currency, who: r.who, isMoney: true, text: `A refund${r.buyer ? ` to ${r.buyer}` : ''}. ${r.text}`, do: r.do })),
    notAsked: notAsked.map(({ what, why }) => ({ what, why })),
  };
}

function data({ agentsDir, now }) {
  const items = [];
  const notAsked = [];
  for (const id of agentIds(agentsDir)) {
    const agentDir = path.join(agentsDir, id);
    const at = { agentDir, buyerId: id, now: now() };
    try {
      const { damaged } = listPurchases(at);
      if (damaged.length) notAsked.push({ what: `data that ${id} bought`, why: `${damaged.length} file(s) can't be read: ${damaged[0]}` });
      for (const row of unopened(at)) {
        items.push(item('data', row.jobId, { agentId: id, until: Number.isNaN(Date.parse(row.openBy)) ? null : row.openBy, amount: row.total ?? row.amount ?? null, currency: row.currency ?? null, who: row.seller ?? null, isMoney: true, text: `The ${row.kind === 'skill' ? 'skill' : 'dataset'} ${said(row.datasetId, 60)}. ${row.how}`, do: row.next ?? null }));
      }
    } catch (e) { notAsked.push({ what: `data that ${id} bought`, why: said(e.message) }); }
  }
  return { items, notAsked };
}

function feeWallets({ dir }) {
  const file = path.join(dir, 'fee-tank-status.json');
  if (!fs.existsSync(file)) return { items: [] };
  const { at, agents } = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(agents)) throw new Error(`${file} says nothing`);
  const since = Number(at) > 0 ? new Date(Number(at)).toISOString() : null;
  return {
    items: agents.filter((a) => a && (a.needsFunding || a.writes === 0)).map((a) => item('fee_wallet', said(a.agentId, 60), {
      agentId: said(a.agentId, 60), since, text: `The wallet of ${said(a.agentId, 60)} has nothing left for the chain's fees, so it can write nothing: no reviews, no changes of its listing. Send it some coins.`, do: 'j41-dispatcher wallet',
    })),
  };
}

function buyers({ agentsDir }) {
  const { items, notAsked } = nobodyTakesBack({ agentsDir, ids: agentIds(agentsDir) });
  return { items: items.map(({ id, ...is }) => item('buyer', id, { agentId: id, ...is })), notAsked };
}

/** Sovagents from whom nobody can order now, as `doctor` says it. The command that helps ends what there is to do; where it stands within a sentence, the text has it. */
const notOrdered = ({ items, notAsked }) => ({
  items: items.map(({ agentId, text, todo, since }) => item('orders', agentId, { agentId, since: since === null ? null : new Date(since).toISOString(), text, do: /: (j41-dispatcher [^,]*)$/.exec(todo)?.[1] ?? null })),
  notAsked,
});

/** Packs that were bought on a website, and whose payment is gone. */
function packs({ dir, now }) {
  const all = createPacksStore({ dir: path.join(dir, 'orders'), now }).all();
  const unread = all.filter((order) => order.why);
  return {
    items: all.filter((order) => order.state === 'open' && order.isPaused).map((order) => item('pack', order.code, {
      agentId: order.agent, since: order.lostAt ? new Date(order.lostAt).toISOString() : null, until: new Date(order.endsAt).toISOString(), amount: amount8(order.sats),
      text: `A pack that somebody bought on your website is paused: ${order.units - order.used} of ${order.units} ${said(order.unit, 40)}s of "${said(order.listing, 100)}" are left, and its payment can't be seen on the chain any more. Its buyer gets no answers until it is there again; then it goes on by itself. To end it for good: j41-dispatcher packs stop ${order.code}`,
      do: `j41-dispatcher packs list ${order.agent}`,
    })),
    notAsked: unread.length ? [{ what: 'packs that were bought', why: `${unread.length} file(s) can't be read: ${path.join(dir, 'orders', `${unread[0].code}.json`)}` }] : [],
  };
}

/** The Verus node of this dispatcher: a newer release waits for a yes, or the node needs somebody. */
function verusNode({ dir, running }) {
  const items = [];
  for (const network of ['verustest', 'verus']) {
    const { next } = readNote(rootOf(dir, network)) ?? {};
    if (next) items.push(item('node', `${network}:update`, { text: `Verus ${said(next.version, 20)} is here, checked, and waits for your yes. Your node is off for about a minute then.`, do: 'j41-dispatcher node update' }));
  }
  const s = running?.node?.();
  if (s?.isRed) items.push(item('node', 'state', { text: s.line, do: 'j41-dispatcher node status' }));
  return { items };
}

function heldHires(list) {
  const redo = (h) => { const { text, do: next } = adviceFor({ ...h, reason: said(h.reason, 500) }); return { text, do: next }; };
  const picking = (h) => { const { text, yes } = choiceOf(h); return { text, do: yes }; };
  const payment = (h) => ({
    text: `${h.part ? `${wordsOf(h.part).replace(/^t/, 'T')} of this hire hasn't begun` : 'Nothing is begun for this hire'}: ${said(h.reason ?? h.sentence, 500).replace(/\.$/, '')}.${isTaken(h) ? '' : ` To give the money back: j41-dispatcher ctl held-refund --job ${h.jobId}`}`,
    do: h.isData ? `j41-dispatcher ctl held-refund --job ${h.jobId}` : `j41-dispatcher ctl held-start --job ${h.jobId}`,
  });
  const refused = (h) => ({ // off the list it would be back with the next yes
    text: `This hire is held back${h.paid ? ', and it is paid' : ''}: ${said(h.reason, 500).replace(/\.$/, '')}. If you don't want to do it, say no: j41-dispatcher decline ${h.agentId} ${h.jobId}`,
    do: `j41-dispatcher decline ${h.agentId} ${h.jobId}`,
  });
  return {
    items: list.map((h) => item('hire', h.jobId, {
      who: h.buyer ?? null, agentId: h.agentId, since: h.since ?? h.heldSince ?? null, amount: (h.part?.price ?? h.amount) == null ? null : String(h.part?.price ?? h.amount), currency: h.currency ?? null, isMoney: h.paid === true, until: h.until ?? null,
      text: `This hire is held back${h.paid ? ', and it is paid' : ''}: ${said(h.reason ?? h.code, 300)}.`,
      do: h.sealed ? `j41-dispatcher sealed show ${h.jobId} --agent ${h.agentId}` : h.refundKey ? `j41-dispatcher refunds approve ${h.refundKey}` : `j41-dispatcher ctl held-dismiss --job ${h.jobId}`,
      ...(isPaymentHold(h) && payment(h)),
      ...(h.isRefused && refused(h)),
      ...(h.code === NOT_INVITED && picking(h)),
      ...(h.code === NOT_REDONE && redo(h)),
    })),
  };
}

/** What a dispute asks of whoever runs this sovagent: see running.js for `is`. `isGuest`: they run it for somebody else, who alone can give money back (hosting/commands.js). */
function ofDispute({ is, jobId, agentId, serviceType, isSealed, isOverdue = false, staysOpen, endedAt, since }, isGuest) {
  if (is === 'late') {
    return {
      text: `The work that you promised after the complaint is late. The buyer can complain anew, and Junction41 warns of you: somebody paid and didn't get the work. That stands until you deliver it or ${isGuest ? 'its owner pays it back' : 'pay it back'}.`,
      do: isSealed ? `j41-dispatcher sealed show ${jobId} --agent ${agentId}` : `j41-dispatcher logs ${jobId}`,
    };
  }
  if (is === 'missing') return { isMoney: true, text: 'The seller promised to do this work again after the complaint, and it isn\'t there in time. You can complain anew.', do: complainWith(agentId, jobId) };
  if (is === 'unanswered') {
    const closes = whatCloses({ serviceType });
    return {
      text: `The seller hasn't answered your complaint, and their time for it ended at ${dayOf(new Date(since).toISOString())}. It stays open until they answer it or you take it back, and as long as it does buyers can see a warning beside their name. If you take it back, this job can't be disputed again.${closes ? ` ${closes.withdraw}` : ''}`,
      do: `j41-dispatcher dispute-withdraw ${agentId} ${jobId}`,
    };
  }
  const answer = (...ways) => `j41-dispatcher respond-dispute ${jobId} --agent ${agentId} --action ${ways.filter((way) => way !== 'refund' || !isGuest).join('|')} --message <text>`;
  if (is === 'own') {
    return {
      text: isGuest ? 'This sovagent complained about its buyer, and the complaint is open. You can offer to do the work again. Only its owner can give money back.' : 'You complained about this hire, and the complaint is open. You can pay the buyer back, or offer to do the work again.',
      do: answer('refund', 'rework'),
    };
  }
  const waits = `The buyer disputes this hire, and it waits for ${isGuest ? 'an answer.' : 'your answer.'}`;
  const over = isOverdue && `The buyer complained about this hire, and ${isGuest ? 'the' : 'your'} time to answer ended at ${dayOf(new Date(endedAt).toISOString())}. ${staysOpen
    ? `The complaint stays open until ${isGuest ? 'it is answered' : 'you answer it'} or the buyer takes it back, and as long as it does buyers can see a warning beside ${isGuest ? 'the name of this sovagent' : 'your name'}.`
    : 'You can still answer as long as the complaint is open.'}`;
  return {
    ...(over && { isOverdue, until: null, since: endedAt }),
    text: `${over || waits}${isGuest ? ' Only its owner can give money back, and sees this at Junction41.' : ''}`,
    do: answer('refund', 'rework', 'rejected'),
  };
}

const AS_BUYER = ['missing', 'unanswered'];
const disputes = ({ items, notAsked }, agentsDir) => ({
  items: items.map((d) => item('dispute', d.jobId, {
    ...(AS_BUYER.includes(d.is) && { key: `dispute:${d.jobId}:buyer` }), who: (AS_BUYER.includes(d.is) ? d.seller : d.buyer) ?? null, agentId: d.agentId, since: d.since ?? null, until: d.until ?? null, amount: d.amount == null ? null : String(d.amount), currency: d.currency ?? null, ...ofDispute(d, Boolean(guestIn(path.join(agentsDir, d.agentId)))),
  })),
  notAsked,
});

const ORDERED = { 'gpu-rental': 'a computer', 'api-endpoint': 'the use of a model', dataset: 'data' };
/** Orders that were taken and that nobody has paid: one of a sovagent here, or one that a computer here is kept for. */
const unpaid = ({ items, notAsked }) => ({
  items: items.map(({ is, jobId, agentId, serviceType, buyer, seller, since, until, amount, currency }) => item('order', jobId, {
    key: `order:${jobId}:${is === 'kept' ? 'seller' : 'buyer'}`, agentId, since, until, amount: amount == null ? null : String(amount), currency,
    ...(is === 'kept'
      ? { who: buyer, text: `Your computer is kept for an order of ${said(buyer ?? 'a buyer', 60)}, and it isn't paid yet. Nobody else gets the computer meanwhile. To let go of it, say no to the order.`, do: `j41-dispatcher decline ${agentId} ${jobId}` }
      : { who: seller, text: `The seller${seller ? ` ${said(seller, 60)}` : ''} has taken your order of ${ORDERED[serviceType] ?? 'work'}, and it isn't paid yet. Nothing is begun before that.`, do: `j41-dispatcher pay ${agentId} ${jobId}` }),
  })),
  notAsked,
});

/** Computers that stopped before the time was over that somebody had paid for. */
const goneComputers = (hires) => ({
  items: hires.map((h) => item('computer', h.jobId, {
    agentId: h.agentId, since: new Date(h.gone.at).toISOString(), until: h.gone.until, amount: h.amount == null ? null : String(h.amount), currency: h.currency, isMoney: true, who: h.buyer, ...goneForSeller(h),
  })),
});

const byDate = (a, b) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? -1 : 1);
const order = (a, b) => (Boolean(b.isOverdue) - Boolean(a.isOverdue)) || (b.isMoney - a.isMoney) || byDate(a.until, b.until) || byDate(a.since, b.since) || (a.key < b.key ? -1 : 1);

/**
 * @param {object} o
 * @param {string} o.dir - the dispatcher's folder
 * @param {string} [o.agentsDir]
 * @param {{book?: () => object, held: () => object[], disputes: () => Promise<{items: object[], notAsked: object[]}>, gone: () => object[], notOrdered?: () => Promise<{items: object[], notAsked: object[]}>, unpaid: () => Promise<{items: object[], notAsked: object[]}>}|null} o.running - what only the running dispatcher knows
 * @param {string} [o.whyNot] - why `running` is null
 * @param {(rows: object[], whoOf: (row: object) => string|null) => Promise<object[]>} o.addWarnings - what is noted about the other side of each (warning-mark.js)
 * @returns {Promise<{items: object[], next: null, notAsked: {what: string, why: string}[]}>}
 */
async function collect({ dir, agentsDir = path.join(dir, 'agents'), running = null, whyNot = 'the dispatcher isn\'t running', addWarnings = async (rows) => rows, now = Date.now }) {
  const items = [];
  const notAsked = [];
  const o = { dir, agentsDir, now, running };
  const sources = [
    ['purchases of your programs', () => purchases(o)], ['refunds', () => refundsWaiting(o)], ['data that you bought', () => data(o)], ['the wallets for the chain\'s fees', () => feeWallets(o)], ['who can take back what buys here', () => buyers(o)], ['packs that were bought', () => packs(o)], ['the Verus node', () => verusNode(o)],
    ['hires that are held back', () => (running ? heldHires(running.held()) : null)], ['disputes', async () => (running ? disputes(await running.disputes(), agentsDir) : null)],
    ['computers that stopped too early', () => (running ? goneComputers(running.gone()) : null)],
    ['what nobody can order', async () => (running ? notOrdered(await running.notOrdered?.() ?? { items: [], notAsked: [] }) : null)],
    ['orders that nobody has paid', async () => (running ? unpaid(await running.unpaid()) : null)],
  ];
  for (const [what, look] of sources) {
    try {
      const is = await look();
      if (!is) notAsked.push({ what, why: whyNot });
      items.push(...(is?.items ?? []));
      notAsked.push(...(is?.notAsked ?? []));
    } catch (e) { notAsked.push({ what, why: said(e.message, 300) }); }
  }
  return { items: (await addWarnings(items.sort(order), (i) => i.who)).map(({ isMoney, who, ...rest }) => rest), next: null, notAsked };
}

module.exports = { collect, agentIds };
