'use strict';
/**
 * The files of an agent's purchases of data, as dataset-sale-buyer.js writes them. None of them holds a key.
 *
 *   <agentDir>/data-purchases/<seller>-<sale>.json   how far the purchase is, what was ordered, and at which price
 *   <agentDir>/data-purchases/<seller>-<sale>/       what came of the data, as the seller stored it (dataset-sale-open.js)
 *   <agentDir>/data-purchases/<asked>.lock           a program is ordering the answer to this question just now, paying for it or fetching it
 */
const fs = require('node:fs');
const path = require('node:path');
const { I_ADDRESS_RE } = require('./dataset-filter');
const { ifThere } = require('./disk-files');

/** What the buyer reads of it: a skill is one, and everything else is data. */
const nameOf = (record) => (record?.kind === 'package' ? 'skill' : 'data');

const purchasesDir = (agentDir) => path.join(agentDir, 'data-purchases');
/** Both parts of the name come from Junction41. Any other text than these could lead out of the folder. */
function partsDir(agentDir, { seller, sale }) {
  if (!I_ADDRESS_RE.test(seller) || !Number.isInteger(sale) || sale < 1) {
    throw Object.assign(new Error('Junction41 named a seller or an order number that isn\'t one'), { code: 'RESPONSE_INVALID', isFault: true });
  }
  return path.join(purchasesDir(agentDir), `${seller}-${sale}`);
}
const purchaseFile = (agentDir, purchase) => `${partsDir(agentDir, purchase)}.json`;
/** What came of the delivery that is opened now. The second one is beside the first. */
const deliveryDir = (agentDir, purchase) => (purchase.delivery === 2 ? path.join(partsDir(agentDir, purchase), 'delivery-2') : partsDir(agentDir, purchase));

/** What the file says. Null when there is none, or it says nothing. Throws when it can't be read. */
function readPurchase(file) {
  const text = ifThere(() => fs.readFileSync(file, 'utf8'));
  let state;
  try { state = JSON.parse(text); } catch { return null; }
  return state?.v === 1 ? state : null;
}

const purchaseNames = (agentDir) => (ifThere(() => fs.readdirSync(purchasesDir(agentDir))) || []).filter((name) => name.endsWith('.json'));

/** What each file says; null for one that says nothing. Throws when one can't be read. */
const readPurchases = (agentDir) => purchaseNames(agentDir).map((name) => readPurchase(path.join(purchasesDir(agentDir), name)));

/** The files of purchases from this seller that say nothing: each may be of any order to them. */
const damagedPurchases = (agentDir, seller) => purchaseNames(agentDir).filter((name) => name.startsWith(`${seller}-`))
  .map((name) => path.join(purchasesDir(agentDir), name)).filter((file) => !readPurchase(file));

/** Is there a purchase that its key is needed for? One that has only a number has none yet, and one that ended got no data. A file that says nothing may be of any. */
const needsKey = (agentDir) => readPurchases(agentDir).some((state) => !state || (state.step !== 'priced' && !state.over));

module.exports = { nameOf, purchasesDir, purchaseFile, partsDir, deliveryDir, readPurchase, readPurchases, damagedPurchases, needsKey };
