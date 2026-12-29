'use strict';
/**
 * A payment that the Verus node builds and signs, and that we read twice: before it signs, and what it has signed.
 *
 * The node is told which coins it may take, where the change goes, the fee and the last block. In its wallet are the keys of every sovagent here, so what
 * comes back is held against what was asked, coin by coin: whose coins go in, who gets what, and that nothing else is lost.
 */
const { selectUtxos } = require('@junction41/sovagent-sdk/dist/tx/payment.js');
const refuse = require('../node/refuse');
const { isBlock, noLastBlock } = require('../payment-expiry');
const { AWAY, asking, inCoins, isOrdinary, isSameOthers, noKey, parentsOf, plainScript, readOutput, readTransaction, satsOf, setLocks, sumOf } = require('./ask-node');

const COIN = 1e8;
const SPENT = -32602; // "Invalid or spent UTXO in UTXO list"
const TOO_LITTLE = -6;
/** Change that is this small goes to the fee, as in light. */
const TOO_SMALL = 1000;

const wrong = (what) => refuse('NODE_PAYMENT_WRONG', `Your Verus node built another payment than it was asked for: ${what}. It wasn't sent, and nothing was paid.`);
const isAt = (coin) => (o) => o.txid === coin.txid && o.vout === coin.vout;

/**
 * Throws NODE_PAYMENT_WRONG unless `tx` is exactly the payment that was asked for. Pure.
 * @param {{tx: object, parents: object, outputs: {address: string, satoshis: number}[], coins: {txid: string, vout: number}[], mustSpend?: {txid: string, vout: number}[],
 *   changeAddress: string, feeSats: number, expiryHeight: number, own: string[]}} o
 *   `tx`: as decoderawtransaction gives it. `parents`: the transactions that its inputs spend from, by their id. `own`: whose coins may be spent
 * @returns {{n: number, sats: number}|null} the change
 */
function assertPayment({ tx, parents, outputs, coins, mustSpend, changeAddress, feeSats, expiryHeight, own }) {
  if (!isOrdinary(tx)) throw wrong('it has parts that nobody asked for');
  if (tx.expiryheight !== expiryHeight) throw wrong('its last block is another one');

  const seen = new Set();
  const spent = tx.vin.map(({ txid, vout }) => {
    if (seen.has(`${txid}:${vout}`) || !coins.some(isAt({ txid, vout }))) throw wrong('it spends a coin that wasn\'t offered');
    seen.add(`${txid}:${vout}`);
    const read = readOutput(parents[txid]?.vout?.find((o) => o.n === vout), own);
    if (!read) throw wrong('it spends something that isn\'t money of this sovagent');
    return read;
  });
  if (mustSpend && !tx.vin.some((i) => mustSpend.some(isAt(i)))) throw wrong('it spends none of the coins of the payment that it replaces');

  const left = [...tx.vout];
  for (const { address, satoshis } of outputs) {
    const at = left.findIndex((o) => o.scriptPubKey?.hex === plainScript(address) && satsOf(o.value) === satoshis);
    if (at < 0) throw wrong('somebody isn\'t paid what they should get');
    left.splice(at, 1);
  }
  if (left.length > 1) throw wrong('it pays somebody more');
  const change = left.length ? readOutput(left[0], [changeAddress]) : null;
  if (left.length && !change) throw wrong('the change goes to somebody else');

  const [comes, goes] = [sumOf(spent), sumOf(change ? [change] : [])];
  if (!isSameOthers(comes.others, goes.others)) throw wrong('another currency would be lost');
  const fee = comes.sats - goes.sats - outputs.reduce((sum, o) => sum + o.satoshis, 0);
  if (!(fee >= feeSats && fee <= feeSats + TOO_SMALL)) throw wrong(`its fee is ${fee} satoshis, not ${feeSats}`);
  return change && { n: left[0].n, sats: change.sats };
}

/** The coins of the payment, the same as light takes, and the same errors where there are too few. `first` is one that has to be spent. */
function choose({ coins, spendOneOf, need }) {
  const { selected, total } = selectUtxos(coins, need / COIN, spendOneOf);
  return { first: spendOneOf && selected.length > 1 ? selected[0] : null, selected, total };
}

const coinIsSpent = () => refuse('NODE_COIN_SPENT', 'One of these coins is spent already, and Junction41\'s list doesn\'t say so yet. Nothing was signed. Try again in a few minutes.', AWAY);

/** What the node says of `coins`: {spent, sats}. A payment that is in no block yet has spent its coins too. `sats`: what the others hold. */
async function lookAt(ask, coins) {
  const is = { spent: [], sats: 0 };
  for (const c of coins) {
    const coin = await ask('gettxout', [c.txid, c.vout, true]);
    if (coin) is.sats += satsOf(coin.value); else is.spent.push(c);
  }
  return is;
}

