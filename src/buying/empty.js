'use strict';
/**
 * `j41-dispatcher buyer empty <name>`: all the money that is left on a VerusID that only buys, less the network's fee, goes to the VerusID that can take
 * it back. The chain says at that moment who that is, never a file here. Where nobody can, a person names an address and says yes to it. No payment for a
 * purchase leaves this wallet meanwhile, and nothing goes while something that it bought is open.
 */
const { platformIAddressOf } = require('@junction41/sovagent-sdk/dist/identity/platform-identity.js');
const { askYes } = require('../ask');
const { lookAt, nodeCalled } = require('../chain-rpc');
const { createBook } = require('../door/book');
const { FEE_SATS } = require('../fee-tank');
const { readPages } = require('../job-pages');
const { unansweredSince } = require('../lists/running');
const { sendFailure } = require('../money-outcome');
const { lastBlockFor } = require('../payment-expiry');
const { isPlainCoin, coinsLeftAlone, leftInWords } = require('../plain-coins');
const { untrusted } = require('../untrusted');
const { Transaction, address: addresses, networks } = require('../verus-utxo-lib');
const { spelled } = require('./authority');
const { isBuyer } = require('./role');

const refuse = (code, message) => Object.assign(new Error(`${message} Nothing was sent.`), { code });
const coins = (sats) => (sats / 1e8).toFixed(8).replace(/\.?0+$/, '');
/** So many pieces of money go into one transaction. Junction41 sends none with more. */
const MOST = 50;
/** The network takes no output that is much smaller. */
const LEAST_SATS = 1000;
/** A job that isn't over. */
const OPEN = ['requested', 'accepted', 'in_progress', 'paused', 'rework', 'delivered', 'disputed'];
/** A piece of money at the address of its key that is no larger than this stays there, for the chain's fees. What Junction41 gives a new name can be more: that pays hires too, and goes along. */
const KEPT_FOR_FEES_SATS = 2_000_000;

/** So many jobs that aren't over it reads. */
const PAGES = { pageSize: 100, maxPages: 10 };

/**
 * Refuses while something that `id` bought is open: of its programs, or by hand. A complaint that the seller doesn't answer in time stays open however long
 * they take, and nothing can be due there without the buyer's yes: that is no reason to wait.
 * @returns {Promise<string|null>} what to say of such complaints
 */
async function whileNothingIsOpen(id, { client, dir }) {
  const ofPrograms = createBook({ dir }).open().filter((p) => p.buyerAgent === id && !p.isDone); // for one that only waits for its files nothing can be to pay
  const unsure = (e) => refuse('OPEN_NOT_CHECKED', `Junction41 doesn't say now whether something that ${id} bought is still open (${untrusted(e.message, 200)}). Try again in a while.`);
  let jobs;
  try {
    const all = await readPages(async (page) => {
      const { data } = await client.getMyJobs({ role: 'buyer', status: OPEN.join(','), ...page });
      if (!Array.isArray(data)) throw new Error('it gave no list');
      return data;
    }, PAGES);
    if (all.hasMore) throw new Error(`only the newest ${all.jobs.length} were read`);
    ({ jobs } = all);
  } catch (e) { throw unsure(e); }
  const mayCost = (named) => refuse('BUYER_BUSY', `${id} still has something open, and may have to pay for it: ${named.slice(0, 10).join(', ')}${named.length > 10 ? ` and ${named.length - 10} more` : ''}. Run this again when it is over.`);

  const all = [
    ...ofPrograms.map((p) => ({ named: `purchase ${p.id} (${p.state})`, short: p.id, job: p.state === 'disputed' && !p.more ? jobs.find((j) => j.id === p.jobId && j.status === 'disputed') : null })),
    ...jobs.filter((j) => !ofPrograms.some((p) => p.jobId === j.id)).map((j) => ({ named: `job ${untrusted(j.id, 60)} (${untrusted(j.status, 20)})`, short: untrusted(j.id, 60), job: j.status === 'disputed' ? j : null })),
  ];
  const open = all.filter((one) => !one.job);
  if (open.length) throw mayCost(open.map((one) => one.named));
  const waits = [];
  for (const one of all) {
    let answer;
    try { answer = await client.getDispute(one.job.id); } catch (e) { throw unsure(e); }
    (unansweredSince(one.job, answer, Date.now()) ? waits : open).push(one);
  }
  if (open.length) throw mayCost(open.map((one) => one.named));
  if (!waits.length) return null;
  const which = listed(waits.map((one) => one.short));
  return `Your ${waits.length > 1 ? `complaints about ${which} stay open until the sellers answer them` : `complaint about ${which} stays open until the seller answers it`}. Money that comes back then comes to ${id}: run this command again after that.`;
}
const listed = (some) => (some.length > 1 ? `${some.slice(0, -1).join(', ')} and ${some.at(-1)}` : some[0]);

