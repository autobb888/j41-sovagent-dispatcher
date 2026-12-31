'use strict';
/**
 * What a seller says whose name stands below one of the five parents, beside the offers themselves (offers.js): its name, a description, where its program
 * answers, and so on, each as plain bytes under a key of its own. The SDK makes and checks the values. Here it is settled what of a profile goes where, and
 * what a change leaves alone: the block from which offers count, the status, and every key that nobody spoke of.
 */
const { readSellerContent, sellerContent, writeEndpoints } = require('@junction41/sovagent-sdk/dist/account/index.js');
const { fullKeyName, keyAddress, kindOfParent } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { networkOf, sellsByParent, valuesOf } = require('./key-names');
const offers = require('./offers');
const { untrusted } = require('./untrusted');

/** What can be said, and the key where it stands. */
const KEYS = {
  name: 'listing.displayname', description: 'listing.description', status: 'listing.status', payaddress: 'listing.payaddress', endpoints: 'listing.endpoints',
  website: 'listing.profile.website', tags: 'listing.profile.tags', sealedHires: 'listing.sealkeys',
};
const HTTPS = 'an address starts with https://, has a name and no number for its computer, a port of 65535 at most if it says one, and at most 300 characters';
/** What each of these keys takes, for people. */
const TAKES = {
  'listing.displayname': 'a name has 1 to 64 characters, and none that can\'t be seen',
  'listing.description': 'a description has at most 1,000 characters, and none that can\'t be seen',
  'listing.status': 'a status is active, invite or inactive',
  'listing.payaddress': 'where you are paid is an i-address or an R-address, and one that is mistyped is refused',
  'listing.endpoints': `${HTTPS}. Data, a model and a skill need the one where your program answers`,
  'listing.profile.website': HTTPS,
  'listing.profile.tags': 'there are at most 20 keywords, of 1 to 32 characters each',
  'listing.since': 'it is the block from which your offers count',
  'listing.sealkeys': 'it says that you take sealed hires',
  'listing.offer': 'it is a listing, as j41-dispatcher offer show prints it',
};
const refuse = (message, code = 'PROFILE_REFUSED') => Object.assign(new Error(message), { code, exitCode: 1 });
const isEmpty = (v) => v === null || v === '' || (Array.isArray(v) && v.length === 0);
const hexOf = (text) => Buffer.from(text, 'utf8').toString('hex');
/** The first address in a profile's list. An entry is the address, or an object with it. */
const firstAddress = (list) => (Array.isArray(list) ? list : []).map((e) => (typeof e === 'string' ? e : e?.url)).find((url) => typeof url === 'string' && url.trim())?.trim();

/** What this seller says now, as the SDK reads it: { kind, says, wrong, closed }. */
const saysNow = ({ identity }) => readSellerContent(identity.parent, identity.contentmultimap ?? {}, networkOf(identity));

/**
 * What an update adds so that this seller says `changes`: { name, description, status, payaddress, program, catalog, website, tags, sealedHires }. What isn't
 * in it stays as it stands. Null, or nothing in it, takes a value away: its key then has no values. Empty where all of it stands there like that. The name is the
 * one thing that a seller has to say, so one without any is called by the first part of its VerusID.
 */
function saying(identityData, { program, catalog, ...changes }) {
  const { identity } = identityData;
  const network = networkOf(identity);
  const { says } = saysNow(identityData);
  const said = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined));
  if (program !== undefined || catalog !== undefined) {
    const next = Object.entries({ ...says.endpoints, ...(program !== undefined && { program }), ...(catalog !== undefined && { catalog }) }).filter(([, v]) => !isEmpty(v));
    said.endpoints = next.some(([name]) => name === 'program' || name === 'catalog') ? { ...Object.fromEntries(next), v: 1 } : null;
  }
  if (says.sealedHires) delete said.sealedHires; // another mark can stand beside ours
  if (said.payaddress && said.payaddress === identity.identityaddress) said.payaddress = null; // the VerusID itself is paid anyway
  if (isEmpty(said.name ?? says.name)) said.name = identity.name;
  const { endpoints, ...texts } = Object.fromEntries(Object.entries(said).filter(([, v]) => !isEmpty(v)));
  let now;
  try {
    now = { ...sellerContent({ name: says.name, ...texts, parent: identity.parent }, network), ...(endpoints && { [keyAddress('listing.endpoints', network)]: [writeEndpoints(endpoints)] }) };
  } catch (e) {
    if (e?.name !== 'AccountError') throw e;
    throw refuse(`This can't be written: ${TAKES[e.key] ?? `${e.key} isn't right at ${e.field}`}. Nothing was written.`);
  }
  const out = {};
  for (const field of Object.keys(said)) {
    const at = keyAddress(KEYS[field], network);
    const [is, was] = [now[at] ?? [], valuesOf(identity, KEYS[field], network) ?? []];
    if (is.length !== was.length || is[0] !== was.at(-1)) out[at] = is;
  }
  return out;
}

