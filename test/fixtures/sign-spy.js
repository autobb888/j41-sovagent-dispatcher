'use strict';
// Preloaded into a CLI child (NODE_OPTIONS=--require) by test/dataset-hire-cli.test.js: every message signed through
// the SDK's signMessage export is appended, one JSON string a line, to SIGN_SPY_LOG. It signs as before.
const fs = require('node:fs');
const path = require('node:path');

const log = process.env.SIGN_SPY_LOG;
if (log) {
  const sign = require(path.join(__dirname, '..', '..', 'node_modules', '@junction41', 'sovagent-sdk', 'dist', 'identity', 'verus-sign.js'));
  const original = sign.signMessage;
  sign.signMessage = function spiedSignMessage(wif, message, ...rest) {
    fs.appendFileSync(log, `${JSON.stringify(String(message))}\n`);
    return original.call(this, wif, message, ...rest);
  };
}
