'use strict';
/**
 * `j41-dispatcher brand`: accounts of one owner that belong together. The main account signs that another one belongs to it, and that one says yes
 * by writing the signature on its own VerusID. Hires between the two count for no rating from then on, so each side reads first what that changes.
 * Junction41 only carries the offer: the member checks the signature here, with the keys of the main account, before anything is written.
 */
const { BRAND_LINK_LASTS, BRAND_LINK_NONE, buildBrandLinkText, readBrandLink, writeBrandEnded } = require('@junction41/sovagent-sdk/dist/brands/index.js');
const { isIAddress } = require('@junction41/sovagent-sdk/dist/index.js');
const { brandLinkSigned, signBrandLink } = require('@junction41/sovagent-sdk/dist/signing/brand-link.js');
const { keysOfAnswer } = require('@junction41/sovagent-sdk/dist/signing/identity-signed.js');
const { isWritten: isKeyWritten, keyAddress } = require('./key-names');
const { refreshListing, writeIdentityUpdate } = require('./onchain-listing');
const { heightForBoth, heightNow } = require('./signer/height');
const { untrusted } = require('./untrusted');
const { createWarnings, marked } = require('./warning-mark');

const refuse = (code, message) => Object.assign(new Error(message), { code, exitCode: 1 });
/** For `catch`: what a brand writes has a new name only. */
const needsNewNames = (id) => (e) => {
  if (e.code !== 'NO_OLD_NAME') throw e;
  throw refuse('KEYS_NOT_MOVED', `${id} still has the old names of Junction41's keys, and a brand needs the new ones. Move it first: j41-dispatcher keys move ${id}`);
};

const NOT_THERE = 'Junction41 doesn\'t take links between accounts yet: the names of their keys aren\'t on the chain.';
const row = (answer) => answer?.data ?? answer;
const day = (at) => (Number.isNaN(Date.parse(at)) ? '?' : new Date(at).toISOString().slice(0, 10));
/** An account, always with its i-address: anybody can take a name that looks like another. */
const account = ({ id, name }) => (name ? `${untrusted(name, 100)} (${untrusted(id, 40)})` : untrusted(id, 40));
const isNamed = (a, typed) => a.id === typed || (Boolean(a.name) && [a.name, a.name.replace(/@$/, '')].some((n) => n.toLowerCase() === String(typed).toLowerCase().replace(/@$/, '') || n.toLowerCase() === String(typed).toLowerCase()));

/** Junction41's answer, or in our words that it has no brands yet. */
async function asked(work) {
  try { return await work(); } catch (e) {
    if (e?.code === 'BRANDS_NOT_THERE') throw refuse('BRANDS_NOT_THERE', NOT_THERE);
    throw e;
  }
}

/** Every account that belongs to this one, page after page, or up to the one that is looked for. */
async function membersOf(client, isIt = () => false) {
  const all = [];
  let cursor;
  do {
    const page = await asked(() => client.myBrandLinks({ limit: 100, ...(cursor && { cursor }) }));
    all.push(...page.data.members);
    cursor = page.nextCursor;
  } while (cursor && !all.some(isIt));
  return all;
}

/** These accounts, each with what Junction41 notes about it in `warning`: null for nothing, undefined where it didn't say. */
async function withNoted(client, accounts) {
  const has = await createWarnings({ client: () => client }).of(accounts.filter((a) => a.warning === undefined).map((a) => a.id));
  return accounts.map((a) => (a.warning === undefined ? { ...a, warning: has.get(a.id) } : a));
}

// ── what a person reads ────────────────────────────────────────────────────

/** The last line under accounts of which one or more isn't known. */
const notKnown = (accounts) => (accounts.some((a) => a.warning === undefined) ? ['Junction41 didn\'t say of each of these accounts whether anything is noted about it.'] : []);

