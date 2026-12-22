'use strict';
/** Transactions with the bytes of real ones, and a chain that mines them: of two that spend one coin, only the first. */
const { createHash } = require('node:crypto');
const { coinsOf } = require('../../src/tx-coins');

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const sha = (b) => createHash('sha256').update(b).digest();

/** A coin that isn't one of anybody else's: `<txid>:<n>`. */
const coin = (n, vout = 0) => `${n.toString(16).padStart(2, '0').repeat(32)}:${vout}`;

/** `ins`: coins; `notes`: nullifiers; `more` makes it another transaction with the same inputs. {txid, rawhex, expiryHeight} */
function rawTx({ ins = [], notes = [], last = 0, more = 0 }) {
  const raw = Buffer.concat([
    u32(0x80000004), u32(0x892f2085),
    Buffer.from([ins.length]), ...ins.flatMap((text) => { const [txid, vout] = text.split(':'); return [Buffer.from(txid, 'hex').reverse(), u32(Number(vout)), Buffer.from([2, 0x51, 0x51]), u32(0xffffffff)]; }),
    Buffer.from([1]), Buffer.alloc(8, 1 + more), Buffer.from([1, 0x51]),
    u32(0), u32(last), Buffer.alloc(8),
    Buffer.from([notes.length]), ...notes.map((nf) => Buffer.concat([Buffer.alloc(64, 3), Buffer.from(nf, 'hex'), Buffer.alloc(288, 4)])),
    Buffer.from([0, 0]), Buffer.alloc(64, 5),
  ]);
  return { txid: Buffer.from(sha(sha(raw))).reverse().toString('hex'), rawhex: raw.toString('hex'), expiryHeight: last };
}

/** The true chain. `mine` takes what still can be mined, in the order given, and says what it took. */
function chain(height = 1000) {
  const spent = new Set();
  const mined = new Set();
  return {
    height, mined, spent,
    mine(txs) {
      const took = [];
      for (const { txid, rawhex, expiryHeight } of txs) {
        const coins = coinsOf(rawhex);
        if (mined.has(txid) || expiryHeight < this.height || coins.some((c) => spent.has(c))) continue;
        for (const c of coins) spent.add(c);
        mined.add(txid);
        took.push(txid);
      }
      return took;
    },
  };
}

module.exports = { coin, rawTx, chain };
