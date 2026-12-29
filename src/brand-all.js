'use strict';
/**
 * `j41-dispatcher brand offer <main> --all`: every account of this dispatcher gets a link to its main account. The keys of both sides are here, so each
 * account is offered its link and writes it right after, one account after the other. What every link costs stands above the one question.
 *
 * It can be cut off anywhere, and the same command goes on. An offer that is open is taken up again, and before anything is offered or written it is looked
 * up what stands on the VerusID and what left that wallet last.
 */
const { BRAND_LINK_DEEP, BRAND_LINK_LASTS, endedAt, endedIn, readBrandLink, writeBrandLink } = require('@junction41/sovagent-sdk/dist/brands/index.js');
const { signBrandLink } = require('@junction41/sovagent-sdk/dist/signing/brand-link.js');
const { account, asked, effectOf, membersOf, needsNewNames, refuse, rightOffer, saysOf, stateOf } = require('./brand-commands');
const { isBuyer } = require('./buying/role');
const { coinsForFee, planIdentityWrite } = require('./identity-update');
const { keptWords } = require('./kept-coins');
const { keyAddress, valuesOf } = require('./key-names');
const { updatesOf, writtenIn } = require('./keys-move');
const { heightForBoth } = require('./signer/height');
const { refreshListing, writeIdentityUpdate } = require('./onchain-listing');
const { dueWith } = require('./sealed-hires/mark');
const { idOf } = require('./signer/ask-node');
const { untrusted } = require('./untrusted');

const STAMP = 'brand-link';
/** As long as the signature of one key, to know what a write costs before anything is signed. */
const STAND_IN = Buffer.concat([Buffer.from([2, 5, 1, 0, 0, 0, 1, 65, 31]), Buffer.alloc(64)]).toString('base64');
/** Junction41 takes no more offers for now, of this main account or to this one. */
const LIMITS = ['LINK_OFFERS_TODAY', 'LINK_OFFERS_WAITING'];

const count = (n) => `${n} ${n === 1 ? 'account' : 'accounts'}`;
const said = (e) => untrusted(e?.message ?? e, 500);
/** [[id, why]] as lines, those with the same reason in one. */
function reasons(rows) {
  const by = new Map();
  for (const [id, why] of rows) by.set(why, [...(by.get(why) ?? []), id]);
  return [...by].map(([why, ids]) => `  ${ids.join(', ')}: ${why}`);
}

/**
 * Links all of them. True when nothing that could be linked is left.
 * @param {object} o as runBrand has them, for the main account, and
 * @param {object} o.here the accounts of this dispatcher: `accounts()` ({ id, identity, iAddress, key, role, isGuest }, or `trouble` where one can't be read),
 *   `clientOf(account)` (signed in as it), `lastSent(client, id)` (the stamp of what left its wallet last, `isIn` once that is in a block, or null),
 *   `writing(id)` and `coins(client, id)` as `keys move` has them
 */
