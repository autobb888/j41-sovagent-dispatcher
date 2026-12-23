'use strict';
const { neverConnected } = require('./access-contract-buyer');

/**
 * May Junction41 have done what this request asked for, although it failed here? No when it was refused, or never left this
 * computer. Every other failure (no answer in time, a connection that broke, a 5xx) says nothing about it.
 */
function mayHaveArrived(e) {
  if (Number.isInteger(e?.statusCode)) return e.code === 'TIMEOUT' || e.statusCode < 400 || e.statusCode >= 500;
  return !neverConnected(e);
}

module.exports = { mayHaveArrived };
