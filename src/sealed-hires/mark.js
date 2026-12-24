'use strict';
/**
 * The mark on the chain that says of a sovagent that it takes sealed hires: `hires-v2` under `listing.sealkeys`. A buyer who sees
 * it and gets no key for the sovagent knows that somebody holds the key back, and doesn't order in the open instead. So it comes
 * first: a sovagent gives its key to Junction41, and says that it takes sealed hires, only once the mark is there (announce.js).
 *
 * It costs a transaction, so it goes along with whatever else is written on the identity (onchain-listing.js: writeIdentityUpdate),
 * in this program or in a command. Only when nothing else is due it goes by itself. Which sovagents need it from here
 * stands in sealed-announced.json, by their i-address. An identity that still has the old names of the keys can't carry it.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ifThere, ownTmp, replace } = require('../disk-files');
const { keyAddress, namesOf, networkOf } = require('../key-names');
const { makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { isMarked, MARK } = require('./published');

const FILE = 'sealed-announced.json';
const DISPATCHER_DIR = path.join(os.homedir(), '.j41', 'dispatcher');

function readAnnounced(dir) {
  try {
    const doc = JSON.parse(ifThere(() => fs.readFileSync(path.join(dir, FILE), 'utf8')) ?? '{}');
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {};
  } catch { return {}; } // then the mark waits for the next announcement
}

/** This sovagent takes sealed hires from here, or will once the mark is there; or it doesn't any more. */
function noteAnnounced(iAddress, is, { dir = DISPATCHER_DIR } = {}) {
  const doc = readAnnounced(dir);
  if (Boolean(doc[iAddress]) === is) return;
  if (is) doc[iAddress] = { at: new Date().toISOString() }; else delete doc[iAddress];
  const file = path.join(dir, FILE);
  replace(file, JSON.stringify(doc), { tmp: ownTmp(file) });
}

/** What the mark adds to this identity: null where it is there already, or where the identity has the old names. */
function markFor(identityData) {
  const { identity } = identityData;
  const { network, form } = namesOf(identity);
  if (form === 'before' && network === 'verustest') return { why: 'KEY_NAMES_OLD', additions: null };
  if (isMarked(identity, networkOf(identity))) return { why: null, additions: null };
  const key = keyAddress('listing.sealkeys', network, form);
  return { why: null, additions: { [key]: [makeSubDD(key, MARK)] } };
}

/** What goes along with another write on this identity, or null. */
function dueWith(identityData, { dir = DISPATCHER_DIR } = {}) {
  if (!Object.hasOwn(readAnnounced(dir), identityData?.identity?.identityaddress)) return null;
  return markFor(identityData).additions;
}

module.exports = { dueWith, markFor, noteAnnounced };
