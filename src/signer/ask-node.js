'use strict';
/** How the signer asks the node (src/node/index.js), and how it reads what the node built. */
const { buildP2IDScript } = require('@junction41/sovagent-sdk/dist/tx/payment.js');
const crypto = require('node:crypto');
const refuse = require('../node/refuse');
const { fromBase58Check } = require('../verus-primitives');

/** These are about what was asked. Every other error of `node.call` is about the node: it is off, behind, too slow, or somebody else's. */
const ABOUT_WHAT_WAS_ASKED = ['NODE_SAID_NO', 'NODE_CALL_REFUSED', 'NODE_METHOD'];
const AWAY = { isSignerAway: true, retryable: true };

/** `node.call`, whose errors say whether the node was away. Such an error says nothing about what was to be signed. */
const asking = (call) => async (method, params, options) => {
  try { return await call(method, params, options); } catch (e) {
    if (String(e?.code).startsWith('NODE_') && !ABOUT_WHAT_WAS_ASKED.includes(e.code)) Object.assign(e, AWAY);
    throw e;
  }
};

/** The script that pays an address and holds nothing but the chain's own coin. */
function plainScript(address) {
  if (address.startsWith('i')) return buildP2IDScript(address).toString('hex');
  return `76a914${Buffer.from(fromBase58Check(address).hash).toString('hex')}88ac`;
}

/** The id that these bytes have on the chain. */
function idOf(hex) {
  const once = crypto.createHash('sha256').update(Buffer.from(hex, 'hex')).digest();
  return crypto.createHash('sha256').update(once).digest().reverse().toString('hex');
}

const COIN = 1e8;
const satsOf = (coins) => Math.round(coins * COIN);
/** An amount as text, with its 8 decimals: as a number it could come out as another one. */
const inCoins = (sats) => `${Math.floor(sats / COIN)}.${String(sats % COIN).padStart(8, '0')}`;

/**
 * What an output holds and whose it is: {owner, sats, others: Map(currency → amount)}, or null where that can't be said. Only money is read: a plain output
 * of one of `owners`, or one that holds other currencies too. A VerusID, a listing of a currency and whatever else a script can be is null.
 * @param {object} o - as decoderawtransaction and getrawtransaction give it
 * @param {string[]} owners - who can be the owner
 */
function readOutput(o, owners) {
  const is = o?.scriptPubKey;
  const sats = satsOf(o?.value);
  if (!is || !Number.isSafeInteger(sats) || sats < 0) return null;
  const plain = owners.find((a) => plainScript(a) === is.hex);
  if (plain) return { owner: plain, sats, others: new Map() };
  const holds = is.reserveoutput?.currencyvalues;
  if (!holds || is.addresses?.length !== 1 || !owners.includes(is.addresses[0])) return null;
  return { owner: is.addresses[0], sats, others: new Map(Object.entries(holds).map(([id, amount]) => [id, satsOf(amount)])) };
}

/** Sums of what `readOutput` gives: {sats, others}. */
function sumOf(read) {
  const others = new Map();
  for (const r of read) for (const [id, amount] of r.others) others.set(id, (others.get(id) ?? 0) + amount);
  return { sats: read.reduce((sum, r) => sum + r.sats, 0), others };
}

/** Whether nothing of another currency goes missing or comes from nowhere. */
const isSameOthers = (a, b) => [...new Set([...a.keys(), ...b.keys()])].every((id) => (a.get(id) ?? 0) === (b.get(id) ?? 0));

/** A transaction, read by the node, and it is the one with these bytes. */
async function readTransaction(ask, hex, wrong) {
  const tx = await ask('decoderawtransaction', [hex]);
  if (!Array.isArray(tx?.vin) || !Array.isArray(tx.vout) || tx.txid !== idOf(hex)) throw wrong('it can\'t be read');
  return tx;
}

/** The transactions whose outputs these inputs spend: {[txid]: transaction}. `known`: those that the node gave already. */
async function parentsOf(ask, vin, known = {}) {
  const parents = { ...known };
  for (const { txid } of vin) parents[txid] ??= await ask('getrawtransaction', [txid, 1]);
  return parents;
}

/** Private parts, or a time before which it can't be mined: we ask for neither. */
const isOrdinary = (tx) => tx.locktime === 0 && ![tx.vjoinsplit, tx.vShieldedSpend, tx.vShieldedOutput].some((part) => part?.length);

const noKey = () => refuse('NODE_NO_KEY', 'The node doesn\'t have this key yet: j41-dispatcher signing full puts it in. Nothing was signed.', AWAY);

/**
 * Which coins the node must not pick by itself, from now on: those that `isKept` says, and `more`, which it may not know as locked yet. Asked anew before each
 * use: its locks are in its memory alone, and somebody may have started it again. A payment names its coins, and those it takes locked or not.
 * @param {(coin: {txid: string, vout: number}) => boolean} isKept - of the ones that it holds locked now
 */
async function setLocks(ask, isKept, more = []) {
  const locked = (await ask('listlockunspent', [])).map(({ txid, vout }) => ({ txid, vout }));
  const free = locked.filter((c) => !isKept(c));
  if (free.length) await ask('lockunspent', [true, free]);
  const add = more.filter((c) => !locked.some((l) => l.txid === c.txid && l.vout === c.vout));
  if (add.length) await ask('lockunspent', [false, add]);
}

module.exports = { AWAY, asking, idOf, inCoins, isOrdinary, isSameOthers, noKey, parentsOf, plainScript, readOutput, readTransaction, satsOf, setLocks, sumOf };
