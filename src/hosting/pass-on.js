'use strict';
/**
 * Money that buyers paid to a guest. Its hires are paid to its owner, so this is the owner's: from a program that didn't know better, or from a payment
 * that was on its way when the agreement was made. The host can spend it, and passes all of it on after one yes. What lies at its VerusID is the owner's.
 * At the address of its key lie the host's own coins too, for the fees of what is written on the chain: from there goes what Junction41 says that buyers
 * paid to it. Each payment is written to guest.json before it leaves, so none leaves twice, and Junction41 is told which ones they were until it has seen
 * them on the chain.
 */
const path = require('node:path');
const { Transaction, networks } = require('../verus-utxo-lib');
const { readRunner } = require('@junction41/sovagent-sdk/dist/guests/index.js');
const { DEPTH } = require('../contract-refund-check');
const { satsTo } = require('../contract-tx-check');
const { FEE_SATS, summarizeUtxos } = require('../fee-tank');
const { isIAddress } = require('../job-parties');
const { buildNext, isOver, lastBlockFor } = require('../payment-expiry');
const { leftInWords } = require('../plain-coins');
const { amountSats } = require('../stranded-refunds');
const { coinsOf } = require('../tx-coins');
const { untrusted } = require('../untrusted');
const { readNote, writeNote } = require('./guest');
const { isFrom, nodeSaysNothing } = require('./refund-shown');

const refuse = (code, message) => Object.assign(new Error(message), { code, exitCode: 1 });
const coins = (sats) => (sats / 1e8).toFixed(8).replace(/\.?0+$/, '');
/** So many payments go into one transaction. Junction41 sends none with more. */
const MOST = 50;
/** Junction41 forgets one that no block has after a day. One that it hasn't seen for so long won't come. */
const TOLD_MS = 14 * 86_400_000;
/** Saying it again changes nothing at these. */
const NO = {
  NOT_PASSED_ON: 'it says that this one passed nothing on to the owner', TXID_REUSED: 'it says that this one was used for something else',
  INVALID_TXID: 'it can\'t read the number of it', GUEST_NOT_FOUND: 'it knows no such sovagent of yours',
};

/**
 * What lies at an address, in this chain's own coin, the largest first: { utxos, sats }, `isMore` where one transaction can't take all of it, and `left`: what stays (plain-coins.js).
 * `first`: these coins (tx-coins.js) come before larger ones.
 */
function lyingAt(utxos, address, first = []) {
  const { sweepableUtxos, left } = summarizeUtxos((utxos ?? []).filter((u) => u.address === address), null);
  const isFirst = (u) => first.includes(`${u.txid}:${u.vout}`);
  const all = sweepableUtxos.sort((a, b) => isFirst(b) - isFirst(a) || b.satoshis - a.satoshis);
  const there = all.slice(0, MOST);
  return { utxos: there, sats: there.reduce((sum, u) => sum + u.satoshis, 0), isMore: all.length > MOST, left };
}
const landed = async (client, iAddress) => lyingAt((await client.getUtxos()).utxos, iAddress);

const nameOf = (w) => `${w.jobId} ${w.paidAt} ${w.amount}`;
/** One that no block can take any more. The money is still here, and whatever is sent in its place spends one of its `coins` (payment-expiry.js). */
const GONE = 'gone';
/** What buyers paid to the address of its key, and what hasn't been sent on from here: { waits, sats }. `view`: of `myGuests('host')`. */
function atItsKey(view, note) {
  const sent = new Set((note?.passedOn ?? []).filter((p) => p.state !== GONE).flatMap((p) => p.waits ?? []));
  const waits = (view?.waits ?? []).filter((w) => w.atKey === true && amountSats(w.amount) !== null && !sent.has(nameOf(w)));
  return { waits, sats: waits.reduce((sum, w) => sum + amountSats(w.amount), 0) };
}