const atStart = (text) => text[0].toUpperCase() + text.slice(1);
/** A node that is further behind names the owner of before. */
const MOST_BEHIND_S = 3600;
/** Refuses where the node isn't at the end of the chain. */
async function whileNodeIsNew({ chain }) {
  const node = nodeCalled(chain);
  let at;
  try {
    if (typeof chain.getTime !== 'function') throw new Error(chain.describe().reason);
    at = await chain.getTime();
  } catch (e) { throw notAsked(chain, e); }
  if (at === null) throw refuse('NODE_BEHIND', `${atStart(node)} doesn't say how old its newest block is, so who gets the money isn't sure.`);
  const age = Date.now() / 1000 - at;
  if (Math.abs(age) > MOST_BEHIND_S) {
    throw refuse('NODE_BEHIND', `The newest block of ${node} is from ${new Date(at * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC, ${age > 0 ? 'more than an hour ago. It is behind' : 'more than an hour from now'}, or this computer's clock is wrong. So who gets the money isn't sure. Try again once it has caught up, or ${lookAt(chain)}.`);
  }
}

const notAsked = (chain, e) => refuse('OWNER_NOT_CHECKED', `Who gets the money couldn't be asked of ${nodeCalled(chain)} (${untrusted(e.message, 200)}). Try again in a while, or ${lookAt(chain)}.`);

/** A VerusID as the Verus node has it now, or null. */
async function look(who, { chain }) {
  try {
    if (typeof chain.getIdentityNow !== 'function') throw new Error(chain.describe().reason);
    return await chain.getIdentityNow(who);
  } catch (e) { throw notAsked(chain, e); }
}
const receiver = (found, shown, { chain }) => {
  if (!found) throw refuse('OWNER_NOT_FOUND', `${atStart(nodeCalled(chain))} doesn't show ${shown}, so no money goes there.`);
  const name = untrusted(found.name ?? shown, 100);
  if (found.state.revoked) throw refuse('OWNER_REVOKED', `${name} is revoked, so no money goes there.`);
  return { address: found.iAddress, shown: `${name} (${found.iAddress})` };
};

/** Who can take it back, by the chain: { address, shown }, or null where nobody can. That needs both rights: the one who recovers it has the money then. */
async function ownerNow({ id, iAddress }, d) {
  await whileNodeIsNew(d);
  const found = await look(iAddress, d);
  if (!found) throw refuse('BUYER_NOT_SHOWN', `${atStart(nodeCalled(d.chain))} doesn't show the VerusID of ${id}.`);
  if (found.state.revoked) throw refuse('BUYER_REVOKED', `${id} is revoked: whoever recovers it has its money.`);
  const { revocationauthority: revoker, recoveryauthority: recoverer } = found.identity;
  if ([revoker, recoverer].some((by) => !by || by === iAddress || by === platformIAddressOf(d.network))) return null;
  return receiver(await look(recoverer, d), recoverer, d);
}

