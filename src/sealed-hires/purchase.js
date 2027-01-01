'use strict';
/**
 * The sealed hire behind a purchase of data or a skill (data-purchase-files.js), for the programs that ask what it costs, order it, pay for it, open what came
 * and complain about it. The purchase's file has the number of the order here, `request`, and with that the hire is found: it has the order, the record that it
 * was made from, and the key that opens what is delivered. Junction41 has none of these.
 *
 * What the seller signed and sealed is looked at here before anything is paid, and once more for each later delivery. Nobody else can.
 */
const { askSale, readSale } = require('@junction41/sovagent-sdk/dist/browser-hire/index.js');
const { sharedVerusLib } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/verus-lib.js');
const { canonicalJson, fromHex, keyFitsAddress } = require('@junction41/sovagent-sdk/sovdata');
const { HireError } = require('./errors');

/** So long a question that the seller is still counting for is asked again as it is. */
const ASKED_FOR_MS = 10 * 60_000;

/** The hire of this purchase, for a program that goes on with it. Throws where it isn't on this computer any more. */
function hireOf(buyer, { request }) {
  const hire = buyer.madeAs(request);
  if (!hire) throw new HireError('HIRE_FOLDER_NONE');
  return hire;
}

/**
 * What names the purchase's file for a job that no file here names: { seller, request }, or { seller, sale } for one from before every hire was sealed. Null where a
 * sealed one was ordered elsewhere: its keys aren't on this computer.
 */
async function namedBy(buyer, job) {
  const { sellerVerusId: seller, sale } = job;
  if (!job.sealed) return { seller, sale: sale.sale };
  try { return { seller, request: (await buyer.find(job.id, job)).kept().request.id }; } catch (e) {
    if (e.code === 'HIRE_FOLDER_NONE') return null;
    throw e;
  }
}

/** The key that opens what is sealed for this order, tried against the address that stands in it. For before anybody is told to pay, and once more before money moves. */
async function keyOf(hire) {
  const key = fromHex(hire.kept().saleKey);
  if (!keyFitsAddress(await sharedVerusLib(), fromHex(JSON.parse(hire.orderText()).sealTo), key)) throw new HireError('SALE_KEY_OTHER');
  return key;
}

/** The questions that a seller is counting for, by what is asked and by whom: { send, keep, at }. The same one goes out again as the same bytes, so that their program doesn't begin anew. */
const asked = new Map();

async function askedOf(name, make, now) {
  for (const [old, { at }] of asked) if (now() - at > ASKED_FOR_MS) asked.delete(old);
  if (!asked.has(name)) asked.set(name, { ...await make(), at: now() });
  return asked.get(name);
}

/**
 * What a question costs now: { terms, record, rows, bytes, amount, fee, currency, lines } of the SDK's readSale. For some rows the seller's program says how many
 * fit: it is asked sealed, once for each call. While it counts, this throws what Junction41 says of that (SELLER_COUNTING, SELLER_BUSY), and the next call asks the same again.
 * @param {object} o - `buyer`: createBuyer; `client`; `network`; `record`: the dataset or the skill as Junction41 lists it now; `question`
 */
async function priceOf({ buyer, client, network, record, question, now = Date.now }) {
  const { seller } = record;
  for (let isAgain = false; ; isAgain = true) {
    const from = { kind: 'data', seller, network, intakeKey: (await buyer.sellerOf(seller, 'data')).key };
    if (question.buy === 'whole') return readSale({ from, item: record, question });
    const name = canonicalJson({ by: buyer.me.iAddress, seller, dataset: record.datasetId, edition: record.edition?.sha256 ?? null, question });
    const { send, keep } = await askedOf(name, () => askSale({ from, item: record, question }), now);
    let answer;
    try { answer = await client.askSealedPrice(seller, send); } catch (e) {
      if (!['SELLER_COUNTING', 'SELLER_BUSY'].includes(e.code)) asked.delete(name);
      if (e.code === 'SELLER_KEY_CHANGED' && !isAgain) continue; // it was changed just now
      throw e;
    }
    asked.delete(name);
    return readSale({ from, item: record, question, answer, keep });
  }
}

module.exports = { hireOf, keyOf, namedBy, priceOf };
