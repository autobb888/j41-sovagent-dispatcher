'use strict';
/**
 * The packs that were sold on websites, one file for each: ~/.j41/dispatcher/orders/<code>.json. What was signed, how the pack stands and
 * what was used of it. Every change is made under a lock and is on the disk before anything is done with it, so a program that dies
 * between two steps gives nothing twice, and `packs stop` in another window counts at once. Who bought isn't in it: nobody here knows.
 */
const fs = require('node:fs');
const path = require('node:path');
const { ORDER_CODE } = require('@junction41/sovagent-sdk/dist/packs/index.js');
const { ifThere, makeFolder, ownTmp, replace, withFile } = require('../disk-files');
const { withFileLockSync } = require('../file-lock');

/** So long after its last day the file of an order goes. Until then its money can come back, or arrive late. */
const KEPT_MS = 120 * 24 * 3600_000;

/**
 * One order:
 *   code, agent, listing            whose it is, and by which name the listing went when it was signed
 *   text, signature, isSent         the signed offer, and whether Junction41 has the signature
 *   txid, isReady                   the payment of the seller's part, and whether Junction41 was told that the pack can begin
 *   secretHash, startedAt, endsAt   from the moment it began (times in ms)
 *   used, state                     `open`, `used`, `over` or `stopped`; null before it began
 *   isPaused                        its payment can't be seen any more
 *   asked                           the last questions that took a unit: a mark for each, and when
 *   note                            a signed note that is still to be sent: { state }, or null
 */
function createPacksStore({ dir, now = Date.now }) {
  const isCode = (code) => typeof code === 'string' && ORDER_CODE.test(code);
  const fileOf = (code) => path.join(dir, `${code}.json`);

  /** The order, or null. A file that can't be read is an error: it is no order that isn't there. */
  function read(code) {
    const text = isCode(code) ? ifThere(() => fs.readFileSync(fileOf(code), 'utf8')) : null;
    return text === null ? null : JSON.parse(text);
  }

  /** Changes one order: `change` gets it as it is on the disk now (null: there is none) and gives the new one, or undefined for no change. */
  function change(code, to) {
    if (!isCode(code)) throw new Error('that is no number of an order');
    makeFolder(dir);
    return withFileLockSync(path.join(dir, `${code}.lock`), () => {
      const next = to(read(code));
      if (next) replace(fileOf(code), JSON.stringify(next), { tmp: ownTmp(fileOf(code)) });
      return next ?? read(code);
    });
  }

  /** All of them. One that can't be read is named with `why`. */
  function all() {
    const names = ifThere(() => fs.readdirSync(dir)) ?? [];
    return names.filter((name) => name.endsWith('.json') && isCode(name.slice(0, -5))).map((name) => {
      const code = name.slice(0, -5);
      try { return read(code); } catch (e) { return { code, why: e.code ?? 'it isn\'t whole' }; }
    }).filter(Boolean);
  }

  /** A payment belongs to one order. False when these satoshis of this transaction were taken for another one. */
  function takePayment(txid, sats, code) {
    const folder = path.join(dir, 'payments');
    makeFolder(folder);
    const file = path.join(folder, `${txid}-${sats}`);
    try {
      withFile(file, 'wx', (fd) => { fs.writeFileSync(fd, code); fs.fsyncSync(fd); });
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const whose = fs.readFileSync(file, 'utf8');
      if (whose) return whose === code;
      fs.writeFileSync(file, code); // a program died while it wrote this
      return true;
    }
  }

  /** The order that this payment was taken for, or null. */
  const whosePayment = (txid, sats) => ifThere(() => fs.readFileSync(path.join(dir, 'payments', `${txid}-${sats}`), 'utf8')) || null;

  const takenOff = () => JSON.parse(ifThere(() => fs.readFileSync(path.join(dir, 'taken-off.json'), 'utf8')) ?? '{}');
  /** Whoever sells takes a pack off (`packs remove`), or puts one with that number on again. `names`: what the listing goes by. */
  function noteOff(agentId, names, id, isOff) {
    makeFolder(dir);
    const file = path.join(dir, 'taken-off.json');
    withFileLockSync(path.join(dir, 'taken-off.lock'), () => {
      const all = takenOff();
      const its = { ...all[agentId] };
      for (const name of names) its[name] = [...(its[name] ?? []).filter((x) => x !== id), ...(isOff ? [id] : [])];
      replace(file, JSON.stringify({ ...all, [agentId]: its }), { tmp: ownTmp(file) });
    });
  }
  /** Was this pack taken off from here? */
  const isOff = (agentId, name, id) => Boolean(takenOff()[agentId]?.[name]?.includes(id));

  /** Takes away what is long over. */
  function tidy() {
    for (const order of all()) {
      const last = order.endsAt ?? order.expiresAt;
      if (order.why || !(now() - last > KEPT_MS)) continue;
      if (order.txid) fs.rmSync(path.join(dir, 'payments', `${order.txid}-${order.sats}`), { force: true });
      fs.rmSync(fileOf(order.code), { force: true });
    }
  }

  return { read, change, all, takePayment, whosePayment, noteOff, isOff, tidy };
}

module.exports = { createPacksStore, KEPT_MS };
