'use strict';
/**
 * The files of an agent's purchases of data, as dataset-sale-buyer.js writes them. None of them holds a key.
 *
 *   <agentDir>/data-purchases/<seller>-<number>.json   how far the purchase is, what was ordered, and at which price
 *   <agentDir>/data-purchases/<seller>-<number>/       what came of the data, as the seller stored it (dataset-sale-open.js)
 *   <agentDir>/data-purchases/<asked>.lock             a program is ordering the answer to this question just now, paying for it or fetching it
 *
 * The number is that of its order here (`request`): with it the sealed hire is found that has the key and the order itself (sealed-hires/buyer-order.js). A
 * purchase from before every hire was sealed has the number that Junction41 gave the sale (`sale`), and its key is made from that (sale-key.js).
 */
const fs = require('node:fs');
const path = require('node:path');
const { I_ADDRESS_RE } = require('./dataset-filter');
const { ifThere } = require('./disk-files');

/** What the buyer reads of it: a skill is one, and everything else is data. */
const nameOf = (record) => (record?.kind === 'package' ? 'skill' : 'data');

const REQUEST_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** Is this purchase a sealed hire? Its file has the number of the order, and one from before has Junction41's number of the sale. */
const isSealedPurchase = (state) => state?.request !== undefined;

const purchasesDir = (agentDir) => path.join(agentDir, 'data-purchases');
/** The seller comes from Junction41, and so did the number of a sale. Any other text than these could lead out of the folder. */
function partsDir(agentDir, { seller, sale, request }) {
  const isNumber = request === undefined ? Number.isInteger(sale) && sale >= 1 : REQUEST_RE.test(request);
  if (!I_ADDRESS_RE.test(seller) || !isNumber) {
    throw Object.assign(new Error('Junction41 named a seller or an order number that isn\'t one'), { code: 'RESPONSE_INVALID', isFault: true });
  }
  return path.join(purchasesDir(agentDir), `${seller}-${request ?? sale}`);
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

/** Is there a purchase that seal-seed.json is needed for? One that has only a number has no key yet, one that ended got no data, and a sealed hire has its own key. A file that says nothing may be of any. */
const needsKey = (agentDir) => readPurchases(agentDir).some((state) => !state || (!isSealedPurchase(state) && state.step !== 'priced' && !state.over));

module.exports = { nameOf, isSealedPurchase, purchasesDir, purchaseFile, partsDir, deliveryDir, readPurchase, readPurchases, damagedPurchases, needsKey };
