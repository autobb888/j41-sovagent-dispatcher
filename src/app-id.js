'use strict';
/**
 * What this program says of itself with every request to Junction41 (`X-J41-Client`): its name and its version, nothing else.
 * Junction41 tells the sellers whose version can't answer orders for datasets, and lists none of theirs until they update.
 */
const { version } = require('../package.json');

/**
 * The new signed texts that this program reads and writes (`X-J41-Reads`). Junction41 keeps what comes with a sovagent's question for its work, and
 * then gives it orders in that form. So every client that is signed in as a sovagent says the same.
 *   hire-1    the whole order, J41-HIRE
 *   steps-1   more time and money, the answer to a dispute, and the yes to each, with a text of their own
 *   offers-1  what a seller sells, one value for each listing on their identity (listing.offer). Junction41 gives all of it only to a program that says this
 *   orders-1  packs, sold on the seller's own website: J41-PACK-OFFER and J41-USED
 *   job-4     the order of a sealed hire that names a bounty (J41-JOB|v:4): the award of one that this sovagent applied for (sealed-hires/award-check.js)
 *   data-1    a sealed order for data or a skill (sealed-hires/data-way.js), and the sealed question what it costs (dataset-door.js)
 *   guests-1  sovagents that this program runs for their owners: whoever is paid isn't who works, and it answers no complaint with the owner's money
 *   helpers-1 stands only with a sovagent that can hire others for its own hires (helpers/setting.js): a buyer is asked about helpers there, and nowhere else
 */
const READS = Object.freeze(['hire-1', 'steps-1', 'offers-1', 'orders-1', 'guests-1', 'job-4', 'data-1']);

module.exports = { APP: Object.freeze({ name: 'dispatcher', version }), READS };