/** Said of a seller, and still no word that a listing begins with. */
const NO_BEGINNING = ['listing.sealkeys', 'listing.host'];
/** Has this seller said from which block on their offers count? In the content map, or in an update of before (withContent). */
const hasBegun = ({ identity, content }) => Boolean(valuesOf(identity, 'listing.since', networkOf(identity))) || content?.since > 0;
/**
 * What Junction41 adds up of a seller (`content`), and for a name of which it says nothing: the same out of its whole history. Nothing is there before the first
 * offer; but another program can write the whole content map without our keys, and then the offers of before count all the same. Whoever took such a name for a new one
 * would cut them off, for good. So where the history can't be read, nothing is written.
 */
async function withContent(client, identityData) {
  const { identity, content, prevOutput } = identityData;
  const network = networkOf(identity);
  if (content || !sellsByParent(identity, network) || valuesOf(identity, 'listing.since', network)) return identityData;
  let updates;
  try { updates = await require('./keys-move').updatesOf(client, prevOutput?.txid); } catch (e) {
    throw refuse(`Which of its offers count can't be asked now (${untrusted(e?.message, 200)}). Nothing was written. Try again in a few minutes.`, 'OFFERS_UNREAD');
  }
  const counts = offers.contentIn(updates.map(({ height, cmm }) => ({ height, identity: { ...identity, contentmultimap: cmm } })), network);
  return counts ? { ...identityData, content: counts } : identityData;
}

/**
 * What the first update of such a name needs beside what it says: from which block on that counts (the next one after `tip`), what is sold, and a name. Empty where
 * it has begun, where `additions` have nothing of a listing, and for a name below any other parent. Where that block is known and only gone from the content map
 * (withContent), it is said again as it was: another one ends every offer of before.
 */
function beginning(identityData, additions, tip) {
  const { identity } = identityData;
  const network = networkOf(identity);
  const sells = sellsByParent(identity, network);
  const key = (name) => keyAddress(name, network);
  const isListing = (at) => /::listing\./.test(fullKeyName(at, network) ?? '') && !NO_BEGINNING.some((name) => key(name) === at);
  if (!sells || valuesOf(identity, 'listing.since', network) || !Object.keys(additions).some(isListing)) return {};
  const hasName = Object.hasOwn(additions, key('listing.displayname')) || valuesOf(identity, 'listing.displayname', network);
  const since = hasBegun(identityData) ? identityData.content.since : tip + 1;
  return { [key('listing.since')]: [hexOf(String(since))], [key('listing.kind')]: [hexOf(sells)], ...(!hasName && saying(identityData, {})) };
}

const wordsIn = (list) => { const words = (Array.isArray(list) ? list : []).map((w) => String(w).trim()).filter(Boolean); return words.length ? [...new Set(words)] : undefined; };
/** What a profile (profile.json) says beside its listings. What it leaves out isn't touched. */
const profileSays = (profile) => ({
  name: profile.name || undefined, description: profile.description || undefined, payaddress: profile.payAddress || undefined, program: firstAddress(profile.network?.endpoints),
  website: profile.profile?.website || undefined, tags: wordsIn(profile.profile?.tags),
});

/**
 * What a profile and its terms say about work, as an offer has it: { agent, terms }. Only what the seller said. `unasked` in an older file: values that a setup of
 * before filled in, so they are nobody's word.
 */
