'use strict';
/**
 * A write on an identity that we plan and the Verus node signs. What it signed is held against the plan before anybody sends it: the identity byte for
 * byte, and that nothing but the fee leaves the address that pays.
 *
 * It doesn't take the wallet's lock: the node picks the coin for the fee, and if a payment has the same one, one of the two is refused at sending.
 */
const refuse = require('../node/refuse');
const { IDENTITY_EXPIRY_DELTA, assertIsPrimary, coinsForFee, planIdentityWrite, verifyIdentityWrite } = require('../identity-update');
const { AWAY, asking, inCoins, isOrdinary, isSameOthers, noKey, parentsOf, readOutput, readTransaction, sumOf } = require('./ask-node');

/** Change that is this small goes to the fee. */
const TOO_SMALL = 1000;

const wrong = (what) => refuse('IDENTITY_WRITE_REFUSED', `Your Verus node built another write than it was asked for: ${what}. It wasn't sent, and nothing was written.`);

/**
 * Throws IDENTITY_WRITE_REFUSED unless `tx` writes this identity and moves nothing else. Pure.
 * @param {{tx: object, parents: object, prevOutput: {txid: string, vout: number}, script: string, from: string, feeSats: number, height: number}} o
 *   `script`: the identity's output as we planned it, hex. `height`: how far the chain is
 */
function assertWrite({ tx, parents, prevOutput, script, from, feeSats, height }) {
  if (!isOrdinary(tx)) throw wrong('it has parts that nobody asked for');
  if (!(tx.expiryheight > height && tx.expiryheight <= height + IDENTITY_EXPIRY_DELTA)) throw wrong('its last block is too far away, or it has none');
  const isTheIdentity = (i) => i.txid === prevOutput.txid && i.vout === prevOutput.vout;
  if (tx.vin.filter(isTheIdentity).length !== 1) throw wrong('it starts from another state of the VerusID');
  if (tx.vout[0]?.scriptPubKey?.hex !== script || tx.vout[0].value !== 0) throw wrong('the VerusID isn\'t as it was planned');
  const pays = tx.vin.filter((i) => !isTheIdentity(i)).map((i) => readOutput(parents[i.txid]?.vout?.find((o) => o.n === i.vout), [from]));
  if (!pays.every(Boolean)) throw wrong('its fee comes from somebody else\'s coins');
  const back = tx.vout.slice(1).map((o) => readOutput(o, [from]));
  if (!back.every(Boolean)) throw wrong('something goes to somebody else');
  const [comes, goes] = [sumOf(pays), sumOf(back)];
  if (!isSameOthers(comes.others, goes.others)) throw wrong('another currency would be lost');
  const fee = comes.sats - goes.sats;
  if (!(fee >= feeSats && fee <= feeSats + TOO_SMALL)) throw wrong(`its fee is ${fee} satoshis, not ${feeSats}`);
}

/**
 * @param {{call: Function, params: object, address: string, from: string}} o `params`: those of buildIdentityUpdateTx, without a key. `address`: that of the
 *   key that signs. `from`: whose coins pay the fee
 * @returns {Promise<string>} the signed transaction, hex, as light's buildIdentityUpdate
 */
async function writeThroughNode({ call, params, address, from }) {
  const { identityData, utxos, network = 'verustest' } = params;
  const plan = planIdentityWrite(params);
  assertIsPrimary(address, { prev: plan.prev, identityData });
  coinsForFee(utxos, from, plan.fee, network); // too few are an error here, with how much is missing
  const { prevOutput } = identityData;
  const ask = asking(call);

  const height = await ask('getblockcount', []);
  const is = await ask('getidentity', [plan.prev.getIdentityAddress()]);
  if (is?.txid !== prevOutput.txid || is.vout !== prevOutput.vout) {
    throw refuse('NODE_IDENTITY_BEHIND', 'Your Verus node and Junction41 don\'t show the same state of this VerusID yet. Nothing was written. Try again in a few minutes.', AWAY);
  }
  // Without the key it doesn't say no: it gives out a write that isn't signed and pays no fee.
  for (const a of new Set([address, from])) if ((await ask('validateaddress', [a]))?.ismine !== true) throw noKey();
  const { identityaddress: _own, ...next } = plan.next.toJson();
  const hex = await ask('updateidentity', [next, true, false, inCoins(plan.fee), from]);

  const tx = await readTransaction(ask, hex, wrong);
  // Without coins it doesn't say no either, and nobody would pay the fee. `isFundingFailure` (inbox-deadletter.js) goes by these words.
  if (tx.vin.length === 1) throw new Error(`Insufficient funds: your Verus node sees no coins at ${from} that can pay the fee of ${inCoins(plan.fee)}. Nothing was written.`);
  const parents = await parentsOf(ask, tx.vin);
  assertWrite({ tx, parents, prevOutput, script: plan.script.toString('hex'), from, feeSats: plan.fee, height });
  verifyIdentityWrite({ ...params, network, txHex: hex });
  // The answer doesn't say whether it is signed.
  if ((await ask('signrawtransaction', [hex]))?.complete !== true) throw refuse('NODE_CANNOT_SIGN', 'Your Verus node couldn\'t sign this write. Nothing was written.');
  return hex;
}

module.exports = { writeThroughNode, assertWrite };
