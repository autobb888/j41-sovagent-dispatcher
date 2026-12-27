'use strict';
/**
 * What this computer gives to everybody of the skills that it sells, beside the catalog: the list of files of the edition that is on
 * sale, and the package itself where it is free. A paid one goes only sealed to its buyer.
 *
 *   GET /j41/skills/<seller's i-address>/<id>/<edition>/files.json | package.zip
 */
const fs = require('node:fs');
const { pipeline } = require('node:stream');

const ROUTE = /^\/j41\/skills\/(i[1-9A-HJ-NP-Za-km-z]{25,40})\/([a-z0-9-]{1,48})\/([1-9]\d{0,9})\/(files\.json|package\.zip)$/;
/** A package is up to 20 MB: so many go out at once, and so many a minute to one caller. */
const AT_ONCE = 8;
const PER_MINUTE = 20;
/** Who reads slower than this lets go. */
const IDLE_MS = 30_000;

let going = 0;

const refuse = (res, status, error, retryAfter) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(retryAfter && { 'Retry-After': String(retryAfter) }) });
  res.end(JSON.stringify({ error }));
};

/**
 * Answers if `path` is one of a skill. A door that was made before there were skills has none.
 * @param {{skillFile?: Function, admitPackage?: Function}} door - of dataset-door.js
 * @returns {boolean} whether it was
 */
function serveSkill(req, res, path, { door, caller }) {
  const at = req.method === 'GET' ? ROUTE.exec(path) : null;
  if (!at) return false;
  const [, seller, id, edition, name] = at;
  const file = door?.skillFile?.(seller, id, Number(edition), name);
  if (!file) { refuse(res, 404, 'SKILL_NOT_FOUND'); return true; }
  if (name === 'package.zip') {
    const { ok, retryAfter } = door.admitPackage(caller());
    if (!ok) { refuse(res, 429, 'SKILL_RATE_LIMITED', retryAfter); return true; }
    if (going >= AT_ONCE) { refuse(res, 503, 'SKILL_BUSY', 5); return true; }
  }
  const from = fs.createReadStream(file.path);
  from.once('error', () => { if (!res.headersSent) refuse(res, 503, 'SKILL_DOOR_ERROR', 60); });
  from.once('open', () => {
    going++;
    res.writeHead(200, {
      'Content-Type': name === 'package.zip' ? 'application/zip' : 'application/json; charset=utf-8', 'Content-Length': file.bytes, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    });
    res.setTimeout(IDLE_MS, () => res.destroy());
    pipeline(from, res, () => { going--; });
  });
  return true;
}

module.exports = { serveSkill, PER_MINUTE };
