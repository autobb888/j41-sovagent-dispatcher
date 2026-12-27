'use strict';
/**
 * A VerusID that only buys: `role: "buyer"` in its keys.json (`j41-dispatcher buyer add`). It has no profile and no listing. Its money lies at its
 * i-address, because its owner gets that back with the VerusID when its key was stolen, and what lies at the key's own address whoever has the key
 * keeps. So each payment takes its coins at the i-address and leaves the change there, and no coins are moved to the key's address.
 */
const BUYER = 'buyer';

/** @param {{role?: string}|null|undefined} facts - of its keys.json, its key handle, or an agent of the running dispatcher */
const isBuyer = (facts) => facts?.role === BUYER;

/** Those that sell, or may: only for them are jobs, listings and the switch for new hires looked after. */
const sellersOf = (agents) => (agents ?? []).filter((a) => !isBuyer(a));

/** The same session, whose payments all go out from `iAddress` and come back there. */
function paysFromItself(agent, iAddress) {
  const places = () => {
    if (!iAddress) throw Object.assign(new Error('This buyer has no VerusID yet, so it has no address to pay from. Nothing was signed.'), { code: 'BUYER_NO_NAME' });
    return { sourceAddress: iAddress, changeAddress: iAddress };
  };
  const [toOne, toMany] = [agent.sendCurrency, agent.sendMultiPayment];
  agent.sendCurrency = async (to, amount, opts) => toOne.call(agent, to, amount, { ...opts, ...places() });
  agent.sendMultiPayment = async (outputs, opts) => toMany.call(agent, outputs, { ...opts, ...places() });
  return agent;
}

module.exports = { BUYER, isBuyer, sellersOf, paysFromItself };
