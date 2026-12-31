'use strict';
/** The money of a VerusID that only buys: at its i-address, and at the address of its key. */
const { Transaction, networks } = require('../../src/verus-utxo-lib');
const { plain, scriptOf } = require('./mixed-coins');

/** What lies there, as Junction41 lists it: a payment counts once a block has it. `sent`: who got what, in the order in which it left. */
function purse(I, R, ...sats) {
  const p = { coins: sats.map((n) => plain(R, n)), sent: [], open: [] };
  p.takes = (rawhex) => {
    const tx = Transaction.fromHex(rawhex, networks.verustest);
    const at = { [scriptOf(I)]: I, [scriptOf(R)]: R };
    const is = { txid: tx.getId(), from: tx.ins.map((i) => Buffer.from(i.hash).reverse().toString('hex')), to: tx.outs.map((o) => [at[o.script.toString('hex')] ?? 'somebody else', o.value]) };
    p.sent.push(is);
    p.open.push(is);
    return is.txid;
  };
  p.block = () => {
    for (const { txid, from, to } of p.open.splice(0)) {
      p.coins = [...p.coins.filter((c) => !from.includes(c.txid)), ...to.flatMap(([address, satoshis], vout) => (address === 'somebody else' ? [] : [{ ...plain(address, satoshis), txid, vout }]))];
    }
  };
  return p;
}

module.exports = { purse };
