'use strict';
/**
 * A write on an identity that we plan and the Verus node signs. How the identity is now is the node's own word: what Junction41 says of it is held against
 * that before anything is planned. And what the node signed is held against the plan before anybody sends it: the identity byte for byte, and that nothing
 * but the fee leaves the address that pays.
 *
 * It doesn't take the wallet's lock. The node picks the coin for the fee, and is told before which ones it has to leave alone: those of what was signed here and
 * may still go through (kept-coins.js). If a payment takes the same one while this is built, one of the two is refused at sending.
 */
const { rpcChainSource } = require('../access-contract-keycheck');
const refuse = require('../node/refuse');
const { IDENTITY_EXPIRY_DELTA, asHex, assertIsPrimary, coinsForFee, decodeIdentityScriptHex, identityToWrite, planIdentityWrite, verifyIdentityWrite } = require('../identity-update');
const { labelOf } = require('../key-names');
const { keptCoins, nameOf } = require('../kept-coins');
const { outpoints } = require('../tx-coins');
const { AWAY, asking, inCoins, isOrdinary, isSameOthers, noKey, parentsOf, readOutput, readTransaction, setLocks, sumOf } = require('./ask-node');

const WITH_WAITING = -1; // the height: what no block has yet counts too
const NOT_FOUND = -5; // "Identity not found"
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

/** What a person knows the parts of an identity by. The one that has none of these names differs in its bytes alone. */
const PARTS = {
  primaryaddresses: 'its addresses', minimumsignatures: 'how many of them sign', revocationauthority: 'who may revoke it', recoveryauthority: 'who may recover it',
  privateaddress: 'its private address', flags: 'its flags', timelock: 'its time lock', contentmap: 'what stands on it', contentmultimap: 'what stands on it',
};
const isSame = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** No delay but a fault, or worse: nobody tries that again without a person having seen it. */
const differs = (name, parts) => refuse('NODE_IDENTITY_DIFFERS', `Junction41 gave another state of ${name}@ than the chain has, as your own Verus node reads it there: ${
  [...new Set(parts)].join(', ') || 'its bytes'}. Nothing was written. That isn't a delay: ask Junction41 what is wrong there before you try again.`);

function partsOf(theirs, ours) {
  let said;
  try { said = decodeIdentityScriptHex(theirs).toJson(); } catch { return []; }
  const is = ours.toJson();
  return Object.keys(PARTS).filter((part) => !isSame(said[part], is[part])).map((part) => PARTS[part]);
}

/** Of our keys, the values as Junction41 reads them out: a planner goes by these. Any other key is carried on as its bytes. `asNode`: as our node reads them out. */
function isReadOutRight(said, is, { asNode, network }) {
  if (said && isSame(said, asNode)) return true;
  try {
    return [...new Set([...Object.keys(said ?? {}), ...Object.keys(is ?? {})])].filter((k) => labelOf(k, network))
      .every((k) => isSame([said?.[k] ?? []].flat().map(asHex), is?.[k] ?? []));
  } catch { return false; } // a value that nobody can write
}

/** The offers of a seller who has moved stand in more than one update: from which block on they count, and each with its bytes. */
const countingIn = (content) => content && [content.since, (content.values ?? []).filter((v) => v.key === 'listing.offer').map((v) => `${v.item} ${v.value}`).sort()];

/**
 * Throws unless Junction41's word for this identity is the node's: NODE_IDENTITY_BEHIND where one of the two may only be behind, and NODE_IDENTITY_DIFFERS where
 * they name the same output of the same transaction, and say that something else stands in it. `who`: the i-address
 * @returns {Promise<object>} the transaction that wrote it, as the node has it
 */
