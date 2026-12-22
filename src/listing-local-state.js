'use strict';
/**
 * The agent's local listing state, kept in step with what this dispatcher writes on chain (Task 3 fix round 1, I-2).
 *
 *  - profile.json (saveProfile's { profile, services, disputePolicy }): `service-price` and pause/unpause write their
 *    change into it too, so a later publish from the file does not undo them.
 *  - published-listing.json: the services entry as this dispatcher last wrote (or found) it on chain. A publish
 *    compares the file against it to know which fields the operator changed since, and lets the chain win for the rest.
 *  - paused-by-deactivate.json: the listings `deactivate` paused, so `activate` brings back those and not a service
 *    the seller had paused on its own (review m-9).
 *
 * Every write is atomic (temp file + rename, 0600). A missing or unreadable file reads as "none".
 */

const fs = require('fs');
const path = require('path');
const { repriceEntry } = require('./onchain-listing');

const PROFILE_FILE = 'profile.json';
const BASELINE_FILE = 'published-listing.json';
const PAUSED_FILE = 'paused-by-deactivate.json';

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const samePrice = (a, b) => a != null && b != null && Number.isFinite(Number(a)) && Number(a) === Number(b);

/**
 * profile.json: the service named `name` takes the new price, and every accepted-currency entry that repeated the old
 * primary price (same currency, same amount as a number) follows. Returns true when the file changed.
 */
function setProfileServicePrice(agentDir, name, priceText) {
  const file = path.join(agentDir, PROFILE_FILE);
  const saved = readJson(file);
  if (!saved || !Array.isArray(saved.services)) return false;
  let changed = false;
  for (const svc of saved.services) {
    if (!svc || svc.name !== name) continue;
    const old = svc.price;
    if (Array.isArray(svc.acceptedCurrencies)) {
      svc.acceptedCurrencies = svc.acceptedCurrencies.map((ac) => (ac && ac.currency === svc.currency && samePrice(ac.price, old)
        ? { ...ac, price: typeof ac.price === 'string' ? priceText : Number(priceText) }
        : ac));
    }
    svc.price = typeof old === 'number' ? Number(priceText) : priceText;
    changed = true;
  }
  if (changed) writeJsonAtomic(file, saved);
  return changed;
}

/** profile.json: the named services take `status`. Returns true when the file changed. */
function setProfileServiceStatus(agentDir, names, status) {
  const file = path.join(agentDir, PROFILE_FILE);
  const saved = readJson(file);
  if (!saved || !Array.isArray(saved.services)) return false;
  const want = new Set(names);
  let changed = false;
  for (const svc of saved.services) {
    if (svc && want.has(svc.name) && svc.status !== status) {
      svc.status = status;
      changed = true;
    }
  }
  if (changed) writeJsonAtomic(file, saved);
  return changed;
}

/** The services entry as last written or found on chain by this dispatcher, or null. */
function readPublishedBaseline(agentDir) {
  const b = readJson(path.join(agentDir, BASELINE_FILE));
  return b && Array.isArray(b.services) ? b : null;
}

function writePublishedBaseline(agentDir, services) {
  if (!Array.isArray(services)) return;
  writeJsonAtomic(path.join(agentDir, BASELINE_FILE), { services, recordedAt: new Date().toISOString() });
}

/**
 * A price or status change made on chain, written into BOTH local files the same way: profile.json (so a publish
 * writes the new value) and the baseline (so the next publish sees the field as unchanged by the operator, and the
 * chain keeps winning for it, e.g. after J41's editor changes it again). Returns { profile, baseline } booleans.
 */
function recordPriceChange(agentDir, name, priceText) {
  const profile = setProfileServicePrice(agentDir, name, priceText);
  let baseline = false;
  const b = readPublishedBaseline(agentDir);
  if (b) {
    b.services = b.services.map((e) => {
      if (!e || e.name !== name) return e;
      const next = repriceEntry(e, priceText, e.currency);
      if (next) baseline = true;
      return next || e;
    });
    if (baseline) writeJsonAtomic(path.join(agentDir, BASELINE_FILE), b);
  }
  return { profile, baseline };
}

