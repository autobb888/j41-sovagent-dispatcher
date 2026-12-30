'use strict';
/**
 * A transaction that the seller names as a refund: does a block have it, and does it pay the address of the refund the whole amount? The seller's own look
 * at the chain says so: their Verus node, or the one in config.toml. As long as that one doesn't say yes, nothing is noted.
 */
const { looksUpNothing, satsTo } = require('./contract-tx-check');
const { lookAt, nodeCalled } = require('./chain-rpc');
const { untrusted } = require('./untrusted');
const { isOwnCoin } = require('./warnings');

const COIN = 1e8;
/** Junction41 takes a hire in the chain's own coin only, by any of its names and however they are written. */
const isOwn = (coin) => isOwnCoin(String(coin).trim()) || isOwnCoin(String(coin).trim().toUpperCase());
const inWords = (sats) => (sats / COIN).toFixed(8).replace(/\.?0+$/, '');

/**
 * @param {object} o - `txid`: in small letters, `to` and `amount`: what the refund is, `coin`: its name
 * @param {number} o.taken - what this transaction pays of other things that are noted here, in coins. NaN where nobody can say how much
 * @param {object} source - the chain source (access-contract-keycheck.js)
 * @throws where it isn't so, or nobody can say, with the words for the person. `sees`: a block has it, and it doesn't fit, which a person may know better
 */
async function lookAtRefund({ txid, to, amount, coin, taken }, source) {
  const no = (why, then = '', more = {}) => Object.assign(new Error(`${why}. Nothing was noted.${then && ` ${then}`}`), more);
  const NAME_ONE = 'Name one that does, as rpc_url under [chain] in config.toml, then run this again';
  if (!isOwn(coin)) throw no(`This refund is ${untrusted(amount, 40)} ${untrusted(coin, 60)}, and only payments in the chain's own coin can be looked at here`);
  const { state, reason } = source.describe();
  if (state === 'not_configured') throw no(`No Verus node is named that could look whether ${txid} is this refund`, NAME_ONE);
  if (state === 'refused') throw no(`Whether ${txid} is this refund can't be seen: ${reason}`, 'Mend that in config.toml, then run this again');
  const node = nodeCalled(source);
  let tx;
  try { tx = await source.getTransaction(txid); } catch (e) {
    if (looksUpNothing(e)) throw no(`Whether ${txid} is this refund can't be seen: ${node} shows no transactions`, NAME_ONE);
    throw no(`Whether ${txid} is this refund can't be seen now: ${node} doesn't answer`, `Run this again once it does. If it stays so, ${lookAt(source)}`);
  }
  if (tx?.txid !== txid) throw no(`${node[0].toUpperCase()}${node.slice(1)} doesn't know ${txid}`, 'If it was sent just now, run this again once a block has it');
  if (!(tx.confirmations > 0)) throw no(`No block has ${txid} yet`, 'Run this again once one has it. One comes about every minute');
  const [pays, is] = [Number(satsTo(tx, to)), Math.round(Number(amount) * COIN)];
  if (!(is > 0 && pays >= is)) {
    const sees = `${txid} pays ${untrusted(to, 60)} ${pays ? `${inWords(pays)} ${coin}` : 'nothing'}, and this refund is ${untrusted(amount, 40)} ${coin}`;
    if (taken !== 0) throw no(`${txid} is noted here for something else already, and ${sees}`);
    throw no(sees, '', { sees });
  }
  if (!(pays - Math.round(taken * COIN) >= is)) throw no(`${txid} is noted here for something else already, and what is left of it isn't ${untrusted(amount, 40)} ${coin}`);
}

module.exports = { lookAtRefund };
