'use strict';
/**
 * What the sovagents here have sent, or may have, and what isn't through yet: payments, refunds, what a host passes on, and writes on the chain. Whoever
 * signs doesn't change meanwhile: what began one way comes to its end the same way (move.js).
 *
 * The files here name what was signed. A transaction is through when a block has it, or when it is some blocks past the last one that can. One of which
 * nobody can say that counts for two hours, which is longer than a payment of ours can wait for its block.
 */
const fs = require('node:fs');
const path = require('node:path');
const { ifThere } = require('../disk-files');
const { openPayments } = require('../hire-payment');
const { readNote } = require('../hosting/guest');
const refunds = require('../lists/refunds');
const { DEAD_AFTER_BLOCKS } = require('../payment-expiry');
const { Transaction, networks } = require('../verus-utxo-lib');

const LONGEST_MS = 2 * 60 * 60_000;
const OF_ONE_JOB = /^(?:extensions|rework)-/;

/** A file of ours as JSON, null where there is none, and `broken` where it can't be read: then something may be open. */
function read(file, broken) {
  try { return JSON.parse(ifThere(() => fs.readFileSync(file, 'utf8')) ?? 'null'); } catch { return broken; }
}
const timeOf = (at) => (typeof at === 'number' ? at : Date.parse(at ?? ''));

/** The last block of a signed transaction, or null. */
function lastBlockOf(rawhex, network) {
  try { return Transaction.fromHex(rawhex, networks[network]).expiryHeight || null; } catch { return null; }
}

/** Every note here of something that was sent: {what, id, name, txid, lastBlock, at}. `id`: whose it is, null where that isn't known. */
function notesOf({ dir, sovagents, network }) {
  const found = [];
  const payments = path.join(dir, 'payments');
  const folders = [payments, ...(ifThere(() => fs.readdirSync(payments)) ?? []).filter((name) => OF_ONE_JOB.test(name)).map((name) => path.join(payments, name))];
  for (const p of folders.flatMap(openPayments)) {
    found.push({ what: 'payment', id: p.buyer ?? null, name: p.txid ?? `of job ${p.id}`, txid: p.txid ?? null, lastBlock: p.expiryHeight ?? null, at: p.at });
  }
  for (const { id, dir: folder } of sovagents) {
    const stamp = read(path.join(folder, 'wallet-pending.json'), {});
    if (stamp) found.push({ what: 'payment', id, name: stamp.txid ?? 'wallet-pending.json', txid: stamp.txid ?? null, lastBlock: null, at: stamp.at });
    let passed = [];
    try { passed = readNote(folder)?.passedOn ?? []; } catch { /* a guest whose note is broken: whatever pays from its address says so */ }
    for (const p of passed.filter((x) => x.rawhex)) found.push({ what: 'payment', id, name: p.txid, txid: p.txid, lastBlock: lastBlockOf(p.rawhex, network), at: p.at });
  }
  for (const { key, agentId } of refunds.collect({ dir }).items.filter((r) => r.state === 'blocked' || r.state === 'on_its_way')) {
    const marker = refunds.readMarker(dir, key) ?? refunds.keptRefunds(dir).find((is) => is.jobId === key) ?? {};
    found.push({ what: 'refund', id: agentId, name: key, txid: marker.txid ?? null, lastBlock: null, at: marker.unreadable ? null : marker.sentAt ?? marker.at });
  }
  const hosted = path.join(dir, 'hosted-refunds.json');
  const paid = read(hosted, { [hosted]: { jobId: 'hosted-refunds.json' } });
  for (const p of Object.values(paid ?? {}).filter((x) => x?.rawhex || !x?.txid)) {
    found.push({ what: 'refund', id: null, name: p.jobId, txid: p.txid ?? null, lastBlock: lastBlockOf(p.rawhex, network), at: p.at });
  }
  return found;
}

/**
 * @param {{dir: string, sovagents: {id: string, dir: string, addresses: string[]}[], network: string}} o
 * @param {object} chain - whom to ask: `height()` → number or null, `confirmations(txid)` → number, or null where it doesn't know the transaction,
 *   `leaving(addresses)` → [{address, txid}], what spends money of ours and is in no block yet. An error of the first two says nothing, and one of this
 *   goes on to whoever asked.
 * @returns {Promise<{what: 'payment'|'refund'|'write', id: string|null, name: string, txid: string|null}[]>} each transaction once
 */
async function openWork(o, chain, { now = Date.now } = {}) {
  const height = await chain.height().catch(() => null);
  const isThrough = async ({ txid, lastBlock, at }) => {
    if (txid && await chain.confirmations(txid).catch(() => null) > 0) return true;
    if (lastBlock && height !== null) return height >= lastBlock + DEAD_AFTER_BLOCKS;
    return now() - timeOf(at) >= LONGEST_MS; // no time, no end
  };
  const open = [];
  const isNamed = (txid) => txid && open.some((x) => x.txid === txid);
  for (const note of notesOf(o)) if (!isNamed(note.txid) && !await isThrough(note)) open.push({ what: note.what, id: note.id, name: note.name, txid: note.txid });
  const whose = new Map(o.sovagents.flatMap(({ id, addresses }) => addresses.map((a) => [a, id])));
  for (const { address, txid } of whose.size ? await chain.leaving([...whose.keys()]) : []) {
    if (!isNamed(txid)) open.push({ what: 'write', id: whose.get(address) ?? null, name: txid, txid });
  }
  return open;
}

module.exports = { openWork };
