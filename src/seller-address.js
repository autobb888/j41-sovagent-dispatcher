'use strict';
/**
 * Who may be paid for a seller: their identity's own address, and its primary addresses as long as one key alone controls it.
 * With several keys each address is one co-signer's, and the keys of a revoked identity may be stolen. The state of the
 * identity comes from this computer's own chain source, never from Junction41.
 *
 * A `payaddress` that the seller has published isn't looked up: Junction41 takes one only if it is among these
 * (its src/identity/verified-payaddress.ts), so it could allow nothing more.
 */
const payableAddresses = (iAddress, { primaryaddresses, minimumsignatures, revoked }) => [
  iAddress, ...(revoked || minimumsignatures !== 1 ? [] : primaryaddresses),
];

module.exports = { payableAddresses };
