'use strict';
/**
 * `j41-dispatcher wallet pass-on <name>`: what a sovagent of yours has earned goes to the VerusID that can take it back. Buyers pay to its own VerusID, and
 * what lies there goes, less a small sum that stays for the chain's fees. The address of its key, with the fee tank, isn't touched. As for `buyer empty`
 * (buying/empty.js), the chain says at that moment who gets it: never somebody who types it, and never a file here. Nothing goes while a refund is owed.
 */
const { askYes } = require('./ask');
const { BUSY, coins, LEAST_SATS, ownerNow, piecesOf, refuse, send, whileNothingIsOpen } = require('./buying/empty');
const { isBuyer } = require('./buying/role');
const { fetchSellerDisputedJobs, selectRefundableDisputes } = require('./dispute-sweep');
const { FEE_SATS } = require('./fee-tank');
const refunds = require('./lists/refunds');
const { leftInWords } = require('./plain-coins');
const { untrusted } = require('./untrusted');
const { parseVrscAmount } = require('./wallet');

/** What the other wallet commands take. Somebody who asks for a trial run must not send money. */
const NOT_HERE = { dryRun: '--dry-run', json: '--json', all: '--all', force: '--force', allowDrain: '--allow-drain' };

/** What stays, in satoshis: what was typed after --keep, or `usual`. */
function toKeep(typed, usual) {
  if (typed === undefined) return usual;
  if (/^0(\.0+)?$/.test(String(typed).trim())) return 0;
  const { ok, sats, error } = parseVrscAmount(typed);
  if (!ok) throw refuse('KEEP_WRONG', `--keep says how much stays at the sovagent, such as 0.5 (${untrusted(error, 200)}).`);
  return sats;
}

/** The same pieces without `keep`: it comes off the largest, and a piece that is smaller than what still has to stay is left out as a whole. */
function lessKept(pieces, keep) {
  const go = [];
  let open = keep;
  for (const piece of pieces) {
    if (open > 0 && piece.sats - open < LEAST_SATS) open = Math.max(0, open - piece.sats - FEE_SATS);
    else {
      go.push({ ...piece, sats: piece.sats - open });
      open = 0;
    }
  }
  return go;
}

/** Refuses while `id` owes a buyer money, by the files here and by what Junction41 has of its complaints: the dispatcher may have been off when one was agreed. */
async function whileNothingIsOwed(id, { client, dir }) {
  const { items, notAsked } = refunds.collect({ dir, all: true });
  if (notAsked.length) throw refuse('REFUNDS_NOT_READ', `Whether ${id} owes a refund isn't known: ${notAsked.map(({ why }) => why).join('. ')}.`);
  const isOver = ['rejected', 'refunded', 'not_recorded'];
  const owed = items.filter((r) => [id, null].includes(r.agentId) && !isOver.includes(r.state)).map((r) => r.key);
  try {
    const { jobs } = await fetchSellerDisputedJobs(client, { log: (why) => { throw new Error(why); } });
    const disputes = {};
    for (const { id: jobId } of jobs) {
      if (items.some((r) => r.key === jobId)) continue;
      disputes[jobId] = await client.getDispute(jobId).catch((e) => { if (e.statusCode === 404) return null; throw e; });
    }
    owed.push(...selectRefundableDisputes(jobs, disputes).map((job) => job.id));
  } catch (e) {
    throw refuse('REFUNDS_NOT_READ', `Junction41 doesn't say now whether ${id} owes a refund (${untrusted(e.message, 200)}). Try again in a while.`);
  }
  if (owed.length) {
    throw refuse('REFUND_OWED', `${id} owes money back, and it is paid from here: ${owed.slice(0, 10).map((key) => untrusted(key, 80)).join(', ')}${owed.length > 10 ? ` and ${owed.length - 10} more` : ''}. Settle that first: j41-dispatcher refunds list`);
  }
}

/** Whose money it is to pass on: the keys of a sovagent that sells, and is this owner's own. */
function ownSeller(name, { door, guestOf }) {
  const id = String(name ?? '').trim();
  if (!door.list().includes(id)) throw refuse('PASS_ON_WHO', `There is no ${untrusted(id, 80) || 'sovagent named'} here. What there is: j41-dispatcher wallet list`);
  if (guestOf({ id })) throw refuse('PASS_ON_GUEST', `${id} belongs to somebody else, and you run it for them. What buyers paid to it goes to its owner with: j41-dispatcher guest pass-on ${id}`);
  if (isBuyer(door.facts(id))) throw refuse('PASS_ON_BUYER', `${id} only buys, so it earns nothing. To take its money out: j41-dispatcher buyer empty ${id}`);
  const keys = door.load(id);
  if (!keys.iAddress) throw refuse('PASS_ON_WHO', `${id} has no VerusID yet, so nobody has paid it.`);
  return keys;
}

