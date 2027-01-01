'use strict';
/**
 * `j41-dispatcher hosted …`: the sovagents of yours that somebody else runs, seen from their owner. The same as the page on the website, for an owner whose
 * VerusID is on this computer: the yes to a host, no new hires, the answer to a complaint, money back to a buyer, and the end. Whatever costs the owner
 * something needs their signature, and nothing of a hire's words is shown: only its host can read those.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { buildGuestText, readGuestText } = require('@junction41/sovagent-sdk/dist/guests/index.js');
const { stepWords } = require('@junction41/sovagent-sdk/dist/hires/steps.js');
const { offerHash, readOffer } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { buildDisputeRespondMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { buildDisputeAnswerV1, refundOf } = require('@junction41/sovagent-sdk/dist/signing/steps-v1.js');
const { switchAvailability } = require('../availability');
const { replace } = require('../disk-files');
const { FEE_SATS, summarizeUtxos } = require('../fee-tank');
const { shareToGive } = require('../hire-terms');
const { isIAddress } = require('../job-parties');
const { jobPaymentReader } = require('../job-payment-notes');
const { buildNext, isOver, lastBlockFor } = require('../payment-expiry');
const { leftInWords } = require('../plain-coins');
const { dropPaidBack, notePaidBack } = require('../refund-payee');
const { seenFor, whyNot } = require('../refund-seen');
const { coinsOf } = require('../tx-coins');
const { untrusted } = require('../untrusted');
const { Transaction, networks } = require('../verus-utxo-lib');
const { refundShown } = require('./refund-shown');

const refuse = (code, message) => Object.assign(new Error(message), { code, exitCode: 1 });
const satsOf = (amount) => Math.round(Number(amount) * 1e8);
const nowS = () => Math.floor(Date.now() / 1000);

/**
 * The one of these that is called so: by the number of the agreement, its i-address or its whole name. The first part of a name is enough while only one has
 * it: `alice` can stand below two parents, and what is done here ends a hosting or pays money back.
 */
function theOne(views, typed) {
  const spelled = (name) => String(name ?? '').trim().toLowerCase().replace(/@$/, '');
  const it = spelled(typed);
  const isOpen = (v) => !['ended', 'refused'].includes(v.state);
  const called = views.filter((v) => [v.id, v.sovagent, v.name].some((n) => n && spelled(n) === it));
  const first = views.filter((v) => it && spelled(v.name).split('.')[0] === it);
  const found = called.length ? called : first.some(isOpen) ? first.filter(isOpen) : first;
  const names = [...new Set(found.map((v) => v.name))];
  if (names.length > 1) throw refuse('NOT_ONE', `${names.length} sovagents of yours are called ${JSON.stringify(untrusted(typed, 80))}: ${names.map((n) => untrusted(n, 100)).join(' and ')}. Say the whole name.`);
  const view = found.find(isOpen) ?? found[0];
  if (!view) throw refuse('NOT_YOURS', `No sovagent of yours that somebody else runs is called ${JSON.stringify(untrusted(typed, 80))}. What there is: j41-dispatcher hosted list`);
  return view;
}

/** The text of an agreement, held against what Junction41 says of it, before this owner signs it. */
function readAgreement(view, { me, network }) {
  const differs = (what) => refuse('GUEST_TEXT', `What there is to sign isn't what Junction41 shows (${what}), so nothing was signed.`);
  let said;
  try { said = readGuestText(view.text); } catch { throw differs('its text can\'t be read'); }
  if (said.owner !== me) throw differs('it names another owner');
  if (said.host !== view.host || said.host === me) throw differs('it names another host');
  if (said.name !== view.name || said.key !== view.key) throw differs('it names another sovagent');
  if (said.network !== network) throw differs('it is for another network');
  if (!view.listing || said.listing !== offerHash(view.listing)) throw differs('its listing is another one');
  const { ok, offer } = readOffer(view.listing);
  if (!ok) throw differs('its listing can\'t be read');
  return offer;
}

/** @param {object} o - `client` signed in as the owner, `key` theirs, `me` their i-address */
async function agree(view, { client, key }) {
  return client.agreeToHost(view.id, await key.signMessage(view.text));
}

/** The owner's own switch: no new hires, or hires again. Its host can't lift it. */
async function takeHires(view, isOn, { client, key, me }) {
  if (!view.sovagent) throw refuse('GUEST_NO_NAME', `${view.name} has no name on the chain yet, so there is nothing to stop.`);
  const is = await switchAvailability({ client, iAddress: view.sovagent, signer: me, status: isOn ? 'active' : 'inactive', signMessage: (m) => key.signMessage(m) });
  if (!is.ok) throw refuse(is.code, is.message);
}

