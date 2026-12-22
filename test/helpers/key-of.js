'use strict';
/**
 * A sovagent's key handle for a test that has a WIF: `keyOf({ wif, id, iAddress, identity, network })`. A made-up `wif` does
 * as long as nothing signs with it. `over` puts functions of the test in place: `keyOf({ wif }, { signMessage: async () => … })`.
 * Not `{ ...keyOf(…), signMessage }`: copying reads the address, and with a made-up key that throws.
 */
const { lightKey } = require('../../src/signer/light');

function keyOf({ wif, id = 'agent-1', iAddress, identity, network = 'verustest' }, over) {
  const key = lightKey({ id, wif, network, iAddress, identity });
  return over ? Object.freeze(Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(key), ...Object.getOwnPropertyDescriptors(over) })) : key;
}

module.exports = { keyOf };
