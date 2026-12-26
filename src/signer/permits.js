'use strict';
/**
 * A payment needs a permit. A key builds one to somebody else only if it was noted before, for exactly these receivers and these
 * amounts, and each permit is for one payment. Whoever decided notes it: the spend gate let it through ('gate'), a person said yes
 * ('typed'), or it goes to another sovagent of the same owner ('own'). What goes to the key's own two addresses needs none.
 *
 * It says what the payment is for too, and stands for no other one, also where that pays the same receivers the same amounts. A payment
 * to a list of receivers is known by the list: the one that was noted is the one that is built. One to a single address has no list, and
 * is a refund or goes to another sovagent of the owner.
 */
const BY = ['gate', 'typed', 'own'];
/** hire: a job, more time or work for it. order: data. refund. contract: a metered one. own: another sovagent of the same owner. */
const PURPOSES = ['hire', 'order', 'refund', 'contract', 'own'];
const TO_ONE = ['refund', 'own'];

/** As the builder counts. */
const satsOf = (amount) => {
  const n = ['number', 'string'].includes(typeof amount) ? Math.round(amount * 1e8) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('An amount of a payment is a number of coins');
  return n;
};
const refuse = (message) => Object.assign(new Error(message), { code: 'NO_PERMIT' });

/** @param {() => (string|undefined)[]} ownAddresses the key's own two */
function createPermits(ownAddresses) {
  const noted = [];
  const isOwn = (address) => ownAddresses().includes(address);
  const nameOf = (outputs) => JSON.stringify(outputs.filter((o) => !isOwn(o.address)).map((o) => [String(o.address), satsOf(o.amount)]).sort());
  return {
    /** Notes one. The answer is a function that takes it back if it wasn't used: whoever notes one calls it when the payment is over. */
    note({ by, purpose, outputs } = {}) {
      if (!BY.includes(by)) throw new Error('A permit says who gave it');
      if (!PURPOSES.includes(purpose)) throw new Error('A permit says what the payment is for');
      if (!Array.isArray(outputs) || outputs.length === 0) throw new Error('A permit says who is paid, and how much');
      const permit = { by, purpose, list: outputs, name: nameOf(outputs) };
      noted.push(permit);
      return () => { const i = noted.indexOf(permit); if (i >= 0) noted.splice(i, 1); };
    },
    /**
     * Uses up the one for this payment, or throws. The answer gives it back: for a payment that couldn't be built.
     * @param {object[]} outputs - the list that was noted, or with `isToOne` a new one with the single receiver
     * @param {{changeAddress?: string, isToOne?: boolean}} [o]
     */
    use(outputs, { changeAddress, isToOne = false } = {}) {
      if (!Array.isArray(outputs) || outputs.length === 0) throw refuse('This payment names nobody. Nothing was signed.');
      if (changeAddress !== undefined && !isOwn(changeAddress)) throw refuse('What is left of this payment would go to somebody else. Nothing was signed.');
      if (outputs.every((o) => isOwn(o.address))) return () => {};
      const name = nameOf(outputs);
      const i = noted.findIndex((p) => p.name === name && (isToOne ? TO_ONE.includes(p.purpose) : p.list === outputs));
      if (i < 0) throw refuse('Nobody allowed this payment, for this purpose, to these receivers and with these amounts. Nothing was signed.');
      const [permit] = noted.splice(i, 1);
      return () => { noted.push(permit); };
    },
  };
}

/**
 * Notes a permit in the key that a session signs with. The answer takes it back if it wasn't used.
 * @param {{keyHolder?: object}} agent @param {{by: string, purpose: string, outputs: {address: string, amount: number}[]}} permit
 */
const permitFor = (agent, permit) => (agent && agent.keyHolder && agent.keyHolder.permit ? agent.keyHolder.permit(permit) : () => {});

module.exports = { createPermits, permitFor };