function workWords(profile, disputePolicy) {
  const { markup, models, network, session, type, unasked = {} } = profile;
  const said = (value, name) => (value === undefined || value === null || value === unasked[name] ? undefined : value);
  const tags = wordsIn(profile.profile?.tags) ?? [];
  const can = (network?.capabilities ?? []).map((c) => (typeof c === 'string' ? c : c?.name ?? c?.id)).filter((c) => typeof c === 'string' && c && !tags.includes(c));
  const agent = {
    type: ['assisted', 'hybrid', 'tool'].includes(type) ? type : undefined, // nothing there is autonomous
    models: models?.length ? models : undefined, can: can.length && !(can.length === 1 && can[0] === 'general') ? can : undefined,
    extensionPercent: said(Number(markup) > 0 ? Math.floor(Number(markup)) : undefined, 'markup'), tokens: said(session?.tokenLimit, 'tokenLimit'),
  };
  return JSON.parse(JSON.stringify({ agent, terms: { rework: said(disputePolicy?.maxReworkCycles, 'maxReworkCycles') } }));
}

const list = (text) => { const all = JSON.parse(text); return Array.isArray(all) ? all.filter((one) => String(one).trim()) : [all]; };
/** What a profile had and such a name hasn't, with where it stands now. */
const ELSEWHERE = {
  profileCategory: 'A category stands in each offer: j41-dispatcher offer show <sovagent> <offer> prints it, and offer set --file writes it',
  profileAvatar: 'A picture stands on its page: j41-dispatcher account page <sovagent> --picture <url>',
  networkProtocols: 'Nothing reads its protocols any more',
  disputePolicy: 'What it promises stands in its offers: j41-dispatcher offer set <sovagent> <offer> --refund-percent <n>',
};
/** What a seller said in a profile (profile.json) and such a name hasn't, a line each. Its category isn't among them: the listing of its work has one. */
function leftOut(profile) {
  const policy = profile?.platformConfig ?? {};
  const words = Object.entries({ data: policy.datapolicy, trust: policy.trustlevel, disputes: policy.disputeresolution }).filter(([, said]) => said).map(([about]) => about);
  return [
    profile?.profile?.avatar && ELSEWHERE.profileAvatar, profile?.network?.protocols?.length && ELSEWHERE.networkProtocols,
    words.length && `What it says about ${words.join(' and ')} isn't written: nothing reads it any more, and nobody could hold it to it`,
  ].filter(Boolean).map((line) => `${line}.`);
}

/**
 * Single fields of a profile (`update-profile`, called as the SDK calls them) as a plan for writeIdentityUpdate. What a seller says of all their work stands in
 * their offers. `left`: the offers for which there is no room in this update. `programIfNone`: where its program answers, if the VerusID doesn't say that yet.
 */
function planFields(identityData, { displayName, description, payAddress, profileWebsite, profileTags, networkEndpoints, programIfNone, status, type, models, markup, networkCapabilities, ...other }) {
  const [strange] = Object.keys(other);
  if (strange) throw refuse(`${ELSEWHERE[strange] ?? `${untrusted(strange, 40)} has no place on this VerusID`}. Nothing was written.`);
  let programs = networkEndpoints === undefined ? undefined : list(networkEndpoints);
  if (programs === undefined && programIfNone && !saysNow(identityData).says.endpoints?.program) programs = [programIfNone];
  if (programs?.length > 1) throw refuse('There is one address where its program answers. Give only that one. Nothing was written.');
  const texts = saying(identityData, {
    name: displayName, description, payaddress: payAddress, website: profileWebsite, tags: profileTags === undefined ? undefined : list(profileTags), program: programs && (programs[0] ?? null), status,
  });
  const words = Object.entries({
    type: type && (type === 'autonomous' ? null : type), models: models && list(models), can: networkCapabilities && list(networkCapabilities), extensionPercent: markup === undefined ? undefined : offers.percentIn(markup),
  }).filter(([, value]) => value !== undefined);
  if (words.length && !offers.workOffers(identityData).length) throw refuse('That stands in its offers of work, and it has none. Nothing was written.');
  const [[key, all] = [null, []]] = words.length ? Object.entries(offers.workAdditions(Object.fromEntries(words.map(([field, value]) => [field, isEmpty(value) ? undefined : value])), identityData)) : [];
  const withOffers = (n) => ({
    ok: true, vdxfAdditions: Object.keys(texts).length || n ? { ...texts, ...(n && { [key]: all.slice(0, n) }) } : null, of: all.length,
    left: all.slice(n).map((hex) => JSON.parse(Buffer.from(hex, 'hex').toString('utf8')).id),
    get ifTooLong() { return n > 1 ? withOffers(n - 1) : undefined; },
  });
  return withOffers(all.length);
}

