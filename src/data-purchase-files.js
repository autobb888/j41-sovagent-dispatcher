'use strict';
/**
 * The files of an agent's purchases of data, as dataset-sale-buyer.js writes them. None of them holds a key.
 *
 *   <agentDir>/data-purchases/<seller>-<sale>.json   how far the purchase is, what was ordered, and at which price
 *   <agentDir>/data-purchases/<asked>.lock           a program is ordering the answer to this question just now
 */
const fs = require('node:fs');
const path = require('node:path');
const { ifThere } = require('./disk-files');

const purchasesDir = (agentDir) => path.join(agentDir, 'data-purchases');
const purchaseFile = (agentDir, { seller, sale }) => path.join(purchasesDir(agentDir), `${seller}-${sale}.json`);

/** What the file says. Null when there is none, or it says nothing. Throws when it can't be read. */
function readPurchase(file) {
  const text = ifThere(() => fs.readFileSync(file, 'utf8'));
  let state;
  try { state = JSON.parse(text); } catch { return null; }
  return state?.v === 1 ? state : null;
}

/** What each file says; null for one that says nothing. Throws when one can't be read. */
function readPurchases(agentDir) {
  const dir = purchasesDir(agentDir);
  return (ifThere(() => fs.readdirSync(dir)) || []).filter((name) => name.endsWith('.json')).map((name) => readPurchase(path.join(dir, name)));
}

/** Is there a purchase that its key is needed for? One that has only a number has none yet, and one that ended got no data. A file that says nothing may be of any. */
const needsKey = (agentDir) => readPurchases(agentDir).some((state) => !state || (state.step !== 'priced' && !state.over));

module.exports = { purchasesDir, purchaseFile, readPurchase, readPurchases, needsKey };
