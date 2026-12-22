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

/** The chain source of config.toml. */
function ownChain() {
  const { loadDispatcherConfig, fileConfiguredNetwork } = require('./config-loader');
  const { resolveIsMainnet } = require('./mainnet-guard');
  const cfg = loadDispatcherConfig();
  return require('./access-contract-keycheck').chainSourceFromConfig(cfg, { mainnet: resolveIsMainnet(fileConfiguredNetwork(), cfg.platform.network) });
}

/**
 * Is `payTo`, the address that Junction41 names for a payment, the seller's? For every payment that isn't checked otherwise:
 * `pay`, `hire --pay`, `extend` and scripts/pay-jobs.js. Asks the chain source one question, and none about the identity's
 * own address.
 * @param {object} o
 * @param {string} o.seller - the seller's i-address, or their full name
 * @param {string} o.payTo
 * @param {object} [o.chain] - chainSourceFromConfig's
 * @returns {Promise<{ok: true} | {ok: false, code: string, message: string, retryable?: true}>} never throws
 */
async function checkPaysSeller({ seller, payTo, chain = ownChain() }) {
  if (payTo && payTo === seller) return { ok: true };
  const notChecked = (why, more) => ({ ok: false, code: 'PAY_NOT_CHECKED', message: `Whether this address is the seller's couldn't be checked: ${why}. Nothing was paid.${more ? ` ${more}` : ''}` });
  if (typeof chain.getIdentityNow !== 'function') return notChecked(chain.describe().reason);
  let found;
  try {
    found = await chain.getIdentityNow(seller);
    if (!found) throw new Error('the chain source doesn\'t know the seller');
  } catch (e) {
    return { ...notChecked(e.message, 'Try again in a few minutes. If it stays like this, look at rpc_url under [chain] in config.toml.'), retryable: true };
  }
  if (payTo && payableAddresses(found.iAddress, found.state).includes(payTo)) return { ok: true };
  return { ok: false, code: 'PAY_ADDRESS_MISMATCH', message: 'The address that Junction41 names isn\'t the seller\'s. Nothing was paid. Ask support.' };
}

module.exports = { payableAddresses, checkPaysSeller };