const complaintsOf = (views) => views.flatMap((v) => (v.hires?.complaints ?? []).map((c) => ({ ...c, view: v })));
const refundsOf = (views) => views.flatMap((v) => (v.hires?.refunds ?? []).map((r) => ({ ...r, view: v })));

/** The share of the price that goes back: what was typed, or else what the listing promises. The sovagent's own complaint gets no less than that, or all of it. */
function shareOf(c, typed) {
  const listing = c.view?.listing ? readOffer(c.view.listing) : {};
  const promised = listing.ok ? listing.offer.terms?.refundPercent ?? null : null;
  if (typed === null && promised === null) return { no: '--percent says how much of the price goes back: 1 to 100' };
  const is = shareToGive(promised, typed ?? undefined, c.raisedBy === 'sovagent' ? promised || 100 : null);
  return is.no ? { no: `${is.no.replaceAll('--refund-percent', '--percent')}. Nothing was signed.` } : is;
}

/**
 * What the owner would sign as the answer to a complaint: { answer, says }. A refund, or work again that costs something, is theirs alone to promise.
 * @param {object} c - a complaint of `GET /v1/me/guests?as=owner`
 */
function answerFor(c, { action, percent = null, cost = null, words = null }) {
  if (!['refund', 'rework', 'rejected'].includes(action)) throw refuse('ANSWER_ACTION', '--action is refund, rework or rejected');
  if (action === 'rejected' && c.raisedBy === 'sovagent') throw refuse('OWN_COMPLAINT', 'The sovagent itself said that this hire can\'t be done, so there is nothing to say no to. Give money back, or offer the work again.');
  if (c.sealed && words) throw refuse('SEALED_HIRE_REQUIRED', 'This hire is sealed, and Junction41 could read what you write here. Answer without --message; the host can write to the buyer.');
  const { percent: share = null, no, warning } = action === 'refund' ? shareOf(c, percent) : {};
  if (no) throw refuse('ANSWER_PERCENT', no);
  if (cost !== null && !/^\d{1,10}(\.\d{1,8})?$/.test(String(cost))) throw refuse('ANSWER_COST', '--cost is an amount, as 0.5');
  const amount = action === 'refund' ? refundOf(c.amount, share) : action === 'rework' ? String(cost ?? 0) : null;
  const says = action === 'refund' ? `You give back ${share} % of the price: ${amount} ${c.currency}. You pay it from your own wallet afterwards.${warning ? ` ${warning}` : ''}`
    : action === 'rework' ? `The work is done again, for ${Number(amount) ? `${amount} ${c.currency} more, paid to you` : 'nothing'}.` : 'You say no. The buyer can take it to Junction41.';
  return { says, action, percent: share, amount, words: words || null };
}

/** Signs the answer and sends it. The buyer's program reads the owner's address in the buyer's own order, and takes a refund only with this signature. */
async function answer(c, is, { client, key }) {
  const { action, percent, amount, words } = is;
  const more = words ? { message: words } : {};
  if (c.signedSteps) {
    const text = buildDisputeAnswerV1({
      ref: c.jobHash, action, percent, currency: action === 'rejected' ? '' : c.currency, amount, wordsHash: stepWords({ jobHash: c.jobHash }, words), ts: nowS(),
    });
    return client.answerDisputeV1(c.jobId, { text, signature: await key.signMessage(text), ...more });
  }
  const timestamp = nowS();
  const signature = await key.signMessage(buildDisputeRespondMessage({ jobHash: c.jobHash, action, timestamp, isSealed: c.sealed }));
  return client.respondToDispute(c.jobId, { action, ...(action === 'refund' && { refundPercent: percent }), ...(action === 'rework' && { reworkCost: Number(amount) }), ...more, timestamp, signature });
}