/**
 * Why the Verus node that this computer asks doesn't show that buyers paid so much to the address of its key, or null. Junction41 says for which hires and how much,
 * and the host's own coins lie there too, so a yes from beforehand (`--yes`) counts only where the buyers of these hires sent at least so much of what lies there.
 * @param {{utxos: object[], waits: object[], sats: number}} part
 * @param {{client: object, address: string, source: object, own: () => string[], coin: string}} o - `client`: signed in as the sovagent, `own`: this computer's own sovagents
 */
async function whyNotShown({ utxos, waits, sats }, { client, address, source, own, coin }) {
  if (typeof source.getTransaction !== 'function') return `this computer asks no Verus node (${source.describe().reason})`;
  const paid = new Map(); // buyer → what they paid by Junction41, and isn't seen yet
  for (const { jobId, amount } of waits) {
    const buyer = (await client.getJob(jobId).catch(() => null))?.buyerVerusId;
    if (!isIAddress(buyer)) return `Junction41 doesn't say who bought ${untrusted(jobId, 60)}`;
    if (own().includes(buyer)) return `Junction41 says that you bought ${untrusted(jobId, 60)} yourself`;
    paid.set(buyer, (paid.get(buyer) ?? 0) + amountSats(amount));
  }
  const lying = new Map(); // transaction → what is left of it here
  for (const u of utxos) lying.set(u.txid, (lying.get(u.txid) ?? 0) + u.satoshis);
  try {
    for (const [txid, left] of lying) {
      const tx = await source.getTransaction(txid);
      const confirmations = Number(tx?.confirmations) || 0;
      if (tx?.txid !== txid || confirmations < DEPTH || satsTo(tx, address) < BigInt(left)) continue;
      for (const [buyer, open] of paid) if (open > 0 && await isFrom(buyer, { source, tx, confirmations })) { paid.set(buyer, open - left); break; }
      if ([...paid.values()].every((open) => open <= 0)) return null;
    }
  } catch (e) { return nodeSaysNothing(e); }
  return `your Verus node doesn't show that the ${coins(sats)} ${coin} at the address of its key came from the buyers of these hires`;
}

/** Who owns it: the one who signed the agreement, and the chain has to say the same. */
async function ownerNow({ id, guest, note }, iAddress, { chain, network }) {
  const found = await chain.getIdentityNow(iAddress);
  let runs = null;
  try { runs = found && readRunner({ status: found.state.revoked ? 'revoked' : 'active', identity: found.identity }, network); } catch { /* nobody can read it */ }
  if (found?.state.revoked) throw refuse('GUEST_GONE', `${note?.ownerName ?? 'Its owner'} has taken ${id} back, so what lies there is in their hands already. Nothing was sent.`);
  if (!guest.owner || runs?.owner !== guest.owner) throw refuse('PAY_NOBODY', `The chain doesn't name the owner of ${id} that you agreed with, so nobody is paid. Nothing was sent.`);
  return guest.owner;
}

/** The one that is gone of which this money was a part, or null. There is never more than one: the next one takes its place. */
const goneFor = (dir, waits) => (readNote(dir)?.passedOn ?? []).find((p) => p.state === GONE && waits.some((w) => p.waits.includes(nameOf(w)))) ?? null;

/** Writes what became of one payment, or a new one. `patch` null: it goes. `instead`: the one whose place it takes. */
function keep(dir, txid, patch, instead = null) {
  const all = (readNote(dir)?.passedOn ?? []).filter((p) => p.txid !== instead?.txid);
  const was = all.find((p) => p.txid === txid);
  const others = all.filter((p) => p !== was);
  writeNote(dir, { passedOn: patch === null ? others : [...others, { ...was, txid, ...patch }] });
}

const isSeen = (client, txid) => client.getTxStatus(txid).then((is) => Boolean(is?.txid || is?.confirmations != null), () => false);

