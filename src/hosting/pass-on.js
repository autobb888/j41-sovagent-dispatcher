'use strict';
/**
 * Money that landed at the address of a guest. Its hires are paid to its owner, so this is the owner's: from a program that didn't know better, or from a
 * payment that was on its way when the agreement was made. The host can spend it, and passes all of it on after one yes. What lies at the address of the
 * key is the host's own, for the fees of what is written on the chain.
 */
const { readRunner } = require('@junction41/sovagent-sdk/dist/guests/index.js');
const { FEE_SATS, summarizeUtxos } = require('../fee-tank');

const refuse = (code, message) => Object.assign(new Error(message), { code, exitCode: 1 });
const coins = (sats) => (sats / 1e8).toFixed(8).replace(/\.?0+$/, '');
/** So many payments go into one transaction. */
const MOST = 100;

/** What lies at its VerusID, in this chain's own coin: { utxos, sats }. */
async function landed(client, iAddress) {
  const { utxos } = await client.getUtxos();
  const there = (utxos ?? []).filter((u) => u.address === iAddress && Number.isSafeInteger(u.satoshis) && u.satoshis > 0).slice(0, MOST);
  return { utxos: there, sats: summarizeUtxos(there, null).sweepableSats };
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

/**
 * @param {{id: string, guest: object, note: object}} g
 * @param {object} deps - `signedIn(id)`, `door`, `chain`, `network`, `coin`, `confirm(question)`, `say`, `hold(id, client)` (keeps other payments of this wallet away:
 *   { no } or { stamp(txid), release() })
 * @returns {Promise<{txid: string, sats: number}|null>} null: nothing was there, or the answer was no
 */
async function passOn(g, deps) {
  const { door, coin, say } = deps;
  const { iAddress, key } = door.load(g.id);
  if (!iAddress) { say(`${g.id} has no name yet, so nobody has paid it.`); return null; }
  const { client } = await deps.signedIn(g.id);
  const owner = await ownerNow(g, iAddress, deps);
  const held = await deps.hold(g.id, client);
  if (held.no) throw refuse('WALLET_BUSY', `A payment is leaving this wallet, or isn't confirmed yet. Nothing was sent. Try again in a few minutes.`);
  try {
    const { utxos, sats } = await landed(client, iAddress);
    if (sats <= FEE_SATS) { say(`Nothing lies at the address of ${g.id}.`); return null; }
    const amount = sats - FEE_SATS;
    if (!await deps.confirm(`Send ${coins(amount)} ${coin} that landed at ${g.id} to its owner ${g.note?.ownerName ?? ''} (${owner})? The network keeps ${coins(FEE_SATS)}.`)) return null;
    const outputs = [{ address: owner, amount: amount / 1e8 }];
    const takeBack = key.permit?.({ by: 'typed', purpose: 'owner', outputs });
    let rawhex;
    try { ({ rawhex } = await key.buildPayment({ toAddress: owner, amount: amount / 1e8, utxos, fee: FEE_SATS })); } finally { takeBack?.(); }
    const { txid } = await client.broadcast(rawhex);
    held.stamp(txid);
    say(`✅ ${coins(amount)} ${coin} are on their way to ${g.note?.ownerName ?? owner} (${txid}). They note it on their page, and then it is settled.`);
    return { txid, sats: amount };
  } finally { held.release(); }
}

module.exports = { passOn, landed, coins };
