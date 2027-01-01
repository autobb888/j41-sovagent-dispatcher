'use strict';
/**
 * Who gets a key for a model whose seller picks who can order (`sales-mode <sovagent> invite`): the same buyers as for an order (buyer-allowlist.js).
 *
 * A dispatcher asks for its key in the name of its VerusID. One before 3.2 asks in the name of the address that signs, and Junction41 can't say whose address that
 * is. So for those the VerusIDs that the seller picked are looked at: the address counts for the one that it can speak for alone. Asked once the signature is
 * checked, and before a key is made.
 */
const { decideAutoAccept, inspectChainSalesStatus, loadBuyerAllowlist, resolveAllowlistEntries } = require('./buyer-allowlist');
const { codedError } = require('./buyer-proxy-url');

const KEEP_MS = 60_000;
const AT_ONCE = 8;
const NOT_PICKED = 'The seller picks who can use this, and hasn\'t picked you yet. Ask the seller to add your VerusID.';
const LATER = 'It can\'t be checked just now whether the seller has picked you. Ask again in a minute.';

/** `client`, and whether it couldn't tell somebody's keys: then a signature that doesn't fit says nothing. */
function asksKeys(client) {
  const its = { isUnread: false, getIdentityKeys: (id) => client.getIdentityKeys(id).catch((e) => { if (e?.statusCode !== 404 && e?.statusCode !== 410) its.isUnread = true; throw e; }) };
  return its;
}

/** VerusID → { at, addresses }: the addresses that can sign for it alone. A stranger who asks again and again costs no more questions. */
const kept = new Map();

/** Throws where Junction41 couldn't say it. An identity that isn't there or is revoked has none. */
async function addressesOf(id, client, now) {
  const before = kept.get(id);
  if (before && now - before.at < KEEP_MS) return before.addresses;
  let addresses = [];
  try {
    const { primaryAddresses, minimumSignatures } = await client.getIdentityKeys(id);
    if (minimumSignatures === 1) addresses = primaryAddresses;
  } catch (e) {
    if (e?.statusCode !== 404 && e?.statusCode !== 410) throw e;
  }
  kept.set(id, { at: now, addresses });
  return addresses;
}

/** Which of these VerusIDs does this address speak for? */
async function whoseAddress(address, ids, client, now) {
  let isUnread = false;
  for (let i = 0; i < ids.length; i += AT_ONCE) {
    const some = ids.slice(i, i + AT_ONCE);
    const has = await Promise.all(some.map((id) => addressesOf(id, client, now).then((all) => all.includes(address), () => { isUnread = true; return false; })));
    if (has.includes(true)) return some[has.indexOf(true)];
  }
  if (isUnread) throw codedError('ACCESS_CHECK_LATER', LATER);
  return null;
}

/**
 * Throws ACCESS_NOT_INVITED where the seller picks and hasn't picked this buyer, and ACCESS_CHECK_LATER where that can't be told now.
 * @param {object} o
 * @param {object} o.client - the seller's
 * @param {string} o.buyer - the VerusID or the address in whose name was signed
 */
async function checkInvited({ client, agentInfo, agentCfg, network, buyer, now = Date.now() }) {
  let is;
  try { is = inspectChainSalesStatus(await client.getIdentityRaw(agentInfo.iAddress || agentInfo.identity).then((raw) => raw?.data ?? raw), network); } catch { is = { unread: true }; }
  if (is.unread || is.unparseable) throw codedError('ACCESS_CHECK_LATER', LATER);
  if (is.status !== 'invite') return;
  const list = loadBuyerAllowlist(agentCfg);
  const ids = await resolveAllowlistEntries(list, (id) => client.getIdentityKeys(id), (id) => client.getAgent(id));
  const allowlist = [...list, ...ids];
  const isPicked = (names) => decideAutoAccept({ chainStatus: is.status, allowlist, buyerVerusId: buyer, names }).action === 'accept';
  if (isPicked([])) return;
  if (!buyer.startsWith('R') || !isPicked([await whoseAddress(buyer, ids, client, now)])) throw codedError('ACCESS_NOT_INVITED', NOT_PICKED);
}

module.exports = { asksKeys, checkInvited };