/** What was signed, and of which nobody knows whether it left: the same payment again, and never another one for the same money until no block can take that one any more. */
async function sendLeft(dir, client, { coin, say, source, network }) {
  for (const { txid, rawhex, sats, waits, coins: its } of (readNote(dir)?.passedOn ?? []).filter((p) => p.rawhex)) {
    const no = await client.broadcast(rawhex).then(() => null, (e) => e); // it is refused too where the chain has it already
    if (!no || await isSeen(client, txid)) {
      keep(dir, txid, { rawhex: undefined });
      say(`${coins(sats)} ${coin} left already as ${txid}. They aren't sent a second time.`);
    } else if (!waits.length) keep(dir, txid, null); // all that lies at the VerusID is the owner's, however often it is sent
    else if (await isOver({ rawhex, txid, network }, { client, source })) {
      keep(dir, txid, { state: GONE, rawhex: undefined, coins: its ?? coinsOf(rawhex) });
      say(`The payment ${txid} of ${coins(sats)} ${coin} to the owner, which was signed here before, never got onto the chain, and it can't any more.`);
    } else {
      throw refuse('PASS_ON_STUCK', `${coins(sats)} ${coin} were signed for the owner as ${txid}, and the network doesn't show it or take it now (${untrusted(no.message, 200)}). Try again later. No second payment is made for them: `
        + `if you are sure that this one never left, take its entry out of "passedOn" in ${path.join(dir, 'guest.json')} and run the command again.`);
    }
  }
}

/** Tells Junction41 which payments passed money on, until it has seen each on the chain. What fails is said again at the next round, and is no failed payment. */
async function nameThem({ dir, guest }, client, { coin, say, now = Date.now }) {
  for (const { txid, sats } of (readNote(dir)?.passedOn ?? []).filter((p) => !p.state && now() - Date.parse(p.at) < TOLD_MS)) {
    try {
      const { state } = await client.passedOn(guest.agreement, txid);
      if (state !== 'counts') continue;
      keep(dir, txid, { state, rawhex: undefined });
      say(`Junction41 has seen on the chain that ${coins(sats)} ${coin} went to the owner (${txid}). It is settled.`);
    } catch (e) {
      if (!Object.hasOwn(NO, String(e.code))) continue;
      keep(dir, txid, { state: e.code });
      say(`${coins(sats)} ${coin} left for the owner as ${txid}, and Junction41 doesn't count it: ${NO[e.code]}. The owner can say on their page that they have the money.`);
    }
  }
}

/** One payment to the owner. Null: it would have needed a second yes, and the answer was no. */
async function send(g, { utxos, sats, waits }, { client, key, owner, held }, { coin, say, network, confirm, now = Date.now }) {
  const amount = sats - FEE_SATS;
  const outputs = [{ address: owner, amount: amount / 1e8 }];
  const build = async (more) => {
    const expiryHeight = await lastBlockFor(client);
    const takeBack = key.permit?.({ by: 'typed', purpose: 'owner', outputs });
    try { return (await key.buildPayment({ toAddress: owner, amount: amount / 1e8, utxos, fee: FEE_SATS, expiryHeight, ...more })).rawhex; } finally { takeBack?.(); }
  };
  const gone = goneFor(g.dir, waits);
  const next = await buildNext({
    coins: gone && gone.coins, build,
    ask: (why) => confirm(`Send ${coins(amount)} ${coin} to ${untrusted(g.note?.ownerName ?? owner, 100)} all the same? If the first one goes through as well, they get it twice`, { mustAsk: `${why}. The first one is ${gone.txid}`, byHand: true }),
  });
  if (!next) return null;
  const { rawhex } = next;
  const txid = Transaction.fromHex(rawhex, networks[network]).getId();
  keep(g.dir, txid, { sats: amount, at: new Date(now()).toISOString(), waits: waits.map(nameOf), rawhex, coins: next.coins }, gone);
  try { await client.broadcast(rawhex); } catch (e) {
    held.stamp(txid);
    throw refuse('PASS_ON_NOT_SENT', `Whether the payment ${txid} was taken isn't known (${untrusted(e.message, 200)}). Run the same command again: it sends that very payment, and no second one.`);
  }
  held.stamp(txid);
  keep(g.dir, txid, { rawhex: undefined });
  say(`✅ ${coins(amount)} ${coin} are on their way to ${untrusted(g.note?.ownerName ?? owner, 100)} (${txid}).`);
  return { txid, sats: amount };
}

