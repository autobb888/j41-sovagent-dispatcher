'use strict';
/** As the version before sealed hires asked for the listing that an order names (its src/order-facts.js). */
const { READS_HIRE, checkedOrderFacts } = require('@junction41/sovagent-sdk/dist/hires/order.js');

/**
 * What an order of this listing has to name, or null where it goes in the form of before that, because this program or the seller's doesn't read the
 * whole one. `service`: the listing as Junction41 shows it; `seller`: whose it has to be, an i-address.
 */
async function factsFor(client, service, seller) {
  if (!client.reads?.includes(READS_HIRE) || !service?.reads?.includes(READS_HIRE)) return null;
  return checkedOrderFacts(await client.getOrderFacts(service.id), seller);
}

module.exports = { factsFor };
