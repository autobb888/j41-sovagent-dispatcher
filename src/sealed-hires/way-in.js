'use strict';
/**
 * The way into a rented computer, for whoever rents it.
 * (ssh-line.js has the file that makes one command of it.)
 *
 * The key they come with is made for this one hire, from its secrets, and stands in the order. The seller answers with the way in: a sealed message with the address, the name and the
 * key that the computer shows. The last one of these counts. Junction41 can read none of it. Where the way goes through its relay it says the port, and `ssh` refuses a computer that
 * shows another key, whoever is between.
 */
const { extraKey, orderText, readAccess, sshFiles, sshLine } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { ed25519 } = require('@noble/curves/ed25519');
const fs = require('node:fs');
const path = require('node:path');
const { ifThere, makeFolder, replace } = require('../disk-files');
const { reviewUntil } = require('../review-window');
const { HireError } = require('./errors');
const { goneForBuyer } = require('./gone');
const { OVER } = require('./steps');

const AGAIN_MS = 10_000;

/** What `sealed.order` needs for the order of a computer, with the buyer's words. The seed of the key stays with the hire: once the seller has answered it can't be made again. */
const computerOrder = (note) => ({
  kind: 'computer',
  text: ({ jobSecret }) => orderText('computer', { note, ssh: sshLine(ed25519.getPublicKey(extraKey(jobSecret, 'ssh'))) }),
  keepToo: ({ jobSecret }) => ({ sshSeed: Buffer.from(extraKey(jobSecret, 'ssh')).toString('hex') }),
});

/** A message that says how the computer is reached is kept in the hire: Junction41 deletes the messages some time after the end. Gives 'first', 'other' or null, where nothing is new. */
const noteWayIn = (hire, { no, text }) => hire.change((kept) => {
  const was = kept.wayIn;
  if (was && was.no >= no) return null;
  kept.wayIn = { ...was, no, text };
  return !was ? 'first' : was.text === text ? null : 'other';
});

/** The seller's message that the computer is gone before its time (gone.js): a way in that came before it opens nothing any more. */
const noteGone = (hire, { no }) => hire.change((kept) => { if (!(kept.goneNo >= no)) kept.goneNo = no; });
const isNoneThere = ({ wayIn, goneNo = 0 }) => goneNo > (wayIn?.no ?? 0);
/** Is it gone, and no other one on its way? In any other state of the hire the seller starts one: it was paid for anew. */
const isGone = (hire, { status, reworkCost }) => isNoneThere(hire.kept()) && (status === 'delivered' || status === 'disputed' || (status === 'rework' && !(Number(reworkCost) > 0)));

/**
 * @param {object} o
 * @param {object} o.orders - buyer-order.js
 * @param {object} o.reading - buyer-read.js
 * @param {() => object} o.client
 * @param {() => number} [o.now]
 */
function createWayIn({ orders, reading, client, now = Date.now }) {
  /** Where the relay lets its buyer in now, { host, port }, or null while the seller's program isn't connected to it. */
  const relayOf = (hire) => client().getComputerRelay(hire.jobId);

  /**
   * The computer of this hire as it is reached now: what sshFiles of the SDK gives, and `isOther`: it is reached in another way than when somebody asked here before. Asked anew each
   * time, because the relay gives another port whenever the seller's program connects. `commands`: for a person, what they can write and complain with (gone.js).
   */
  async function wayIn(hire, commands = {}) {
    if (hire.kind !== 'computer') throw new HireError('WAY_IN_KIND');
    const job = await orders.view(hire);
    if (OVER.has(job.status)) throw new HireError('WAY_IN_OVER');
    const stopped = await reading.catchUp(hire, job);
    const { wayIn: is, sshSeed } = hire.kept();
    if (isGone(hire, job)) throw new HireError('WAY_IN_GONE', { sentence: goneForBuyer({ status: job.status, reviewUntil: reviewUntil(job) }, { ...commands, now: now() }) });
    if (!is || isNoneThere(hire.kept())) throw stopped ? new HireError(stopped) : new HireError('WAY_IN_NONE', { laterMs: AGAIN_MS });
    const access = readAccess(is.text);
    const relay = access.at === 'relay' ? await relayOf(hire) : undefined;
    if (relay === null) throw new HireError('WAY_IN_AWAY', { laterMs: AGAIN_MS });
    const files = sshFiles({ secret: new Uint8Array(Buffer.from(sshSeed, 'hex')), ref: hire.ref, access, ...(relay && { relay }) });
    await hire.change((kept) => { kept.wayIn.shown = is.text; });
    return { ...files, isRelayed: Boolean(relay), isOther: Boolean(is.shown) && is.shown !== is.text };
  }
  return { relayOf, wayIn };
}

/**
 * Writes the files that `ssh` needs, so that nobody else on this computer can read them. `configOf(folder)`: the one for `ssh -F` (ssh-line.js). Gives that, the folder, and `isNew`:
 * something of it wasn't there, or said something else.
 */
function saveWayIn(folder, { keyFile, hostFile }, configOf) {
  makeFolder(folder);
  const into = fs.realpathSync(folder);
  const ssh = configOf(into);
  if (ssh.shareIn) makeFolder(ssh.shareIn);
  let isNew = false;
  for (const [file, text] of [[path.join(into, keyFile.name), keyFile.text], [path.join(into, hostFile.name), hostFile.text], [ssh.file, ssh.text]]) {
    if (ifThere(() => fs.readFileSync(file, 'utf8')) === text) continue;
    replace(file, text);
    isNew = true;
  }
  return { into, ssh, isNew };
}

module.exports = { computerOrder, createWayIn, isGone, noteGone, noteWayIn, saveWayIn };