/**
 * @param {{id: string, dir: string, guest: object, note: object}} g
 * @param {object} deps - `signedIn(id)`, `door`, `chain`, `source`, `network`, `coin`, `own()`, `say`, `hold(id, client)` (keeps other payments of this wallet away:
 *   { no } or { stamp(txid), release() }), `confirm(question, { mustAsk })`: `mustAsk` says why only a person can say yes to this one, or null
 * @returns {Promise<Array<{txid: string, sats: number}>|null>} null: nothing was there, or the answer was no
 */
async function passOn(g, deps) {
  const { door, coin, say } = deps;
  const { iAddress, address, key } = door.load(g.id);
  if (!iAddress) { say(`${g.id} has no name yet, so nobody has paid it.`); return null; }
  const { client } = await deps.signedIn(g.id);
  const owner = await ownerNow(g, iAddress, deps);
  await sendLeft(g.dir, client, deps);
  let [host, view] = [null, null];
  try {
    host = (await deps.signedIn(g.note?.host)).client;
    view = (await host.myGuests('host')).find((v) => v.id === g.guest.agreement) ?? null;
  } catch (e) { say(`Junction41 doesn't say now whether buyers paid to the address of its key too (${untrusted(e.message, 200)}). Run this again later for that.`); }
  const held = await deps.hold(g.id, client);
  if (held.no) throw refuse('WALLET_BUSY', `A payment is leaving this wallet, or isn't confirmed yet. Nothing was sent. Try again in a few minutes.`);
  try {
    const { utxos } = await client.getUtxos();
    const paid = atItsKey(view, readNote(g.dir));
    const gone = goneFor(g.dir, paid.waits);
    const [there, atKey] = [lyingAt(utxos, iAddress), lyingAt(utxos, address, gone?.coins)];
    const stays = leftInWords(there.left, coin);
    if (stays) say(`At ${iAddress}: ${stays}`);
    const [isPaid, isShort] = [paid.sats > FEE_SATS, atKey.sats < paid.sats];
    if (isPaid && isShort) say(`Buyers paid ${coins(paid.sats)} ${coin} to the address of its key, ${address}, and ${coins(atKey.sats)} are left there. They are its owner's: ${gone ? `look first whether ${gone.txid} went through after all. If it didn't, ` : ''}send what is missing to that address, and run this again.`);
    const parts = [...(there.sats > FEE_SATS ? [{ ...there, waits: [] }] : []), ...(isPaid && !isShort ? [{ utxos: atKey.utxos, ...paid }] : [])];
    if (!parts.length) { if (!isPaid) say(`Nothing of its owner's lies at ${g.id}.`); return null; }
    const mustAsk = isPaid && !isShort ? await whyNotShown(parts.at(-1), { ...deps, client, address }) : null;
    const sent = [];
    for (const some of mustAsk ? parts.map((part) => [part]) : [parts]) { // what a yes from beforehand is enough for doesn't wait for the other
      const sum = some.reduce((n, p) => n + p.sats - FEE_SATS, 0);
      const { waits } = some.at(-1);
      const hires = waits.length ? ` ${coins(paid.sats)} of it lie at the address of its key, for ${waits.map((w) => `hire ${untrusted(w.jobId, 60)}`).join(', ')}.` : '';
      const question = `Send ${coins(sum)} ${coin} that buyers paid to ${g.id} to its owner ${untrusted(g.note?.ownerName ?? '', 100)} (${owner})?${hires} The network keeps ${coins(FEE_SATS * some.length)}`;
      if (!await deps.confirm(question, { mustAsk: waits.length ? mustAsk : null })) break;
      for (const part of some) {
        const one = await send(g, part, { client, key, owner, held }, deps);
        if (one) sent.push(one);
      }
    }
    if (!sent.length) return null;
    say('Junction41 sees that on the chain by itself while your dispatcher runs, and then it is settled.');
    if (there.isMore) say(`More lies there than one payment can take. Run this again when it is confirmed.`);
    if (host) await nameThem(g, host, deps);
    return sent;
  } finally { held.release(); }
}

module.exports = { atItsKey, coins, landed, nameThem, passOn };
