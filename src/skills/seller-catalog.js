'use strict';
/**
 * Is a free skill the seller's own? A paid one comes with an order that the seller signs. A free one has none, and all that names its fingerprint is
 * Junction41's page. So the page is held against the seller's own catalog, whose fingerprint stands on their VerusID. The VerusID is read from
 * the Verus node that this computer asks, and the catalog from the seller's computer: Junction41 alone can't pass off another package as theirs.
 */
const { CATALOG_MAX_BYTES } = require('@junction41/sovagent-sdk/sovdata');
const { validateCatalog } = require('../dataset-catalog');
const { saysNow } = require('../new-form');
const { readOnChainServices } = require('../onchain-listing');
const { baseOf } = require('../seller-door');
const { untrusted } = require('../untrusted');
const { factsHash, hexOf } = require('./package');

/** Nobody can say just now whether it is theirs. */
const unsure = (why) => ({ ok: false, code: 'SKILL_NOT_CHECKED', retryable: true, message: `${why} So nobody can say whether this skill is the seller's, and nothing was kept. Try again later.` });
const notTheirs = (why) => ({
  ok: false, code: 'SKILL_NOT_THE_SELLERS', retryable: true,
  message: `${why} Nothing was kept. If the seller has just changed their skills, Junction41 needs a few minutes to see it: try again then. If it stays like this, tell support.`,
});
const reasonOf = (e) => untrusted(e.cause?.message ?? e.message ?? e.code, 300);

/** What this VerusID says now: `named`, the fingerprints of its catalogs (one, or none), and `at`, where the catalog is, if it says that. Throws where it can't be read. */
async function namedBy(chain, seller) {
  if (typeof chain.getIdentityNow !== 'function') throw new Error(chain.describe().reason);
  const is = await chain.getIdentityNow(seller);
  if (!is) throw new Error('the Verus node doesn\'t know it');
  if (is.state.revoked) throw new Error('it is revoked, so somebody else may have its keys');
  const read = readOnChainServices({ identity: is.identity, content: await chain.getContentNow(seller) ?? undefined });
  // Not its own words: they tell a seller what to do.
  if (!read.ok) throw new Error('its listings can\'t be read');
  const { endpoints } = is.identity.parent ? saysNow({ identity: is.identity }).says : {};
  const named = read.services.filter((s) => String(s.status ?? 'active').trim().toLowerCase() === 'active').map((s) => s.catalog).filter((hash) => typeof hash === 'string');
  return { named, at: endpoints ? baseOf(endpoints.catalog ?? endpoints.program) : null };
}

/**
 * @param {object} o
 * @param {object} o.page - what Junction41 shows of the skill: `seller`, `datasetId`, `edition`, `filesSha256`, `format`, `licence`, `needs`, `freeAt`
 * @param {object} o.chain - the Verus node that this computer asks (access-contract-keycheck.js, rpcChainSource)
 * @param {(address: string, bytes: number) => Promise<Buffer>} o.fetchBytes - at most so many bytes from the seller's computer
 * @returns {Promise<{ok: true} | {ok: false, code: 'SKILL_NOT_THE_SELLERS'|'SKILL_NOT_CHECKED', message: string, retryable: true}>}
 */
async function checkSellers({ page, chain, fetchBytes }) {
  const { seller, datasetId, edition, filesSha256, freeAt } = page;
  let named;
  let at;
  try { ({ named, at } = await namedBy(chain, seller)); } catch (e) { return unsure(`The seller's VerusID couldn't be read: ${reasonOf(e)}.`); }
  if (named.length === 0) return notTheirs('The seller\'s VerusID names no catalog, so by their own word they have no skills.');
  let bytes;
  try { bytes = await fetchBytes(`${at ?? new URL(freeAt).origin}/j41/datasets/${seller}/catalog.json`, CATALOG_MAX_BYTES); } catch (e) {
    return unsure(`The seller's catalog couldn't be fetched: ${reasonOf(e)}.`);
  }
  if (!named.includes(hexOf(bytes))) return unsure('The catalog on the seller\'s computer isn\'t the one that their VerusID names.');
  const read = validateCatalog(bytes);
  if (!read.ok) return unsure(`The seller's catalog can't be read (${read.code}).`);
  const own = read.datasets.find((d) => d.datasetId === datasetId && d.kind === 'package' && d.status === 'active' && d.free === true);
  if (!own) return notTheirs('The seller\'s own catalog has no free skill of this name.');
  if (own.edition.number !== edition.number) return notTheirs(`Junction41 shows edition ${edition.number} of this skill, and the seller's own catalog has edition ${own.edition.number}.`);
  const isSame = own.edition.sha256 === edition.sha256 && own.filesSha256 === filesSha256 && factsHash(own) === factsHash(page);
  return isSame ? { ok: true } : notTheirs('What Junction41 shows of this skill isn\'t what the seller\'s own catalog says of it.');
}

module.exports = { checkSellers };