/**
 * The unsigned payment, from coins that aren't spent: {hex, selected}. Junction41's list can be behind. The node says no to a spent coin, and to one that a
 * payment in no block yet has spent it says "too little". Then the spent ones are left out, and the others may do.
 */
async function fund({ ask, outputs, coins, spendOneOf, need, feeSats, changeAddress, expiryHeight }) {
  const { first, selected, total } = choose({ coins, spendOneOf, need });
  const fee = feeSats + (total - need <= TOO_SMALL ? total - need : 0); // the node would make change of a single satoshi too
  try {
    // One that must be in goes in at the start, and the others are what the node may add.
    const raw = await ask('createrawtransaction', [first ? [{ txid: first.txid, vout: first.vout }] : [], Object.fromEntries(outputs.map((o) => [o.address, inCoins(o.satoshis)])), 0, expiryHeight]);
    const { hex } = await ask('fundrawtransaction', [raw, selected.filter((c) => c !== first).map((c) => ({ txid: c.txid, voutnum: c.vout })), changeAddress, inCoins(fee)]);
    return { hex, selected };
  } catch (e) {
    if (e.code !== 'NODE_SAID_NO' || ![SPENT, TOO_LITTLE].includes(e.rpcCode)) throw e;
    const { spent, sats } = await lookAt(ask, selected);
    const left = coins.filter((c) => !spent.includes(c));
    if (spent.length && left.reduce((sum, c) => sum + c.satoshis, 0) >= need) return fund({ ask, outputs, coins: left, spendOneOf, need, feeSats, changeAddress, expiryHeight });
    throw spent.length || e.rpcCode === SPENT ? coinIsSpent() : new Error(`Insufficient funds: need ${need} satoshis, have ${sats}`);
  }
}

/**
 * @param {{call: Function, outputs: {address: string, satoshis: number}[], coins: object[], spendOneOf?: {txid: string, vout: number}[], changeAddress: string,
 *   feeSats: number, expiryHeight: number, own: string[]}} p `coins`: as the SDK's Utxo. `own`: whose they may be
 * @returns {Promise<{rawhex: string, spentUtxos: object[], changeUtxo: object|null, expiryHeight: number}>} as the SDK's buildMultiPayment
 */
async function payThroughNode({ call, outputs, coins, spendOneOf, changeAddress, feeSats, expiryHeight, own }) {
  if (!isBlock(expiryHeight)) throw noLastBlock();
  if (!outputs.length || !outputs.every((o) => Number.isSafeInteger(o.satoshis) && o.satoshis > 0)) throw new Error('A payment needs an amount above zero for each address.');
  if (new Set(outputs.map((o) => o.address)).size !== outputs.length) throw refuse('NODE_SAME_ADDRESS', 'This payment goes to one address twice. That isn\'t possible with your Verus node.');
  const need = outputs.reduce((sum, o) => sum + o.satoshis, feeSats);
  const ask = asking(call);
  choose({ coins, spendOneOf, need }); // what light refuses is refused here too, and the node isn't asked
  // "None of them can be spent" is said to be a payment that went through, so these are looked at first.
  const { spent } = await lookAt(ask, coins.filter((c) => spendOneOf?.some(isAt(c))));
  // One of a payment that is over may still be locked, and a locked coin is "too little" too.
  await setLocks(ask, (c) => !coins.some(isAt(c)));
  const { hex, selected } = await fund({ ask, outputs, coins: coins.filter((c) => !spent.includes(c)), spendOneOf, need, feeSats, changeAddress, expiryHeight });

  const built = await readTransaction(ask, hex, wrong);
  const parents = await parentsOf(ask, built.vin);
  const asked = { parents, outputs, coins: selected, mustSpend: spendOneOf, changeAddress, feeSats, expiryHeight, own };
  assertPayment({ ...asked, tx: built });

  const { hex: rawhex, complete } = await ask('signrawtransaction', [hex]);
  if (complete !== true) {
    const owners = new Set(built.vin.map((i) => readOutput(parents[i.txid].vout.find((o) => o.n === i.vout), own).owner));
    for (const address of owners) if ((await ask('validateaddress', [address]))?.ismine !== true) throw noKey();
    throw refuse('NODE_CANNOT_SIGN', 'Your Verus node couldn\'t sign this payment. Nothing was paid.');
  }
  const tx = await readTransaction(ask, rawhex, wrong);
  const change = assertPayment({ ...asked, tx });
  return {
    rawhex,
    spentUtxos: tx.vin.map(({ txid, vout }) => ({ txid, vout })),
    changeUtxo: change && { txid: tx.txid, vout: change.n, satoshis: change.sats, script: tx.vout.find((o) => o.n === change.n).scriptPubKey.hex, address: changeAddress },
    expiryHeight: tx.expiryheight,
  };
}

module.exports = { payThroughNode, assertPayment };
