'use strict';
/**
 * The platform's fee, which leaves in the same transaction as the seller's part. Junction41 names its address and amount with
 * every job. One that was broken into could name somebody else's address and any amount, so here the amount has a ceiling and
 * the address is a setting of this computer: `fee_address` under [platform] (J41_PLATFORM_FEE_ADDRESS). For the public
 * testnet it is known. On mainnet it has to be set. With an API of one's own, and nothing set, only the ceiling counts.
 */
const { FEE_TANK_NOT_SIGNER: TESTNET_FEE_ADDRESS, apiLooksLikeJunction41 } = require('./platform-signer');
const { untrusted } = require('./untrusted');

/** Junction41's fee, as it is published. */
const FEE_RATE = 0.05;
const sats = (n) => Math.round(Number(n) * 1e8);
/** The fee of an amount, both in satoshis (BigInt), halves up: what Junction41 asks for a hire, to the last digit. A product of floats is a satoshi off for some prices. */
const feeOf = (amount) => (amount * BigInt(Math.round(FEE_RATE * 1000)) + 500n) / 1000n;

/** Is it more than the platform takes of this amount? A satoshi either way is rounding. */
const isFeeTooHigh = (fee, amount) => !(sats(fee) <= Math.ceil(sats(amount) * FEE_RATE) + 1);

/** Why nothing may go to this fee address, or null. */
function feeAddressProblem(address, cfg = require('./config-loader').loadDispatcherConfig()) {
  const { fee_address: set, network, api_url: apiUrl } = cfg.platform;
  const isMainnet = require('./mainnet-guard').resolveIsMainnet(require('./config-loader').fileConfiguredNetwork(), network);
  const right = set || (!isMainnet && apiLooksLikeJunction41(apiUrl) ? TESTNET_FEE_ADDRESS : null);
  if (right) return address === right ? null : `Junction41 names ${untrusted(address, 60)} for its fee, and this computer knows ${right} (fee_address under [platform] in config.toml).`;
  return isMainnet ? 'This computer doesn\'t know the address of the platform\'s fee. Set fee_address under [platform] in config.toml.' : null;
}

module.exports = { feeOf, TESTNET_FEE_ADDRESS, isFeeTooHigh, feeAddressProblem };