/** An address that somebody types, or a VerusID: { address, shown }. */
async function typedAddress(typed, { id, iAddress, address }, d) {
  const isOfKey = () => { try { return addresses.fromBase58Check(typed).version === networks[d.network].pubKeyHash; } catch { return false; } };
  let to = isOfKey() ? { address: typed, shown: typed } : null;
  if (!to) {
    const found = await look(spelled(typed), d);
    if (!found) throw refuse('ADDRESS_WRONG', `There is no address and no VerusID ${JSON.stringify(untrusted(typed, 100))}. Is it written right?`);
    to = receiver(found, typed, d);
  }
  if ([iAddress, address].includes(to.address)) throw refuse('ADDRESS_WRONG', `${to.shown} is its own: whoever has the key of ${id} would have the money too.`);
  return to;
}

/**
 * What lies there, in the chain's own coin, spread over as many transactions as it takes: { pieces: [{ utxos, sats }], left }, `sats` without the fee. `left`: the
 * pieces that hold another currency too, which stay where they are.
 */
function piecesOf(utxos, { iAddress, address }) {
  const there = (utxos ?? []).filter((u) => Number.isSafeInteger(u.satoshis) && [iAddress, address].includes(u.address));
  const all = there.filter((u) => isPlainCoin(u) && (u.address === iAddress || u.satoshis > KEPT_FOR_FEES_SATS)).sort((a, b) => b.satoshis - a.satoshis);
  const pieces = [];
  for (let i = 0; i < all.length; i += MOST) {
    const some = all.slice(i, i + MOST);
    pieces.push({ utxos: some, sats: some.reduce((sum, u) => sum + u.satoshis, 0) - FEE_SATS });
  }
  return { pieces: pieces.filter((p) => p.sats >= LEAST_SATS), left: coinsLeftAlone(there) };
}

/** Sends one piece, and gives its transaction. `stays`: so much of it stays at the address of the key (bring-over.js). */
async function send({ utxos, sats, stays = 0 }, to, { key, iAddress, client, held, coin, network, say }) {
  const outputs = [{ address: to.address, amount: sats / 1e8 }, ...(stays ? [{ address: key.address, amount: stays / 1e8 }] : [])];
  const how = { utxos, fee: FEE_SATS, changeAddress: iAddress, expiryHeight: await lastBlockFor(client) };
  const takeBack = key.permit({ by: 'typed', purpose: 'own', outputs });
  let rawhex;
  try {
    ({ rawhex } = stays ? await key.buildMultiPayment({ outputs, ...how }) : await key.buildPayment({ toAddress: to.address, amount: sats / 1e8, ...how }));
  } finally { takeBack(); }
  const txid = Transaction.fromHex(rawhex, networks[network]).getId();
  try { await client.broadcast(rawhex); } catch (e) {
    const isUnknown = sendFailure(e).ambiguous;
    if (isUnknown) held.stamp(txid);
    throw new Error(isUnknown
      ? `Whether the payment ${txid} of ${coins(sats)} ${coin} left isn't known (${untrusted(e.message, 200)}). Look in half an hour, and run the same command again if the money still lies there: it can go out only once.`
      : `The network didn't take a payment of ${coins(sats)} ${coin} (${untrusted(e.message, 200)}). That money lies where it lay.`);
  }
  held.stamp(txid);
  say(`  ✓ ${coins(sats)} ${coin} are on their way to ${to.shown}: ${txid}`);
  return txid;
}

const BUSY = {
  'daemon-write-pending': () => 'Your dispatcher has just written on its VerusID.',
  locked: () => 'A payment is leaving its wallet right now.',
  pending: ({ what, txid } = {}) => `A payment${what ? ` for ${untrusted(what, 100)}` : ''} is on its way${txid ? ` (${untrusted(txid, 64)})` : ''}.`,
};

/**
 * @param {object} d - this computer, from cli.js: { dir, door, network, coin, chain, sessionOf(keys), unlock(), ask(question), say(line), hold(id, client) }. `hold` keeps every
 *   payment of this wallet away: { no, waits } or { stamp(txid), release() }
 */
