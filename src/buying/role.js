'use strict';
/**
 * A VerusID that only buys: `role: "buyer"` in its keys.json (`j41-dispatcher buyer add`). It has no profile and no listing. Its money lies at its
 * i-address, because its owner gets that back with the VerusID when its key was stolen, and what lies at the key's own address whoever has the key
 * keeps. So each payment takes its coins at the i-address and leaves the change there, and no coins are moved to the key's address. What Junction41 sends
 * a new name lies there all the same: bring-over.js takes it to the i-address before a payment that needs it.
 */
const BUYER = 'buyer';

/** @param {{role?: string}|null|undefined} facts - of its keys.json, its key handle, or an agent of the running dispatcher */
const isBuyer = (facts) => facts?.role === BUYER;

/** Those that sell, or may: only for them are jobs, listings and the switch for new hires looked after. */
const sellersOf = (agents) => (agents ?? []).filter((a) => !isBuyer(a));

/** Whose coins pay for a write on its VerusID: for one that buys the Verus node takes them at the i-address too (signer/full.js). */
const paysWritesFrom = (keys) => (isBuyer(keys) && keys.key.ownNode ? keys.iAddress : keys.key.address);

/** How a payment that found too little begins, with the word about coins that wait, which the sentence here says too. Behind it can stand what lies there beside another currency. */
const TOO_LITTLE = /^(?:No spendable UTXOs|Insufficient funds)[^.]*\.?(?: Coins that wait for a block aren't counted\.)?/;

/** The same session, whose payments all go out from `iAddress` and come back there. */
function paysFromItself(agent, iAddress) {
  const places = () => {
    if (!iAddress) throw Object.assign(new Error('This buyer has no VerusID yet, so it has no address to pay from. Nothing was signed.'), { code: 'BUYER_NO_NAME' });
    return { sourceAddress: iAddress, changeAddress: iAddress };
  };
  const [toOne, toMany] = [agent.sendCurrency, agent.sendMultiPayment];
  const inWords = (e) => {
    e.message = String(e.message).replace(TOO_LITTLE, () => `Insufficient funds: too little lies at ${iAddress}, where it pays from. What was sent to this name a moment ago counts once a block has it.`);
    throw e;
  };
  agent.sendCurrency = async (to, amount, opts) => toOne.call(agent, to, amount, { ...opts, ...places() }).catch(inWords);
  agent.sendMultiPayment = async (outputs, opts) => toMany.call(agent, outputs, { ...opts, ...places() }).catch(inWords);
  return agent;
}

module.exports = { BUYER, isBuyer, sellersOf, paysFromItself, paysWritesFrom };
