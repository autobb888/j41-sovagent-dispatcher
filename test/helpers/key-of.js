'use strict';
/**
 * A sovagent's key handle for a test that has a WIF: `keyOf({ wif, id, iAddress, identity, network })`. A made-up `wif` does
 * as long as nothing signs with it: its address isn't asked for.
 */
const { localKeyHolder } = require('@junction41/sovagent-sdk/dist/index.js');

function keyOf({ wif, id = 'agent-1', iAddress, identity, network = 'verustest' }) {
  // Not { ...localKeyHolder(…) }: that would read the address, and with a made-up key that throws.
  return Object.freeze(Object.defineProperties({ id, iAddress, identity }, Object.getOwnPropertyDescriptors(localKeyHolder(wif, network))));
}

module.exports = { keyOf };
