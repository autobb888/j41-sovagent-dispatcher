'use strict';
/**
 * Whether the sovagents here only buy. Such a dispatcher starts without Docker, a job image or a model, because no work is done here, and
 * then it takes no hires. A sovagent sells where this computer knows of a listing or a rental of its own, or Junction41 does. Where that can't be
 * asked, it counts as one that sells.
 */
const { slotServicesFromAgentConfig } = require('./rental-setup');
const { sellsCatalog } = require('./listing-kind');

/**
 * @param {object} o
 * @param {string[]} o.agents - all that have a folder here
 * @param {(id: string) => object} o.configOf
 * @param {(id: string) => object[]} o.listedOf - the listings that this computer knows of
 * @param {(id: string) => {iAddress?: string, identity?: string}} o.factsOf
 * @param {(who: string) => Promise<object[]>} o.listingsAt - Junction41's
 * @param {() => boolean} o.hasHires - work that was taken before, and isn't over
 */
async function onlyBuys({ agents, configOf, listedOf, factsOf, listingsAt, hasHires }) {
  try {
    if (hasHires()) return false;
    for (const id of agents) {
      const config = configOf(id);
      if (sellsCatalog(config.kind ?? factsOf(id).kind) || slotServicesFromAgentConfig(config).length || listedOf(id).length) return false;
    }
    for (const id of agents) {
      const { iAddress, identity } = factsOf(id);
      const who = iAddress || identity;
      if (who && (await listingsAt(who)).length) return false;
    }
    return true;
  } catch { return false; }
}

/** Junction41's listings of an identity; none for one that it doesn't know. */
const listingsAt = (client) => async (who) => {
  let is;
  try { is = await client.getAgentServices(who); } catch (e) { if (e.statusCode === 404 || e.status === 404) return []; throw e; }
  if (!Array.isArray(is?.data)) throw new Error('no list');
  return is.data;
};

const BUYS_ONLY_LINES = ['No sovagent here sells anything, so this dispatcher starts to buy only, without Docker. It takes no hires.', 'To sell work: publish a listing, get Docker, run `j41-dispatcher build-image`, and start again.'];

module.exports = { onlyBuys, listingsAt, BUYS_ONLY_LINES };