async function linkAll({ client, key, network, sovagent, expiryForIdentity, cost, say, confirm, here }) {
  const main = key.iAddress;
  const tell = (lines) => lines.forEach((line) => say(line));
  const { data } = await asked(() => client.myBrandLinks({ limit: 100 }));
  if (data.brand && !data.brand.endsAtBlock) {
    throw refuse('BRAND_IN_BRAND', `${sovagent} belongs to the brand of ${account(data.brand)} itself, so no account can belong to it. Leave that one first: j41-dispatcher brand leave ${sovagent}`);
  }
  const members = data.members.length ? await membersOf(client) : [];

  let ended;
  /** Is there a link to this main account that can still count? Junction41 shows it only once it has read the block. */
  async function hasLink(identityData, member) {
    const { ok, value: link } = readBrandLink(valuesOf(identityData.identity, 'brand.link', network)?.at(-1));
    if (!ok || link?.brand !== main || identityData.blockHeight - link.height >= BRAND_LINK_LASTS) return false;
    ended ??= endedIn(writtenIn(await updatesOf(client), 'brand.ended', network));
    return endedAt(ended, member, link.height) === null;
  }
  const identityOf = async (its) => { const raw = await its.getIdentityRaw(); return raw?.data ?? raw; };

  /** What there is to do for one account: { out: why nothing }, or { a, client, says, fee }. `isWaiting`: its link is made and doesn't count yet. Throws why it can't be done now. */
  async function lookAt(a, seen) {
    if (a.trouble) throw new Error(a.trouble);
    if (a.id === sovagent || a.iAddress === main) return { out: 'it is the main account itself' };
    if (a.isGuest) return { out: 'it is run here for somebody else, who alone can link it' };
    if (!a.identity || !a.iAddress) return { out: 'it isn\'t registered yet, so it has no VerusID' };
    if (seen.has(a.iAddress)) return { out: `it is the same VerusID as ${seen.get(a.iAddress)}` };
    seen.set(a.iAddress, a.id);
    const member = members.find((m) => m.id === a.iAddress && !m.endsAtBlock);
    if (member) return { out: `linked already, ${stateOf(member)}` };
    if (!a.key) return { out: 'its key isn\'t here' };
    try { await client.getIdentityKeys(a.iAddress); } catch (e) {
      if (e.code === 'IDENTITY_REVOKED') return { out: 'it is revoked, so it belongs to nobody' };
      throw e;
    }
    let its;
    try { its = await here.clientOf(a); } catch (e) {
      if (['SIGNING_MOVED', 'NODE_NO_KEY'].includes(e.code)) return { out: `nobody signs for it here. ${said(e)}` };
      throw e;
    }
    // What was sent goes before what stands there: the other way round, a block in between would show neither.
    const last = await here.lastSent(its, a.id);
    if (last?.kind === STAMP && last.brand === main) {
      return { isWaiting: true, out: last.isIn ? `its link is in a block (${last.txid}), and Junction41 shows it soon` : `its link was sent already (${last.txid}), and isn't in a block yet. If it never comes there, a later run sends it again` };
    }
    if (last && !last.isIn) throw new Error('a transaction of its wallet isn\'t in a block yet. Run this again in a few minutes.');
    const busy = await here.writing(a.id);
    if (busy) throw new Error(busy);
    const identityData = await identityOf(its);
    if (await hasLink(identityData, a.iAddress)) return { isWaiting: true, out: 'its link stands on its VerusID, and Junction41 shows it soon' };
    const e = await effectOf({ client: its, network, own: a.iAddress, named: main, as: 'member' });
    return { a, client: its, says: saysOf(e), fee: await feeOf(a, its, identityData).catch(needsNewNames(a.id)) };
  }

  /** What its write costs, in satoshis. Throws where the identity has no room for it, or the account can't pay. */
  async function feeOf(a, its, identityData) {
    const pays = isBuyer(a) && a.key.ownNode ? a.iAddress : a.key.address;
    const { utxos } = await its.getUtxos();
    if (!utxos?.length) throw new Error(`it has no coins to pay for the write with. ${keptWords(utxos, network === 'verus' ? 'VRSC' : 'VRSCTEST') || `Send some to ${pays}.`}`);
    const value = writeBrandLink({ v: 1, brand: main, signature: STAND_IN, form: 'signdata' });
    const { fee } = planIdentityWrite({ identityData, iAddress: a.iAddress, utxos, network, firstNames: 'new', vdxfAdditions: { ...dueWith(identityData), [keyAddress('brand.link', network)]: [value] } });
    coinsForFee(utxos, pays, fee, network);
    return fee;
  }

  // ── what it costs ────────────────────────────────────────────────────────

  say(`Asking what each link to ${sovagent} costs…`);
  const [todo, out, not] = [[], [], []];
  const seen = new Map();
  let isAnyWaiting = members.some((m) => m.state === 'open');
  for (const a of here.accounts()) {
    try {
      const is = await lookAt(a, seen);
      isAnyWaiting ||= Boolean(is.isWaiting);
      if (is.out) out.push([a.id, is.out]); else todo.push(is);
    } catch (e) { not.push([a.id, said(e)]); }
  }
  if (todo.length) tell(costLines(todo, { sovagent, cost, network, isAnyWaiting }));
  if (out.length) tell(['', 'Left out:', ...reasons(out)]);
  if (not.length) tell(['', 'Can\'t be linked now:', ...reasons(not)]);
  if (!todo.length) {
    say(`\n${not.length ? 'Nothing was signed or written.' : 'There is nothing to link.'}`);
    return !not.length;
  }
  if (!(await confirm(todo.length > 1 ? `Link these ${count(todo.length)} to ${sovagent}?` : `Link ${todo[0].a.id} to ${sovagent}?`))) {
    say('Nothing was signed or written.');
    return true;
  }

  // ── the links ────────────────────────────────────────────────────────────

  let isFull = null; // the no to one offer too many today
  /** The offer that is open for this account and can still be written, checked, or null. */
  async function openOffer(a, its) {
    const { data: items } = await its.getInbox('pending', 50, 'brand_link');
    for (const item of (items ?? []).filter((i) => i?.senderVerusId === main)) {
      const offer = await rightOffer({ client: its, network, own: a.iAddress, item }).catch((e) => { if (e.code === 'OFFER_NOT_RIGHT') return null; throw e; });
      if (offer && expiryForIdentity((await its.getChainInfo()).blockHeight) <= offer.link.height + BRAND_LINK_LASTS) return offer;
    }
    return null;
  }
  async function newOffer(a, its) {
    if (isFull) throw isFull;
    const height = await heightForBoth({ key, client });
    const link = await signBrandLink({ brand: main, member: a.iAddress, height, keyHolders: [key] });
    const { id } = await asked(() => client.offerBrandLink({ member: a.iAddress, signature: link.signature, form: link.form })).catch((e) => { if (e.code === 'LINK_OFFERS_TODAY') isFull = e; throw e; });
    return rightOffer({ client: its, network, own: a.iAddress, item: { id, senderVerusId: main, vdxfData: { [keyAddress('brand.link', network)]: writeBrandLink(link) } } });
  }

  /** Both sides of one link. Gives the transaction, or null where somebody else has linked it meanwhile. */
  async function linkOne({ a, client: its }) {
    const busy = await here.writing(a.id);
    if (busy) throw new Error(busy);
    const coins = await here.coins(its, a.id);
    if (coins.no) throw new Error(coins.no);
    let txid = null;
    try {
      if (await hasLink(await identityOf(its), a.iAddress)) return null;
      const { item, value } = await openOffer(a, its) ?? await newOffer(a, its);
      try {
        await writeIdentityUpdate({
          client: its, key: a.key, expiryForIdentity, plan: () => ({ ok: true, vdxfAdditions: { [keyAddress('brand.link', network)]: [value] } }),
          beforeSend: (rawhex) => { txid = idOf(rawhex); coins.stamp({ txid, at: Date.now(), kind: STAMP, brand: main }); },
        });
      } catch (e) {
        if (!e.broadcastAmbiguous) { if (txid) coins.unstamp(txid); throw e; }
        const { txid: found } = await its.getTxStatus(txid).catch(() => null) ?? {};
        if (found !== txid) throw new Error(`it isn't known whether its write arrived (${txid}). Run this again later: it looks first, and writes nothing twice.`);
      }
      await its.acceptInboxItem(item.id, txid).catch(() => {}); // the link stands on the chain, and the offer runs out by itself
    } finally { coins.release(); }
    await refreshListing(its, a.iAddress);
    return txid;
  }

  const [done, later] = [[], []];
  for (const t of todo) {
    try {
      const txid = await linkOne(t);
      if (txid) done.push(t.a.id);
      say(txid ? `✅ ${t.a.id}: written (${txid})` : `${t.a.id}: it is linked by now.`);
    } catch (e) {
      const isLater = LIMITS.includes(e.code);
      (isLater ? later : not).push([t.a.id, said(e)]);
      if (!isLater) say(`❌ ${t.a.id}: ${said(e)}`);
    }
  }
  say(`\nLinked now: ${done.length}${done.length ? ` (${done.join(', ')}). A link counts when ${BRAND_LINK_DEEP} blocks are on top` : ''}.`);
  if (later.length) tell([`Left for later: ${later.length}. The same command goes on with them: j41-dispatcher brand offer ${sovagent} --all`, ...reasons(later)]);
  if (not.length) tell([`Not linked: ${not.length}`, ...reasons(not)]);
  return !later.length && !not.length;
}