/** A number out of an answer, as text. */
const num = (n) => untrusted(n, 20);
/** What was sold and bought. An older Junction41 doesn't say what was bought. */
const hiresOf = (n) => `${num(n.jobs)} finished paid hires from ${num(n.buyers)} buyers, ${num(n.disputes)} with a dispute${n.bought === undefined ? '' : `, and ${num(n.bought)} bought`}`;
const starsOf = ({ average, reviewCount }) => (average === null ? 'No stars yet.' : `${num(average)} of 5 stars from ${num(reviewCount)} ${reviewCount === 1 ? 'review' : 'reviews'}.`);
/** The line of one account's own numbers and stars, or none: an older Junction41 doesn't send them. */
function ownLine(a, its) {
  if (a?.numbers === undefined) return [];
  return [`${a.numbers ? `${hiresOf(a.numbers)}.` : `${its} numbers come with the next daily count.`}${a.publicRating ? ` ${starsOf(a.publicRating)}` : ''}`];
}

/** Everything about a brand, with all its members: Junction41 sends them page after page. */
async function wholeBrand(client, brand) {
  const { data, nextCursor } = await asked(() => client.getBrand(brand, { limit: 100 }));
  const members = [...data.members];
  for (let cursor = nextCursor; cursor;) {
    const page = await asked(() => client.getBrand(brand, { limit: 100, cursor }));
    members.push(...page.data.members);
    cursor = page.nextCursor;
  }
  return { ...data, members };
}

/** The page of a brand. */
async function showLines(client, data) {
  const [b, ...others] = await withNoted(client, [data, ...data.members, ...data.formerMembers]);
  const [members, former] = [others.slice(0, data.members.length), others.slice(data.members.length)];
  const own = b.profile?.name;
  const n = b.numbers;
  return [
    marked(`${own ? `${untrusted(own, 100)}: ` : ''}${account(b)}`, b.warning),
    ...(b.profile?.tagline ? [`  ${untrusted(b.profile.tagline, 200)}`] : []),
    ...(b.state === 'revoked' ? ['  This VerusID is revoked, so no account belongs to it.'] : b.state === 'part_of_another' ? ['  It belongs to another brand itself, so no account belongs to it.'] : []),
    `  ${n ? `${hiresOf(n)}, as of ${day(n.asOf)}. All its accounts together.` : 'Not counted yet: the numbers come once a day.'}`,
    ...(b.state === 'active' ? ownLine(b.main, 'its') : []).map((line) => `  The main account by itself: ${line}`),
    ...(b.checked?.says ?? []).map((line) => `  ${untrusted(line, 300)}`),
    ...(b.memberCount ? ['', `Accounts that belong to it (${b.memberCount}):`] : []),
    ...members.flatMap((m) => [marked(`  ${account(m)}  since ${day(m.from)}`, m.warning), ...ownLine(m, 'Its').map((line) => `    ${line}`)]),
    ...(former.length ? ['', 'Left in the last 90 days:'] : []),
    ...former.map((m) => marked(`  ${account(m)}  ${day(m.from)} to ${day(m.until)}`, m.warning)),
    ...notKnown([b, ...others]),
  ];
}

const stateOf = (l) => [
  l.state === 'counting' ? `since ${day(l.since)}` : l.waitsFor === 'main_account' ? 'doesn\'t count: the main account is revoked or belongs to a brand itself' : `counts from block ${l.countsFromBlock ?? '?'}`,
  ...(l.endsAtBlock ? [`ends at block ${l.endsAtBlock}`] : []),
].join(', ');

/** What this account has to do with brands. */
async function linkLines(client, sovagent, { brand, members, offersToYou, offersByYou }) {
  const all = await withNoted(client, [
    ...(brand ? [{ ...brand, line: (who) => `Belongs to: ${who}  ${stateOf(brand)}` }] : []),
    ...members.map((m) => ({ ...m, isMember: true, line: (who) => `  ${who}  ${stateOf(m)}` })),
    ...offersToYou.map((o) => ({ id: o.brand, name: o.name, line: (who) => `${who} asks to link it, until ${untrusted(o.expiresAt, 40)}: j41-dispatcher brand sign ${sovagent} ${untrusted(o.id, 60)}` })),
    ...offersByYou.map((o) => ({ id: o.member, name: o.name, line: (who) => `Waits for the yes of ${who}, until ${untrusted(o.expiresAt, 40)}` })),
  ]);
  const lines = all.flatMap((a, i) => [...(a.isMember && !all[i - 1]?.isMember ? ['Belong to it:'] : []), marked(a.line(account(a)), a.warning)]);
  lines.push(...notKnown(all));
  return lines.length ? lines : [`${sovagent} belongs to no brand, and no account belongs to it.`];
}

