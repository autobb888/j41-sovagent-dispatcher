'use strict';
/**
 * What a guest writes on the chain costs a little, and its host pays it: out of the wallet that `[guests] fees_from` in config.toml names. Its own
 * earnings can't, they are its owner's.
 */
/** Below so many writes it gets more, and then for so many. */
const LOW = 20;
const COINS = '0.01';

function once(state, id, line) {
  const told = (state._guestFeesTold ??= new Set());
  if (!told.has(id)) console.warn(line);
  told.add(id);
}

/**
 * @param {object} state - of the dispatcher @param {{id: string}} agentInfo - the guest @param {number} writes - what its key can pay now
 * @param {object} o - `feesFrom` from the config, `isGuest(id)`, `send(from, amount)` from a sovagent of one's own to this one
 */
async function topUp(state, { id }, writes, { feesFrom, isGuest, send }) {
  if (writes >= LOW) return;
  const from = state.agents.find((a) => [a.id, a.identity, a.iAddress].includes(String(feesFrom ?? '').trim()));
  if (!from || isGuest(from.id)) {
    once(state, id, `[Guest] ${id}: what it has for the chain is enough for ${writes} more writes. Say which of your own sovagents pays for it: [guests] fees_from in config.toml. `
      + `Or send it something once: j41-dispatcher wallet send <sovagent> ${id} ${COINS}`);
    return;
  }
  await send(from.id, COINS);
}

module.exports = { topUp };