/** Who gets it: the one who can take it back, by the chain. */
async function receiverOf(keys, d) {
  const owner = await ownerNow(keys, d);
  if (!owner) {
    throw refuse('OWNER_NONE', `Nobody can take ${keys.id} back, so there is nobody to send its money to. Name a VerusID of yours first: j41-dispatcher set-authorities ${keys.id} --revoke <your VerusID> --recover <your VerusID>`);
  }
  return owner;
}

/**
 * @param {string} name - as in `wallet list`
 * @param {{yes?: boolean, keep?: string}} options - `keep`: how much stays at its VerusID
 * @param {object} d - as emptyBuyer's (buying/empty.js), without `unlock` and `ask`, and `guestOf({ id })`, `keepSats`: what stays where nobody says how much
 */
async function passOnOwn(name, { yes = false, keep, ...others }, d) {
  const other = Object.keys(NOT_HERE).find((is) => others[is]);
  if (other) throw refuse('PASS_ON_OPTION', `wallet pass-on takes --keep and --yes, and not ${NOT_HERE[other]}.`);
  const { door, say, coin, dir } = d;
  const keys = ownSeller(name, d);
  const { id, iAddress, key } = keys;
  const stay = toKeep(keep, d.keepSats);
  const agent = d.sessionOf(keys);
  let held;
  try {
    await agent.authenticate();
    const { client } = agent;
    held = await d.hold(id, client);
    if (held.no) throw refuse('WALLET_BUSY', `${BUSY[held.no](held.waits ?? undefined)} Run this again in a few minutes.`);
    const whileItMay = async () => { await whileNothingIsOwed(id, { client, dir }); return whileNothingIsOpen(id, { client, dir }); };
    const complaints = await whileItMay();
    const { pieces: all, left } = piecesOf((await client.getUtxos()).utxos, { iAddress, address: iAddress });
    const pieces = lessKept(all, stay);
    const stays = leftInWords(left, coin);
    if (!pieces.length) {
      say(`Nothing lies at ${id} that could go${stay ? `, beside the ${coins(stay)} ${coin} that stay there for the chain's fees` : ''}. What was paid to it a moment ago counts once a block has it.`);
      for (const more of [stays, complaints]) if (more) say(more);
      return;
    }

    const to = await receiverOf(keys, d);
    say(`\n  ${coins(pieces.reduce((sum, p) => sum + p.sats, 0))} ${coin} go from ${id} to ${to.shown}, who can take it back. The network keeps ${coins(FEE_SATS * pieces.length)}${stay ? `, and ${coins(stay)} stay at ${id} for the chain's fees` : ''}.`);
    if (pieces.length > 1) say(`  It takes ${pieces.length} transactions: ${pieces.map((p) => coins(p.sats)).join(', ')}.`);
    for (const more of [stays, complaints]) if (more) say(`  ${more}`);
    const noted = door.facts(id).takenBackBy?.recoverer;
    const isNoted = noted === to.address;
    if (!isNoted) say(`\n  Look twice: ${noted ? `who could take it back was noted here as ${noted}, and now it is ${to.shown}` : `who can take it back is by the chain ${to.shown}, and nothing is noted here about that`}.`);
    if (!yes || !isNoted) {
      const isYes = await askYes(`\n  Send it to ${to.shown}? (y/N) `, { undone: 'nothing was sent', flag: isNoted && '--yes', end: () => {} });
      if (!isYes) throw refuse('PASS_ON_NO', 'It stays where it is.');
      // The question may have stood for long.
      await whileItMay();
      if ((await receiverOf(keys, d)).address !== to.address) throw refuse('OWNER_CHANGED', `Who can take ${id} back has changed meanwhile.`);
    }
    for (const piece of pieces) await send(piece, to, { ...d, client, held, key, iAddress });
  } finally {
    held?.release?.();
    agent.stop();
  }
}

module.exports = { lessKept, passOnOwn };
