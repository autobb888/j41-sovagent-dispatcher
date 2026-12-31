'use strict';
/**
 * The coins of what was signed here and may still go through: a refund, a payment, a refund that an owner paid. Nothing else may spend one: what was signed
 * could never be mined then, and whoever waits for its money waits for nothing. The signed transactions stand in files, which are read at each question, so
 * every program of this computer knows of them, also after a restart.
 *
 * What our own code or our node pays with is chosen from the client's list of coins, and there they are left out (signer/session.js). The one thing where a
 * node picks for itself is a write on an identity: signer/node-identity.js tells it.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DEAD_AFTER_BLOCKS, isBlock } = require('./payment-expiry');
const { isCoin, readSigned } = require('./tx-coins');

const HOUR = 3600_000;
/** A payment has an hour to get into a block. Older notes aren't read each time: there is one for every payment that was ever made. */
const LOOK_BACK_MS = 24 * HOUR;
const OF_ONE_JOB = /^(?:extensions|rework)-/;

const namesIn = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
const docOf = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const isRecent = (file) => { try { return Date.now() - fs.statSync(file).mtimeMs < LOOK_BACK_MS; } catch { return false; } };

/** The signed transactions of this dispatcher that nobody has called over. */
function signedHere(dir) {
  const refunds = path.join(dir, 'refund-locks'); // those that wait for a block, and those that count already and could still lose theirs (lists/refunds.js)
  const payments = path.join(dir, 'payments');
  const folders = [payments, ...namesIn(payments).filter((name) => OF_ONE_JOB.test(name)).map((name) => path.join(payments, name))];
  return [
    ...namesIn(refunds).filter((name) => /\.(?:inflight|kept)\.json$/.test(name)).map((name) => docOf(path.join(refunds, name))).filter((m) => !m?.isOver),
    ...folders.flatMap((folder) => namesIn(folder).filter((name) => name.endsWith('.json')).map((name) => path.join(folder, name)).filter(isRecent).map(docOf)),
    ...Object.values(docOf(path.join(dir, 'hosted-refunds.json')) ?? {}),
  ].map((doc) => doc?.rawhex).filter(Boolean);
}

const folder = () => path.join(os.homedir(), '.j41', 'dispatcher');

/** @returns {Set<string>} `<txid>:<n>` of each kept coin, where the chain is at `height`. Null: nobody said how far it is, and then none is free yet */
function keptCoins(height = null, dir = folder()) {
  const kept = new Set();
  for (const rawhex of signedHere(dir)) {
    let its;
    try { its = readSigned(rawhex); } catch { continue; } // no transaction, so no block takes it
    if (isBlock(height) && isBlock(its.lastBlock) && height >= its.lastBlock + DEAD_AFTER_BLOCKS) continue;
    for (const coin of its.coins.filter(isCoin)) kept.add(coin);
  }
  return kept;
}

const nameOf = ({ txid, vout }) => `${String(txid).toLowerCase()}:${vout}`;
const LEFT_OUT = new WeakMap();

/** From now on the coins that this client lists are without the kept ones. `heightNow` is asked only where there is one in the list. */
function withoutKept(client, heightNow) {
  const all = client.getUtxos;
  client.getUtxos = async (...a) => {
    const answer = await all.apply(client, a);
    if (!Array.isArray(answer?.utxos)) return answer;
    const any = keptCoins();
    if (!answer.utxos.some((u) => any.has(nameOf(u)))) return answer;
    const kept = keptCoins(await heightNow().catch(() => null));
    const utxos = answer.utxos.filter((u) => !kept.has(nameOf(u)));
    LEFT_OUT.set(utxos, answer.utxos.filter((u) => kept.has(nameOf(u))));
    return { ...answer, utxos, count: utxos.length };
  };
}

/** Satoshis that were left out of this list. */
const keptSats = (utxos) => (LEFT_OUT.get(utxos) ?? []).reduce((sum, u) => sum + u.satoshis, 0);

/** What was left out of this list, for a person who hears that there is too little. '' where nothing was. */
function keptWords(utxos, coin) {
  const sats = keptSats(utxos);
  return sats ? `${sats / 1e8} ${coin} more lie there, but a refund or a payment that was signed here before and isn't in a block yet needs them. Try again in a few minutes.` : '';
}

module.exports = { keptCoins, keptSats, keptWords, nameOf, withoutKept };
