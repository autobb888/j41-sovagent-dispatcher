'use strict';
// Preloaded into `hire`: this program has a fault before anything is ordered.
const Module = require('node:module');
const real = Module._load;
Module._load = function load(request, ...more) {
  const m = real.call(this, request, ...more);
  return request.endsWith('/order-facts') ? { ...m, nameOnChain: () => undefined.name } : m;
};