async function emptyBuyer(name, { yes = false }, d) {
  const { door, say, coin } = d;
  await d.unlock();
  const id = String(name).trim();
  if (!door.list().includes(id)) throw refuse('BUYER_NONE', `There is no ${untrusted(id, 80)} here.`);
  if (!isBuyer(door.facts(id))) throw refuse('BUYER_NONE', `${id} doesn't only buy. For a sovagent that sells: j41-dispatcher wallet send, or wallet sweep.`);
  const keys = door.load(id);
  if (!keys.iAddress) throw refuse('BUYER_NONE', `${id} has no VerusID yet, so nothing lies there.`);
  const agent = d.sessionOf(keys);
  let held;
  try {
    await agent.authenticate();
    const { client } = agent;
    held = await d.hold(id, client);
    if (held.no) throw refuse('WALLET_BUSY', `${BUSY[held.no](held.waits ?? undefined)} Run this again in a few minutes.`);
    const complaints = await whileNothingIsOpen(id, { client, dir: d.dir });
    const { pieces, left } = piecesOf((await client.getUtxos()).utxos, keys);
    const stays = leftInWords(left, coin);
    if (!pieces.length) {
      say(`Nothing lies at ${id} that could be sent. What was sent to it a moment ago counts once a block has it.`);
      for (const more of [stays, complaints]) if (more) say(more);
      return;
    }

    const owner = await ownerNow(keys, d);
    if (!owner) {
      const nobody = `Nobody can take ${id} back.`;
      if (yes) throw refuse('OWNER_NONE', `${nobody} So a person has to say where the money goes: run this without --yes, or name a VerusID of yours first with \`j41-dispatcher buyer add ${id}\`.`);
      say(`  ${nobody}`);
    }
    const typed = owner ? null : String(await d.ask('  Which address gets the money? A VerusID, or an address that begins with R. ') ?? '').trim();
    if (!owner && !typed) throw refuse('OWNER_NONE', 'No address was named.');
    const to = owner ?? await typedAddress(typed, keys, d);

    say(`\n  ${coins(pieces.reduce((sum, p) => sum + p.sats, 0))} ${coin} go from ${id} to ${to.shown}${owner ? ', who can take it back' : ''}. The network keeps ${coins(FEE_SATS * pieces.length)}.`);
    if (pieces.length > 1) say(`  It takes ${pieces.length} transactions: ${pieces.map((p) => coins(p.sats)).join(', ')}.`);
    for (const more of [stays, complaints]) if (more) say(`  ${more}`);
    say(`  Its programs can't buy anything with it until new money comes to ${keys.iAddress}.\n`);
    const noted = door.facts(id).takenBackBy?.recoverer;
    const isNoted = noted === owner?.address;
    if (owner && !isNoted) say(`  Look twice: ${noted ? `who could take it back was noted here as ${noted}, and now it is ${to.shown}` : `who can take it back is by the chain ${to.shown}, and nothing is noted here about that`}.\n`);
    if (!yes || !isNoted) {
      const isYes = await askYes(`  Send it to ${to.shown}? (y/N) `, { undone: 'nothing was sent', flag: owner && isNoted && '--yes', end: () => {} });
      if (!isYes) throw refuse('EMPTY_NO', 'It stays where it is.');
      // The question may have stood for long.
      await whileNothingIsOpen(id, { client, dir: d.dir });
      const now = await ownerNow(keys, d);
      if (now?.address !== owner?.address) throw refuse('OWNER_CHANGED', `Who can take ${id} back has changed meanwhile.`);
    }
    for (const piece of pieces) await send(piece, to, { ...d, client, held, key: keys.key, iAddress: keys.iAddress });
  } finally {
    held?.release?.();
    agent.stop();
  }
}

module.exports = { BUSY, KEPT_FOR_FEES_SATS, LEAST_SATS, MOST, coins, emptyBuyer, ownerNow, piecesOf, refuse, send, whileNothingIsOpen };