async function holdState({ ask, who, identityData: { prevOutput, identity, content }, network }) {
  const is = await ask('getidentity', [who]).catch((e) => { if (e.code === 'NODE_SAID_NO' && e.rpcCode === NOT_FOUND) return null; throw e; });
  const tx = is?.txid === prevOutput.txid && is.vout === prevOutput.vout ? await ask('getrawtransaction', [is.txid, 1]) : null;
  const hex = tx?.vout?.find((o) => o.n === is.vout)?.scriptPubKey?.hex;
  if (!hex) throw refuse('NODE_IDENTITY_BEHIND', 'Your Verus node and Junction41 don\'t show the same state of this VerusID yet. Nothing was written. Try again in a few minutes.', AWAY);
  const ours = decodeIdentityScriptHex(hex);
  const { name, contentmultimap } = ours.toJson();
  if (hex !== prevOutput.scriptHex) throw differs(name, partsOf(prevOutput.scriptHex, ours));
  if (!isReadOutRight(identity.contentmultimap, contentmultimap, { asNode: is.identity?.contentmultimap, network })) throw differs(name, [PARTS.contentmultimap]);
  if (content && content.refused !== 'history_too_long') { // then none of them counts, and only a move or a renewal goes on, out of the node's own history (history.js)
    const own = await rpcChainSource({ network, rpc: { call: ask } }).getContentNow(who);
    if (!isSame(countingIn(content), countingIn(own))) throw differs(name, ['its offers']);
  }
  return tx;
}

/**
 * @param {{call: Function, params: object, address: string, from: string, said?: (what: string|null) => void}} o `params`: those of buildIdentityUpdateTx, without a
 *   key. `address`: that of the key that signs. `from`: whose coins pay the fee. `said`: hears that Junction41 gave another state than the chain has, or null when
 *   it is the same
 * @returns {Promise<string>} the signed transaction, hex, as light's buildIdentityUpdate
 */
async function writeThroughNode({ call, params, address, from, said = () => {} }) {
  const { identityData, utxos, network = 'verustest' } = params;
  const ask = asking(call);
  const who = identityToWrite(identityData, params.iAddress).getIdentityAddress(); // of another one the node isn't asked

  const height = await ask('getblockcount', []);
  let before;
  try { before = await holdState({ ask, who, identityData, network }); } catch (e) {
    if (e.code === 'NODE_IDENTITY_DIFFERS') said(e.message);
    throw e;
  }
  said(null);
  const plan = planIdentityWrite(params);
  assertIsPrimary(address, { prev: plan.prev, identityData });
  coinsForFee(utxos, from, plan.fee, network); // too few are an error here, with how much is missing
  const { prevOutput } = identityData;
  // Without the key it doesn't say no: it gives out a write that isn't signed and pays no fee.
  for (const a of new Set([address, from])) if ((await ask('validateaddress', [a]))?.ismine !== true) throw noKey();
  const { identityaddress: _own, ...next } = plan.next.toJson();
  const kept = () => keptCoins(height);
  const now = kept();
  await setLocks(ask, (c) => now.has(nameOf(c)), outpoints([...now]));
  const hex = await ask('updateidentity', [next, true, false, inCoins(plan.fee), from]);

  const tx = await readTransaction(ask, hex, wrong);
  // It starts from what it knows last, and that may be a write of ours that no block has yet.
  if (!tx.vin.some((i) => i.txid === prevOutput.txid && i.vout === prevOutput.vout) && (await ask('getidentity', [who, WITH_WAITING]))?.txid !== prevOutput.txid) {
    throw refuse('NODE_WRITE_WAITS', 'An earlier write of this VerusID isn\'t in a block yet, and the next one has to start from it. Nothing was written. Try again in a few minutes.', { retryable: true });
  }
  // Without coins it doesn't say no either, and nobody would pay the fee. `isFundingFailure` (inbox-deadletter.js) goes by these words.
  if (tx.vin.length === 1) throw new Error(`Insufficient funds: your Verus node sees no coins at ${from} that can pay the fee of ${inCoins(plan.fee)}. Nothing was written.`);
  const needed = kept(); // one may have been signed while the node was at it
  if (tx.vin.some((i) => needed.has(nameOf(i)))) throw wrong('it spends a coin that a refund or a payment that was signed here before needs');
  const parents = await parentsOf(ask, tx.vin, { [before.txid]: before });
  assertWrite({ tx, parents, prevOutput, script: plan.script.toString('hex'), from, feeSats: plan.fee, height });
  verifyIdentityWrite({ ...params, network, txHex: hex });
  // The answer doesn't say whether it is signed.
  if ((await ask('signrawtransaction', [hex]))?.complete !== true) throw refuse('NODE_CANNOT_SIGN', 'Your Verus node couldn\'t sign this write. Nothing was written.');
  return hex;
}

module.exports = { writeThroughNode, assertWrite };
