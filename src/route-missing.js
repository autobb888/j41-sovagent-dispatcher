'use strict';
/** Is this Junction41 older than the call? Only its answer for an address that it doesn't have says so. Any other 404 is about what was asked for, or comes from something in between. */
const isRouteMissing = (e) => Number(e?.statusCode ?? e?.status) === 404 && /^Route /.test(String(e.message ?? ''));

module.exports = { isRouteMissing };
