'use strict';
/**
 * Where a seller's program answers. Junction41 says it as `door` for data and skills: below one of the five parents the seller names it apart, and the website is
 * for people. Any other listing has none, or an older Junction41 doesn't say it: then it is what it always was.
 */

/** An address as what our paths are put behind: without a slash at its end, with a path of its own, and without the way to a model's calls. Null: it is none. */
function baseOf(said) {
  let url;
  try { url = new URL(said); } catch { return null; }
  if (!/^https?:$/.test(url.protocol)) return null;
  const path = url.pathname.replace(/\/+$/, '');
  return url.origin + (/(?:^|\/)j41\/proxy(?:\/|$)/i.test(path) ? '' : path);
}

/** What Junction41 says of this listing, or null. */
const doorOf = (listing) => (typeof listing?.door === 'string' ? baseOf(listing.door) : null);

module.exports = { baseOf, doorOf };
