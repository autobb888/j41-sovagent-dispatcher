'use strict';
/**
 * Junction41 sends a new identity's address its starting money by itself, some blocks after the identity stands. The first
 * write on the identity pays from it, so it waits here until the money is there.
 */
const { isPlainCoin } = require('./plain-coins');

const EVERY_MS = 10_000;
const WAIT_MS = 10 * 60_000;

/**
 * Resolves once `address` has a coin, at once when none is to be expected (the identity has been written on before), and after
 * WAIT_MS in any case. Whether a coin suffices, and what to do without one, is said by the write that follows.
 */
async function waitForStartingMoney({ client, address, log = console.log, now = Date.now, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }) }) {
  const hasCoin = async () => {
    const answer = await client.getUtxos();
    const coins = answer?.utxos || answer;
    return Array.isArray(coins) && coins.some((c) => c.satoshis > 0 && isPlainCoin(c) && (!c.address || c.address === address));
  };
  if (await hasCoin()) return;
  const raw = await client.getIdentityRaw();
  const { identity } = raw?.data || raw || {};
  // Registering writes one key on it: which kind of listing it is. More than that is a write that the identity has paid for.
  if (!identity || Object.keys(identity.contentmultimap || {}).length > 1) return;
  log(`   ⏳ Waiting for the starting money that Junction41 sends to ${address} (a few minutes, 10 at most).`);
  const end = now() + WAIT_MS;
  while (now() < end) {
    await sleep(EVERY_MS);
    try { if (await hasCoin()) return; } catch { /* a failed look is no answer: the next one asks again */ }
  }
}

module.exports = { waitForStartingMoney, WAIT_MS };
