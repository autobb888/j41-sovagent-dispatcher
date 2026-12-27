'use strict';
/**
 * Pieces of money that hold another currency beside the chain's coin, with the scripts that a Verus node gives them (getaddressutxos, 1.3.0-3), and
 * plain ones beside them. 10 of a currency are in each.
 */
const { buildP2IDScript } = require('@junction41/sovagent-sdk/dist/tx/payment.js');
const { address: addresses, networks } = require('../../src/verus-utxo-lib');

const OTHER = { id: 'i7xKUpKQDSriYFfgHYfRpFc2uzRKWLDkjW', name: 'bridge', amount: 10 };
let n = 0;
const piece = (address, satoshis, script, more) => ({ txid: `f${(n += 1).toString(16)}`.padEnd(64, '0'), vout: 0, address, satoshis, height: 900, script, ...more });
/** `isNamed`: Junction41 says what else is in it. An older one doesn't, and the script does. */
function mixed(address, satoshis, { isNamed = true } = {}) {
  const hash = addresses.fromBase58Check(address).hash.toString('hex');
  const held = '1a0131222c229f754588c9af7e66e355264e94240a2282dbea930075';
  const script = address.startsWith('i') ? `1b04030001011504${hash}cc3604030901011504${hash}${held}` : `1a040300010114${hash}cc35040309010114${hash}${held}`;
  return piece(address, satoshis, script, isNamed ? { otherCurrencies: [OTHER] } : {});
}
/** The script of an address, or of a VerusID, that holds nothing but the coin. */
const scriptOf = (address) => (address.startsWith('i') ? buildP2IDScript(address) : addresses.toOutputScript(address, networks.verustest)).toString('hex');
const plain = (address, satoshis) => piece(address, satoshis, scriptOf(address));

module.exports = { mixed, plain, scriptOf };
