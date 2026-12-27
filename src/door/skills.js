'use strict';
/**
 * Skills at the local door: what the catalog says of one, and what a purchase of one is. It is bought like data, always whole. There is no
 * call that puts it into an AI: that takes a person at a terminal (src/skills/add.js).
 */
const { printableText } = require('../hire');
const { moneyOf } = require('./money');

const WORDS_MAX = 500;
const PAGE = 100;
/** The kinds that are ordered, paid, sent and disputed like data. */
const isLikeData = (kind) => kind === 'data' || kind === 'skill';

/** A card of GET /v1/skills as an entry of the catalog. All of it is the seller's words; what the package holds nobody has looked at. */
function entryOf(s) {
  const { amount = null, currency = null } = s.wholePrice ?? {};
  return {
    listingId: s.serviceId ?? null, datasetId: s.datasetId, name: s.title == null ? null : printableText(s.title, WORDS_MAX), description: printableText(s.description ?? '', WORDS_MAX),
    seller: s.seller ?? null, sellerName: s.sellerName ?? null, kind: 'skill', format: s.format ?? null, licence: s.licence ?? null, needs: s.needs ?? null, edition: s.edition?.number ?? null, bytes: s.bytes ?? null,
    modes: [], terms: null, termsHash: null, free: s.free === true, price: amount, currency, sovguard: false, models: [], available: false,
  };
}

/**
 * One page of the skills that Junction41 lists: {entries, next, isAway}. A Junction41 without skills has none. Where it can't say them now,
 * the rest of the catalog comes without them (`isAway`), and the next page asks again. `isOnly`: nothing else was asked for, so it fails.
 */
async function catalogOfSkills(client, { q, cursor, isOnly = false }) {
  let is;
  try { is = await client.getSkills({ ...(q ? { q } : {}), ...(cursor ? { cursor } : {}), limit: PAGE }); } catch (e) {
    if (e.statusCode === 404) return { entries: [], next: null, isAway: false };
    if (isOnly) throw e;
    return { entries: [], next: cursor ?? '', isAway: true };
  }
  return { entries: (Array.isArray(is?.data) ? is.data : []).filter((s) => typeof s?.datasetId === 'string').map(entryOf), next: is?.nextCursor || null, isAway: false };
}

/** What a purchase of this entry would cost. One that costs nothing isn't bought: its owner gets it with `skill get`. */
function saleOf(entry, coin) {
  if (entry.free || !(Number(entry.price) > 0)) return { reason: 'not_for_sale' };
  return entry.currency === coin ? { available: true, ...moneyOf(Number(entry.price), coin) } : { reason: 'currency_not_taken' };
}

module.exports = { catalogOfSkills, isLikeData, saleOf };