// ── the two sides ──────────────────────────────────────────────────────────

/**
 * What a link of these two changes, as Junction41 counts it. The answer has to be about the two that are meant: `named` is what was typed, and an
 * i-address says for itself whose it is.
 */
async function effectOf({ client, network, own, named, as }) {
  const e = await asked(() => client.brandLinkEffect(named, as));
  const [us, them] = as === 'main' ? [e.main, e.member] : [e.member, e.main];
  const isRight = us?.id === own && isIAddress(them?.id) && them.id !== own && (!isIAddress(named) || them.id === named)
    && e.text === buildBrandLinkText({ network, brand: e.main.id, member: e.member.id });
  if (!isRight) throw refuse('LINK_NOT_SURE', 'Junction41\'s answer isn\'t about these two accounts. Nothing was signed or written.');
  return { ...e, them };
}
const saysOf = (e) => e.says.map((line) => `  ${untrusted(line, 400)}`);

/** What an offer (an item of the inbox) holds, once it is sure that its main account signed it for this one and that there is time to write it: { item, value, link }. */
async function rightOffer({ client, network, own, item }) {
  const wrong = (why) => { throw refuse('OFFER_NOT_RIGHT', `This offer isn't right: ${why}. Nothing was written.`); };
  const value = item.vdxfData?.[keyAddress('brand.link', network)];
  const read = readBrandLink(value);
  if (!read.ok || !read.value) wrong('it has no signature that can be read');
  const link = read.value;
  if (link.brand !== item.senderVerusId) wrong('another account sent it than the one that signed');
  const { blockHeight: tip } = await client.getChainInfo();
  if (!(link.height <= tip)) wrong('it names a block that isn\'t there yet');
  if (tip - link.height >= BRAND_LINK_LASTS) wrong('it was signed more than a day ago. The main account can offer it again');
  const now = Math.floor(Date.now() / 1000);
  const signed = brandLinkSigned({ link, member: own, keys: keysOfAnswer(await client.getIdentityKeys(link.brand), link.brand, now), network, now });
  if (!signed.ok) wrong(`the main account didn't sign it for this one with the keys that it has now (${signed.why})`);
  return { item, value, link };
}

/** The offer in the inbox that is meant, checked. */
async function offerFor({ client, network, own, which }) {
  const items = (row(await client.getInbox('pending', 50, 'brand_link')) ?? []).filter((i) => i?.type === 'brand_link');
  const meant = which ? items.filter((i) => i.id === which || i.senderVerusId === which) : items;
  if (!meant.length) throw refuse('NO_OFFER', which ? `There is no open offer ${untrusted(which, 60)} for it. \`brand links\` shows them.` : 'No brand asks to link it now. The main account offers it first: j41-dispatcher brand offer <sovagent> <account>.');
  if (meant.length > 1) throw refuse('WHICH_OFFER', `There are ${meant.length} open offers. Name one: ${meant.map((i) => `${untrusted(i.id, 60)} of ${untrusted(i.senderVerusId, 40)}`).join(', ')}`);
  return rightOffer({ client, network, own, item: meant[0] });
}

/**
 * One run of `brand`. `other`: the brand, account or offer that is meant. `isWritten(name)`: whether that key is in use yet. `here`: the accounts of this
 * dispatcher, for `offer --all` (brand-all.js). Throws what went wrong. False: not everything that was asked for is done.
 * @param {{action: string, other?: string, options?: {all?: boolean}, sovagent?: string, client: object, key?: object, network?: string,
 *   expiryForIdentity?: Function, cost?: string, say: (line: string) => void, confirm?: (question: string) => Promise<boolean>, isWritten?: (name: string) => boolean, here?: object}} o
 */
