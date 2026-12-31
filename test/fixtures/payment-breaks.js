'use strict';
// Preloaded into a command that pays: this program has a fault right where the payment is signed.
const Module = require('node:module');
const real = Module._load;
Module._load = function load(request, ...more) {
  const m = real.call(this, request, ...more);
  if (request.endsWith('/signer/session') && !m.isBroken) {
    const { newAgent } = m;
    return { ...m, isBroken: true, newAgent: (...a) => Object.assign(newAgent(...a), { sendMultiPayment: async () => undefined.outputs }) };
  }
  return m;
};