/** What left for a refund, so that no refund leaves twice: hosted-refunds.json, by the refund's key: its hire, why, and how much. Throws where it can't be read. */
const fileOf = (dir) => path.join(dir, 'hosted-refunds.json');
const keyOfRefund = (r) => r.legId ?? `${r.why === 'warning' ? 'warning' : 'dispute'}:${r.jobId}:${satsOf(r.amount)}`;
function readPaid(dir) {
  try { return JSON.parse(fs.readFileSync(fileOf(dir), 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw refuse('REFUNDS_FILE', `${fileOf(dir)} can't be read (${e.message}). It says which refunds have left, so none is paid now.`);
  }
}

function pricesIn(listing) {
  try { return JSON.parse(Buffer.from(listing, 'hex').toString('utf8')).price.map((p) => p.currency); } catch { return ['?']; }
}
const isSeen = (client, txid) => client.getTxStatus(txid).then((is) => Boolean(is?.txid || is?.confirmations != null), () => false);

const WHY = {
  agreed: 'you promised it in your answer to a complaint', judged: 'Junction41 decided it', returned: 'its payment came for nothing', warning: 'the hire ended without its work. Nobody has to pay it, and the warning beside your sovagent goes when it is paid',
};

/** Tells Junction41 which transaction paid a refund. Sends no money. */
async function nameRefund(r, txid, { client, say }) {
  if (r.legId) await client.request('POST', '/v1/me/stranded-refunds/refund-txid', { legId: r.legId, txid }); else await client.submitRefundTxid(r.jobId, txid);
  say(`✅ Junction41 knows it: ${txid}`);
}

/**
 * Pays one refund out of the owner's wallet after a yes, and tells Junction41. The payment is written down before it leaves: the same command again sends
 * that very payment, and never a second one, until no block can take it any more; that one spends a coin of the first (payment-expiry.js). Whether the hire was paid like that says a node of the owner's (refund-shown.js).
 * @param {object} o - `client`, `key`, `me` (the owner), `id` (whose wallet), `dir` (the dispatcher's folder), `source` (the chain), `network`, `coin`, `say`, `hold(id, client)` (see pass-on.js),
 *   `confirm(question, { mustAsk })`: `mustAsk` says why only a person can say yes to this one, or null
 * @returns {Promise<{txid: string}|null>} null: the answer was no
 */
async function payRefund(r, { client, key, me, id, dir, source, network, coin, confirm, say, hold }) {
  const name = keyOfRefund(r);
  const tell = (txid) => nameRefund(r, txid, { client, say });
  const { [name]: signed, ...paid } = readPaid(dir);
  const gone = signed && await isOver({ rawhex: signed.rawhex, txid: signed.txid, network }, { client, source });
  if (gone) say(`The payment ${signed.txid} of ${signed.amount} ${coin}, which was signed here before, never got onto the chain, and it can't any more.`);
  const left = gone ? null : signed; // the note of one that is gone stays until the new one takes its place
  const others = seenFor(r).filter((p) => p.txid !== left?.txid);
  const maybe = others.length ? `${whyNot(others)}. If it paid this refund, nothing more goes out: j41-dispatcher hosted pay ${r.jobId} --was ${others.length === 1 ? others[0].txid : '<txid>'}` : null;
  if (left) {
    if (maybe && !await isSeen(client, left.txid) && !await confirm(`Send the payment ${left.txid} of ${left.amount} ${coin} all the same, which was signed here before?`, { mustAsk: maybe, byHand: true })) return null;
    const no = await client.broadcast(left.rawhex).then(() => null, (e) => e); // it is refused too where the chain has it already
    if (no && !await isSeen(client, left.txid)) {
      throw refuse('REFUND_STUCK', `This refund was signed as ${left.txid}, and the network doesn't show it or take it now (${untrusted(no.message, 200)}). Try again later. No second payment is made for it: `
        + `if you are sure that this one never left, take its line out of ${fileOf(dir)} and run the command again.`);
    }
    say(`This refund left already: ${left.txid}. It isn't paid a second time.`);
    await tell(left.txid);
    return { txid: left.txid };
  }
  // The list of refunds names no coin. Where the listing sells for another one, it could be owed in that.
  if (!pricesIn(r.view?.listing).every((c) => c === coin)) throw refuse('REFUND_COIN', `This sovagent isn't sold for ${coin} alone, and this command sends nothing else. Give the money back from a Verus wallet, and Junction41 is told on its website.`);
  const sats = satsOf(r.amount);
  if (!isIAddress(r.to) && !/^R[1-9A-HJ-NP-Za-km-z]{33}$/.test(r.to ?? '')) throw refuse('REFUND_NOBODY', 'Junction41 names no address that this refund can go to, so nothing was sent.');
  if (!(Number.isSafeInteger(sats) && sats > 0)) throw refuse('REFUND_AMOUNT', 'Junction41 names no amount for this refund, so nothing was sent.');
  const shown = await refundShown(r, { source, dir, me, name, sats, jobPaying: jobPaymentReader(() => client) });
  const before = Object.values(paid).filter((one) => one.jobId === r.jobId).map((one) => `${one.amount} ${coin} went back for this hire before, as ${one.txid}. `).join('');
  const held = await hold(id, client);
  if (held.no) throw refuse('WALLET_BUSY', 'A payment is leaving this wallet, or isn\'t confirmed yet. Nothing was sent. Try again in a few minutes.');
  try {
    if (readPaid(dir)[name]?.txid !== signed?.txid) throw refuse('WALLET_BUSY', 'This refund has just been paid by another run of this command. Nothing more was sent.');
    const { utxos } = await client.getUtxos();
    const { sweepableSats: has, left } = summarizeUtxos(utxos ?? [], null);
    const stays = leftInWords(left, coin);
    if (has < sats + FEE_SATS) throw refuse('REFUND_COINS', `There are ${(has / 1e8).toFixed(8)} ${coin} in the wallet of ${id}, and this refund needs ${((sats + FEE_SATS) / 1e8).toFixed(8)}. Nothing was sent.${stays ? ` ${stays}` : ''}`);
    const whose = shown.why ? `By what Junction41 says it goes to the buyer at ${r.to}` : `It goes to ${r.to}, who paid you for it by your Verus node`;
    if (!await confirm(`${before}Give back ${r.amount} ${coin} for hire ${r.jobId}, because ${WHY[r.why] ?? 'it is owed'}? ${whose}, and it leaves the wallet of ${id}`, { mustAsk: [maybe, shown.why].filter(Boolean).join('. And ') || null, byHand: Boolean(maybe) })) return null;
    const outputs = [{ address: r.to, amount: sats / 1e8 }];
    const build = async (more) => {
      const expiryHeight = await lastBlockFor(client);
      const takeBack = key.permit?.({ by: 'typed', purpose: 'refund', outputs });
      try { return (await key.buildPayment({ toAddress: r.to, amount: sats / 1e8, utxos, fee: FEE_SATS, expiryHeight, ...more })).rawhex; } finally { takeBack?.(); }
    };
    const next = await buildNext({
      coins: signed ? signed.coins ?? coinsOf(signed.rawhex) : null, build,
      ask: (why) => confirm(`Pay ${r.amount} ${coin} all the same? If the first one goes through as well, ${r.to} gets it twice`, { mustAsk: `${why}. If it paid this refund, nothing more goes out: j41-dispatcher hosted pay ${r.jobId} --was ${signed.txid}`, byHand: true }),
    });
    if (!next) return null;
    const { rawhex } = next;
    const txid = Transaction.fromHex(rawhex, networks[network]).getId();
    const twice = notePaidBack(dir, name, shown.seen, r.amount, { isOwnersWord: shown.why !== null });
    if (twice) {
      dropPaidBack(dir, name);
      throw refuse('REFUND_BACK', `Nothing was sent: ${twice}.`);
    }
    replace(fileOf(dir), JSON.stringify({ ...readPaid(dir), [name]: { jobId: r.jobId, txid, rawhex, coins: next.coins, to: r.to, amount: r.amount, at: new Date().toISOString() } }, null, 2));
    try { await client.broadcast(rawhex); } catch (e) {
      held.stamp(txid);
      throw refuse('REFUND_NOT_SENT', `Whether the payment ${txid} was taken isn't known (${untrusted(e.message, 200)}). Run the same command again: it sends that very payment, and no second one.`);
    }
    held.stamp(txid);
    say(`${r.amount} ${coin} are on their way: ${txid}`);
    await tell(txid);
    return { txid };
  } finally { held.release(); }
}

/** After the owner has taken the name back with a key of their own: the text that says so, signed. */
async function ownIt(view, { client, key, me, chain, network }) {
  const found = view.sovagent && await chain.getIdentityNow(view.sovagent);
  const [now, ...more] = found?.identity?.primaryaddresses ?? [];
  if (!now || more.length || now === view.key) throw refuse('NOT_YOURS_YET', `${view.name} still has the key of its host. Take it back first, with the VerusID that owns it (revoke it, then recover it with a key of yours), and run this again.`);
  const text = buildGuestText({ network, host: me, owner: me, name: view.name, key: now, listing: null, nonce: crypto.randomBytes(32).toString('hex'), ts: nowS() });
  return client.runItMyself(view.id, { text, signature: await key.signMessage(text) });
}

module.exports = { WHY, agree, answer, answerFor, complaintsOf, keyOfRefund, nameRefund, ownIt, payRefund, readAgreement, refundsOf, takeHires, theOne };