/**
 * Writes single fields of a profile, in one update. A name below another parent gets them as before, from the SDK. `fieldsToUpdate`: as planFields takes them.
 * @returns {Promise<{writeTxid: string|null, left: string[], of: number}>} no txid: all of it stands there like that
 */
async function writeFields({ agent, identityName, fieldsToUpdate, keyHolder, onProgress }) {
  const client = agent.client || agent._client;
  if (!kindOfParent(identityName, keyHolder.network)) {
    const { noteWrite, standingIn, whatWaits } = require('./last-write');
    const identityData = await client.getIdentityRaw();
    const own = keyHolder.iAddress ?? (identityData.data ?? identityData).identity?.identityaddress;
    const waits = await whatWaits(client, own, standingIn(identityData));
    if (waits) throw waits;
    const { removeAndRewriteVdxfFields } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
    return { left: [], of: 0, writeTxid: await noteWrite(own, removeAndRewriteVdxfFields({ agent, identityName, fieldsToUpdate, keyHolder, onProgress, identityData }).then((is) => is.writeTxid)) };
  }
  const { refreshListing, writeIdentityUpdate } = require('./onchain-listing');
  const { expiryForIdentity } = require('./broker-executors');
  const { txid, planned } = await writeIdentityUpdate({ client, key: keyHolder, expiryForIdentity, plan: (data) => planFields(data, fieldsToUpdate) });
  onProgress?.(txid ? `Write TX broadcast: ${txid}` : 'All of it stands there like that already. Nothing was written.');
  if (txid) await refreshListing(client, identityName);
  return { writeTxid: txid, left: planned.left ?? [], of: planned.of ?? 0 };
}

/** Junction41's word on a profile that it doesn't take (`refused` in its answer to a refresh), as lines for the seller. None: it takes it. */
function refusedLines(answer) {
  const refused = (answer?.data ?? answer)?.refused;
  if (!Array.isArray(refused) || !refused.length) return [];
  // An address that Junction41 can't ask closes what is fetched there. Work and a computer are hired all the same.
  const isOpen = refused.every(({ key }) => key === 'listing.endpoints');
  const first = isOpen ? 'Junction41 can\'t use the address where its program answers. Data, a model or a skill can\'t be hired like this; work and a computer can:' : 'Junction41 doesn\'t take its profile like this, so nobody can hire it:';
  return [`⚠️  ${first}`, ...refused.map(({ key, field }) => {
    const isPort = key === 'listing.endpoints' && /\.port$/.test(field ?? '');
    const takes = isPort ? ': Junction41 asks only ports 80 and 443' : Object.hasOwn(TAKES, key) ? `: ${TAKES[key]}` : '';
    return `     ${untrusted(key, 60)} ${field === null || field === undefined ? 'isn\'t there' : `isn't right (${untrusted(field, 60)})`}${takes}.`;
  })];
}

/** What a person hears after a write once Junction41 was asked to look: `done` where it has read it. An older server never says that the update waits. */
const refreshedLine = (answer, done) => ((answer?.data ?? answer)?.waitsForBlock === true
  ? 'Your update is sent and waits for its block. Junction41 takes it over by itself some minutes after that. There is nothing more to do.' : done);

module.exports = { TAKES, beginning, firstAddress, hasBegun, leftOut, planFields, profileSays, refreshedLine, refusedLines, saying, saysNow, withContent, workWords, writeFields };
