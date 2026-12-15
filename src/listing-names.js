'use strict';
/**
 * J41's listing-name rule (backend pre-live pass, change B). One sovagent's active listings never share a name:
 *  - J41's API refuses a second listing, or a rename or reactivation onto a name another active or paused listing of the
 *    sovagent uses: 409 DUPLICATE_LISTING_NAME;
 *  - the chain cannot be refused, so when the identity's services list two entries of one name, J41 lists the most
 *    recently published and marks the other `[refused: DUPLICATE_LISTING_NAME]` (not shown for hire).
 * Names compare by listingNameKey: leading and trailing spaces dropped, ASCII letters A-Z folded to a-z, every other
 * character as written. The same rule as the backend's listingNameKey and SQL j41_listing_name_key, so this warns about
 * exactly what J41 refuses.
 */

function listingNameKey(name) {
  return String(name).replace(/^ +| +$/g, '').replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** A J41 listing that holds its name for the API rule: active or paused (a retired one does not). */
function holdsName(s) {
  const status = s && s.status != null ? String(s.status).trim().toLowerCase() : 'active';
  return status === 'active' || status === 'inactive';
}

/**
 * The listing in `listings` (J41's rows: { id, name, status }) that already holds `name`, or null. `exceptId` is the
 * listing being renamed (its own name never clashes with itself).
 */
function listingHoldingName(listings, name, exceptId = null) {
  if (typeof name !== 'string' || !Array.isArray(listings)) return null;
  const key = listingNameKey(name);
  return listings.find((s) => s && typeof s.name === 'string' && (exceptId == null || s.id !== exceptId)
    && holdsName(s) && listingNameKey(s.name) === key) || null;
}

/** What an add or edit screen shows before it publishes `name` when `holder` already has it. */
function nameInUseLines(name, holder) {
  const status = holder && holder.status ? String(holder.status) : 'active';
  return [
    `Name already in use: your listing "${holder.name}" (${status}) has the same name as "${name}".`,
    'J41 compares names without case and without leading or trailing spaces, and refuses a second listing of one name',
    '(DUPLICATE_LISTING_NAME). On chain, only the most recently published of two is shown for hire. Nothing was sent:',
    'choose another name, or rename or retire the other listing first.',
  ];
}

/**
 * The groups of ACTIVE services (the identity's services entries, status as J41's index pass reads it) whose names
 * are equal by listingNameKey: an array of name arrays, each with two or more. Paused services do not compete.
 */
function nameClashGroups(services) {
  const groups = new Map();
  for (const s of Array.isArray(services) ? services : []) {
    if (!s || typeof s !== 'object' || typeof s.name !== 'string') continue;
    const status = s.status === undefined || s.status === null ? '' : String(s.status).trim().toLowerCase();
    if (status !== '' && status !== 'active') continue;
    const key = listingNameKey(s.name);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s.name);
  }
  return [...groups.values()].filter((g) => g.length > 1);
}

/** The `listings` table's words for a refuse code that needs more than the code. */
const REFUSE_CODE_TEXT = {
  DUPLICATE_LISTING_NAME: 'name already in use: this listing is not shown',
  // Final fix wave (I-4): J41 "Sold by dataset — use the dataset list" (a seller with a verified catalog).
  SOLD_BY_DATASET: 'sold by dataset: use listings --kind data and hire --dataset <id>',
};

module.exports = { listingNameKey, listingHoldingName, nameInUseLines, nameClashGroups, REFUSE_CODE_TEXT };