/** A hire length (turnaround) written on chain or through the API, into both local files, as recordPriceChange does. */
function recordTurnaroundChange(agentDir, name, turnaround) {
  const set = (services) => {
    let changed = false;
    for (const svc of Array.isArray(services) ? services : []) {
      if (svc && svc.name === name && svc.turnaround !== turnaround) { svc.turnaround = turnaround; changed = true; }
    }
    return changed;
  };
  const file = path.join(agentDir, PROFILE_FILE);
  const saved = readJson(file);
  const profile = !!saved && set(saved.services);
  if (profile) writeJsonAtomic(file, saved);
  const b = readPublishedBaseline(agentDir);
  const baseline = !!b && set(b.services);
  if (baseline) writeJsonAtomic(path.join(agentDir, BASELINE_FILE), b);
  return { profile, baseline };
}

function recordStatusChange(agentDir, names, status) {
  const profile = setProfileServiceStatus(agentDir, names, status);
  let baseline = false;
  const b = readPublishedBaseline(agentDir);
  if (b) {
    const want = new Set(names);
    b.services = b.services.map((e) => {
      if (!e || !want.has(e.name) || e.status === status) return e;
      baseline = true;
      return { ...e, status };
    });
    if (baseline) writeJsonAtomic(path.join(agentDir, BASELINE_FILE), b);
  }
  return { profile, baseline };
}

/**
 * A service taken off the identity (service-remove): drop it from profile.json and the publish record, so a later
 * publish neither re-adds it (a file service not on chain is added) nor treats it as anything. Returns booleans.
 */
function forgetService(agentDir, name) {
  let profile = false;
  const file = path.join(agentDir, PROFILE_FILE);
  const saved = readJson(file);
  if (saved && Array.isArray(saved.services)) {
    const kept = saved.services.filter((svc) => !(svc && svc.name === name));
    if (kept.length !== saved.services.length) {
      saved.services = kept;
      writeJsonAtomic(file, saved);
      profile = true;
    }
  }
  let baseline = false;
  const b = readPublishedBaseline(agentDir);
  if (b) {
    const kept = b.services.filter((e) => !(e && e.name === name));
    if (kept.length !== b.services.length) {
      b.services = kept;
      writeJsonAtomic(path.join(agentDir, BASELINE_FILE), b);
      baseline = true;
    }
  }
  return { profile, baseline };
}

/**
 * deactivate --purge: the publish record and the deactivate record go with the agent's other local state (m2-b).
 * The availability-off marker STAYS (final review C-I1): without it the next dispatcher start switches the purged
 * sovagent back on and repairs its chain status to active. Only `availability on` and `activate` remove it.
 */
function removeListingState(agentDir) {
  const removed = [];
  for (const f of [BASELINE_FILE, PAUSED_FILE]) {
    try {
      fs.unlinkSync(path.join(agentDir, f));
      removed.push(f);
    } catch { /* none */ }
  }
  return removed;
}

/** The listing names `deactivate` paused (not yet brought back), or null when there is no record. */
function readPausedNames(agentDir) {
  const r = readJson(path.join(agentDir, PAUSED_FILE));
  return r && Array.isArray(r.names) ? r.names : null;
}

/** Add names to the record (a second deactivate pauses nothing new, and must not forget the first one's). */
function addPausedNames(agentDir, names) {
  const prev = readPausedNames(agentDir) || [];
  const all = [...new Set([...prev, ...names])];
  writeJsonAtomic(path.join(agentDir, PAUSED_FILE), { names: all, recordedAt: new Date().toISOString() });
  return all;
}

function clearPausedNames(agentDir) {
  try { fs.unlinkSync(path.join(agentDir, PAUSED_FILE)); } catch { /* none */ }
}

module.exports = {
  setProfileServicePrice,
  setProfileServiceStatus,
  recordPriceChange,
  recordTurnaroundChange,
  recordStatusChange,
  forgetService,
  removeListingState,
  readPublishedBaseline,
  writePublishedBaseline,
  readPausedNames,
  addPausedNames,
  clearPausedNames,
  PROFILE_FILE,
  BASELINE_FILE,
  PAUSED_FILE,
};
