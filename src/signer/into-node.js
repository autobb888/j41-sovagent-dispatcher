'use strict';
/**
 * Keys on their way into this dispatcher's Verus node: they are put in, the node looks back at the chain as far as it has to, and it shows that it can
 * sign with each. Each step may be cut off and done again. Our own code signs nothing here.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { verifyVerusMessage } = require('@junction41/sovagent-sdk/dist/identity/verus-message.js');
const files = require('../disk-files');
const { readKeysFile } = require('../keys-file');
const refuse = require('../node/refuse');
const { writeMark } = require('./marks');

const NOT_FOUND = -5;
const REVOKED = 0x8000;
const LOOK_BACK_MS = 24 * 60 * 60_000; // on testnet some minutes. A person waits for it, and can end it

/** Addresses whose key went in and for which the node hasn't looked back yet. Written before the key goes in, so it is known also after a crash. */
const noteOf = (root) => path.join(root, 'look-back.json');
function readNote(root) {
  const text = files.ifThere(() => fs.readFileSync(noteOf(root), 'utf8'));
  try { return JSON.parse(text ?? '[]'); } catch { return null; } // broken: for all
}
const waits = (root, address) => readNote(root)?.includes(address) ?? true;
const writeNote = (root, addresses) => files.replace(noteOf(root), JSON.stringify([...new Set(addresses)]));

const orNone = (e) => { if (e.rpcCode === NOT_FOUND) return null; throw e; };

/** For those whose whole name isn't noted here: the one VerusID of the possible ones that their key signs for, if there is one by now. */
async function findNames(all, node) {
  for (const s of all) for (const iAddress of s.maybe ?? []) if (!s.iAddress && await isKeyOf({ address: s.address, iAddress }, node)) { s.iAddress = iAddress; s.addresses.push(iAddress); }
}

/** Puts in each key that the node doesn't have. A mark says so before. */
async function putIn(all, { root, node }) {
  for (const s of all) {
    if (s.mark.state !== 'full') writeMark(s.dir, { state: 'moving', isGiven: true });
    else if (!s.mark.isGiven) writeMark(s.dir, { isGiven: true });
    if ((await node.call('validateaddress', [s.address]))?.ismine === true) continue;
    writeNote(root, [...(readNote(root) ?? all.map((x) => x.address)), s.address]);
    await node.call('importprivkey', [readKeysFile(path.join(s.dir, 'keys.json')).wif, s.id, false]);
  }
}

/** The first block that counts for one: that of its VerusID's registration, or of the oldest coin at its addresses. Infinity: there is nothing yet. */
async function firstBlockOf({ id, iAddress, addresses }, node) {
  const born = iAddress ? await node.call('getidentityhistory', [iAddress]).catch(orNone) : null;
  const heights = [...(born?.history ?? []), ...await node.call('getaddressutxos', [{ addresses }])].map((x) => x.height).filter((n) => Number.isSafeInteger(n) && n > 0);
  if (born && !heights.length) throw refuse('NODE_ANSWER', `Your Verus node doesn't say when ${id} was registered.`);
  return Math.min(...heights);
}

/** The node reads the chain again, once for all, from the first block that counts for one of them. Returns that block, or null where it needn't. */
async function lookBack(all, { root, node, say }) {
  const those = all.filter((s) => waits(root, s.address));
  if (!those.length) return null;
  let from = Infinity;
  for (const s of those) from = Math.min(from, await firstBlockOf(s, node));
  if (from < Infinity) {
    say(`  The node looks at the chain from block ${from} on. That can take some minutes.`);
    await node.call('rescanfromheight', [from], { timeoutMs: LOOK_BACK_MS });
  }
  writeNote(root, []);
  return from < Infinity ? from : null;
}

/** Whether the chain itself says that this key signs for this VerusID alone. If it doesn't, nobody here can, whoever signs. */
async function isKeyOf({ address, iAddress }, node) {
  const is = (await node.call('getidentity', [iAddress]).catch(orNone))?.identity;
  return Boolean(is) && !(is.flags & REVOKED) && is.minimumsignatures === 1 && is.primaryaddresses.includes(address);
}

/** Why the node can't sign with this key, or null. */
async function faultOf(s, { node, say, listed }) {
  const no = (e) => { if (e.code === 'NODE_SAID_NO') return null; throw e; };
  const text = `Junction41: does your Verus node sign with this key? ${crypto.randomBytes(16).toString('hex')}`;
  const { signature } = await node.call('signmessage', [s.address, text]).catch(no) ?? {};
  if (typeof signature !== 'string') return 'it can\'t sign a text with this key';
  if (!verifyVerusMessage(text, s.address, signature)) return 'its signature isn\'t one of this key';
  if ((await node.call('validateaddress', [s.address]))?.pubkey !== s.pubkey) return 'it has another key for this address than keys.json';
  if (!s.iAddress || listed.some((x) => x.identity?.identityaddress === s.iAddress && x.canspendfor === true && x.cansignfor === true)) return null;
  if (await isKeyOf(s, node)) return 'it doesn\'t list its VerusID as one that it can sign and pay for';
  say(`  ⚠️  By the chain, the key of ${s.id} doesn't sign for its VerusID (any more), or that isn't there. So nobody can sign for it here, and nothing on the chain changes with that.`);
  return null;
}

/** Throws NODE_PROOF unless the node can do for each what our own code can. For those that it can't, it looks back again at the next try. */
async function prove(all, { root, node, say }) {
  const listed = all.some((s) => s.iAddress) ? await node.call('listidentities', [true, true, true]) : [];
  const faults = [];
  for (const s of all) {
    const why = await faultOf(s, { node, say, listed: Array.isArray(listed) ? listed : [] });
    if (why) faults.push({ ...s, why });
  }
  if (!faults.length) return;
  writeNote(root, [...(readNote(root) ?? []), ...faults.map((s) => s.address)]);
  throw refuse('NODE_PROOF', `Your Verus node can't sign for ${faults.map((s) => `${s.id}: ${s.why}`).join('; for ')}. So it signs for nobody new, and who signed until now signs on. Call the same command again. If it says the same, tell us.`);
}

module.exports = { findNames, lookBack, prove, putIn };
