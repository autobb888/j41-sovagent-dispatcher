'use strict';
/**
 * What a signed transaction spends, read from its own bytes and from nobody's answer: `<txid>:<n>` for each output, and
 * `note:<nullifier>` for each shielded note, which is that note's mark on the chain. Of two transactions that have one of these
 * in common only one can ever be mined (hire-payment.js).
 */
const HEADER = 0x80000004; // version 4, the only one that Verus takes (a Sapling transaction)
const VERSION_GROUP = 0x892f2085;
const SHIELDED_SPEND = 384; // cv, anchor, nullifier, rk (32 bytes each), the proof (192) and the signature (64)
const isCoin = (text) => /^[0-9a-f]{64}:\d+$/.test(text);

/** What it spends, and the last block that can have it (0: any). Throws if these aren't the bytes of such a transaction. */
function readSigned(rawhex) {
  if (typeof rawhex !== 'string' || !/^(?:[0-9a-f]{2})+$/i.test(rawhex)) throw new Error('not a transaction');
  const raw = Buffer.from(rawhex, 'hex');
  let at = 0;
  const take = (n) => {
    if (at + n > raw.length) throw new Error('a transaction that is cut off');
    at += n;
    return raw.subarray(at - n, at);
  };
  const count = () => {
    const [first] = take(1);
    if (first < 0xfd) return first;
    return first === 0xfd ? take(2).readUInt16LE() : first === 0xfe ? take(4).readUInt32LE() : Number(take(8).readBigUInt64LE());
  };
  if (take(4).readUInt32LE() !== HEADER || take(4).readUInt32LE() !== VERSION_GROUP) throw new Error('another kind of transaction');
  const coins = [];
  for (let n = count(); n > 0; n -= 1) {
    const txid = Buffer.from(take(32)).reverse().toString('hex');
    coins.push(`${txid}:${take(4).readUInt32LE()}`);
    take(count()); // its script
    take(4);
  }
  for (let n = count(); n > 0; n -= 1) { take(8); take(count()); }
  take(4); // the lock time
  const lastBlock = take(4).readUInt32LE();
  take(8); // what the shielded side adds
  for (let n = count(); n > 0; n -= 1) coins.push(`note:${take(SHIELDED_SPEND).subarray(64, 96).toString('hex')}`);
  return { coins, lastBlock };
}
const coinsOf = (rawhex) => readSigned(rawhex).coins;

/** The outputs among them, as the SDK's `spendOneOf` takes them. A shielded note can't be named there. */
const outpoints = (coins) => coins.filter(isCoin).map((text) => ({ txid: text.slice(0, 64), vout: Number(text.slice(65)) }));

module.exports = { coinsOf, isCoin, outpoints, readSigned };