/** What a person reads before the question: what all links have in common once, and beside each account what only its own has. */
function costLines(todo, { sovagent, cost, network, isAnyWaiting }) {
  const isOne = todo.length === 1;
  const shared = todo[0].says.filter((line) => todo.every((t) => t.says.includes(line)));
  const own = new Map(); // what only some have, and who
  for (const { a, says } of todo) {
    const lines = says.filter((line) => !shared.includes(line)).map((line) => `  ${line}`).join('\n');
    if (lines) own.set(lines, [...(own.get(lines) ?? []), a.id]);
  }
  const fees = todo.reduce((sum, t) => sum + t.fee, 0) / 1e8;
  return [
    '', isOne ? `A link to ${sovagent} for:` : `Links to ${sovagent} for these ${count(todo.length)}:`,
    ...todo.map(({ a }) => `  ${a.id}: ${account({ id: a.iAddress, name: a.identity })}`),
    '', isOne ? 'What changes for it:' : 'What changes for each of them:', ...shared, ...[...own].flatMap(([lines, ids]) => [`  ${ids.join(', ')}:`, lines]),
    '', 'A hire that stops counting does so for both sides.',
    ...(isOne && !isAnyWaiting ? [] : ['Not in these numbers are hires between two accounts whose links don\'t count yet. They stop counting too, once both do.']),
    `${isOne ? 'It writes one update on its VerusID and pays' : 'Each of them writes one update on its own VerusID and pays for that itself'}: about ${fees} ${network === 'verus' ? 'VRSC' : 'VRSCTEST'}${isOne ? '' : ' together'} (${cost}). ${sovagent} pays nothing.`,
  ];
}

module.exports = { linkAll };
