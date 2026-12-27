'use strict';
/** The share of a payment for the units that are left of a pack, to the nearest satoshi and half a satoshi up. Junction41 counts it the same way. */
const shareOf = (sats, units, left) => (2n * BigInt(sats) * BigInt(left) + BigInt(units)) / (2n * BigInt(units));

module.exports = { shareOf };