async function runBrand({ action, other, options = {}, sovagent, client, key, network, expiryForIdentity, cost, say, confirm, isWritten = isKeyWritten, here }) {
  const tell = (lines) => lines.forEach((line) => say(line));
  if (action === 'show') return tell(await showLines(client, await wholeBrand(client, other)));
  if (action === 'links') {
    const { data } = await asked(() => client.myBrandLinks({ limit: 100 }));
    return tell(await linkLines(client, sovagent, { ...data, members: data.members.length ? await membersOf(client) : [] }));
  }
  if (!['brand.link', 'brand.ended'].every((name) => isWritten(name))) throw refuse('BRANDS_NOT_THERE', `${NOT_THERE} Nothing was signed or written.`);

  if (action === 'offer' && options.all) return require('./brand-all').linkAll({ client, key, network, sovagent, expiryForIdentity, cost, say, confirm, here });

  const own = key.iAddress;
  /** One update with this one value under this key, after a yes. */
  const write = async (name, hex, question) => {
    const plan = () => ({ ok: true, vdxfAdditions: { [keyAddress(name, network)]: [hex] } });
    const { txid } = await writeIdentityUpdate({
      client, key, expiryForIdentity, plan,
      confirm: async () => { say(`This writes one update on its VerusID, and costs ${cost}.`); return confirm(question); },
    }).catch(needsNewNames(sovagent));
    await refreshListing(client, own);
    return txid;
  };

  if (action === 'offer') {
    const e = await effectOf({ client, network, own, named: other, as: 'main' });
    tell([`Offer ${account(e.them)} a link to ${account(e.main)}:`, ...saysOf(e)]);
    if (!(await confirm('Sign and send it?'))) return say('Nothing was signed.');
    const height = await heightForBoth({ key, client });
    const { signature, form } = await signBrandLink({ brand: own, member: e.them.id, height, keyHolders: [key] });
    const offer = await asked(() => client.offerBrandLink({ member: e.them.id, signature, form }));
    return say(`✅ Offered. It counts once ${account(e.them)} has said yes, which it can until ${untrusted(offer.expiresAt, 40)}: in the wallet, or with j41-dispatcher brand sign <sovagent> ${untrusted(offer.id, 60)}`);
  }
  if (action === 'sign') {
    const { item, value, link } = await offerFor({ client, network, own, which: other });
    const e = await effectOf({ client, network, own, named: link.brand, as: 'member' });
    tell([`${account(e.them)} asks to link ${account(e.member)} to its brand:`, ...saysOf(e)]);
    const txid = await write('brand.link', value, 'Say yes to it?');
    await client.acceptInboxItem(item.id, txid).catch(() => {}); // the link stands on the chain, and the offer runs out by itself
    return say(`✅ Written (${txid}). It counts when 30 blocks are on top.`);
  }
  if (action === 'leave') {
    const { data } = await asked(() => client.myBrandLinks({ limit: 1 }));
    if (!data.brand) throw refuse('NO_LINK', `${sovagent} belongs to no brand. Nothing was written.`);
    say(`${sovagent} leaves the brand of ${account(data.brand)}. To come back it needs a new offer.`);
    return say(`✅ Written (${await write('brand.link', BRAND_LINK_NONE, 'Leave it?')}). The link ends when 30 blocks are on top.`);
  }
  // end
  if (!options.all && !other) throw refuse('WHO', 'Say whose link ends: j41-dispatcher brand end <sovagent> <account>, or --all for every one.');
  if (options.all && other) throw refuse('WHO', 'Name one account, or --all, not both.');
  const isIt = (m) => isNamed(m, other);
  const members = await membersOf(client, options.all ? undefined : isIt);
  const ending = options.all ? members : members.filter(isIt);
  if (!ending.length) throw refuse('NO_LINK', options.all ? `No account belongs to ${sovagent}. Nothing was written.` : `${untrusted(other, 100)} doesn't belong to ${sovagent}. Nothing was written.`);
  if (ending.length > 1 && !options.all) throw refuse('WHO', `More than one account has that name. Name its i-address: ${ending.map(account).join(', ')}`);
  tell([`${options.all ? `Every link to ${sovagent} ends` : `The link of ${account(ending[0])} ends`}${options.all ? ` (${ending.length} now)` : ''}. A new one needs a new offer, and a yes to it.`]);
  const height = await heightNow({ key, client });
  const ended = writeBrandEnded({ v: 1, ...(options.all ? { linksFrom: height } : { ended: [{ member: ending[0].id, height }] }) });
  return say(`✅ Written (${await write('brand.ended', ended, 'End it?')}). It ends when 30 blocks are on top.`);
}

module.exports = { account, asked, effectOf, membersOf, needsNewNames, refuse, rightOffer, runBrand, saysOf, stateOf };
