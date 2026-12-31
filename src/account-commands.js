'use strict';
/**
 * `j41-dispatcher account`: what an account says of itself on its VerusID, whether it sells or only buys. Its page (`account.page`), for people, and
 * who checks what comes in when it buys (`account.sovguard`, kept to by every order: account-word.js). The newest page of the whole history counts, so
 * it is read from there, and written only when it changes. An empty one takes it away. A seller's name and website stand in their profile, not here.
 */
const { createHash } = require('node:crypto');
const { AccountError, PAGE_LINK_WORDS, accountContent, accountPageNow, pageAsShown, readAccountContent, readSellerContent, writeAccountPage } = require('@junction41/sovagent-sdk/dist/account/index.js');
const { keyFormFor, whoIs } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { typedFields, writesAccount } = require('./account-usage');
const { updatesOf, writtenIn } = require('./keys-move');
const { refreshListing, writeIdentityUpdate } = require('./onchain-listing');
const { entered, oursOn, readSettings } = require('./sealed-hires/sovguard-choice');
const { textOption } = require('./text-option');
const { untrusted, untrustedLines } = require('./untrusted');
const { createWarnings, marked } = require('./warning-mark');
const { webBytes } = require('./web-bytes');

const refuse = (code, message) => Object.assign(new Error(message), { code });

// ── what stands there ──────────────────────────────────────────────────────

/** All that an account of this computer says of itself: { isSeller, isOld, page, wrong, own, sovguard }. `own`: the page as it was written; `page`: as people see it. */
async function readOwn({ client, network }) {
  const raw = await client.getIdentityRaw();
  const data = raw?.data ?? raw;
  const { identity } = data;
  const cmm = identity.contentmultimap ?? {};
  const isSeller = whoIs(identity.parent, cmm, network).is === 'seller';
  const says = isSeller ? readSellerContent(identity.parent, cmm, network).says : null;
  const { page: own, wrong } = accountPageNow(writtenIn(await updatesOf(client, data.prevOutput?.txid), 'account.page', network));
  // One with the old names of the keys can have neither. One with no keys at all gets the new names with the first.
  return { isSeller, isOld: keyFormFor(identity.parent, cmm, network) === 'before', own, wrong, page: pageAsShown(own, says), sovguard: readAccountContent(cmm, network).sovguard };
}

const LABELS = { name: 'Name', tagline: 'In one line', about: 'About', picture: 'Picture', website: 'Website', contact: 'Contact', links: 'Links', languages: 'Languages', featured: 'Shown first' };
/** A page, as lines. Nothing of it is ours, so nothing in it changes what the terminal shows. */
function pageLines(page) {
  if (!page) return ['  It has no page.'];
  const said = {
    ...page, about: page.about && untrustedLines(page.about).split('\n').join('\n      '), picture: page.picture?.url, links: page.links?.map((l) => `${untrusted(l.kind, 20)}: ${untrusted(l.url, 300)}`).join('\n      '),
    languages: page.languages?.join(', '), featured: page.featured?.join(', '),
  };
  return Object.entries(LABELS).filter(([name]) => said[name]).map(([name, label]) => `  ${label}: ${['about', 'links'].includes(name) ? said[name] : untrusted(said[name], 300)}`);
}
const WORDS = {
  junction41: 'Junction41\'s SovGuard reads what comes in to it when it buys (junction41)', none: 'nobody\'s SovGuard has to read what comes in to it when it buys (none)',
  unreadable: 'what stands there about SovGuard is no word that a program knows, so it can order nothing without Junction41\'s',
};
const wordLine = (word) => `  SovGuard: ${WORDS[word] ?? 'it says nothing about it'}`;

/** What an old name needs first, for a person, with the command for it. */
const needsNewNames = (id, isSeller) => refuse('KEYS_NOT_MOVED', `${id} still has the old names of Junction41's keys, and a page and the word about SovGuard need the new ones. `
  + `${isSeller ? `Move it first: j41-dispatcher keys move ${id}` : 'It gets them with its next change by phone, on junction41.io'}. Nothing was written.`);

// ── the page ───────────────────────────────────────────────────────────────

/** What fits into each field, for whoever typed something else. */
const RULES = {
  name: 'a name has 1 to 64 characters, in one line', tagline: 'it has at most 120 characters, in one line', about: 'it has at most 1,500 characters, without hidden ones', picture: 'the address of a picture begins with https://',
  website: 'an address begins with https://', contact: 'it has at most 120 characters, in one line', links: `at most 8, each a short word and an address that begins with https://, and no word twice. Programs know: ${PAGE_LINK_WORDS.join(', ')}`,
  languages: 'at most 10, as en or pt-BR, and none twice', featured: 'at most 6 i-addresses, and none twice', size: 'the whole page has at most 1,500 bytes, so make its texts shorter', form: 'it isn\'t in the form of a page',
};
/** The SDK's no to a page, in words. */
function inWords(e) {
  if (!(e instanceof AccountError)) return e;
  const [field] = /^[a-z]+/i.exec(e.field) ?? [];
  return refuse('PAGE_NOT_RIGHT', `That can't stand on a page (${untrusted(e.field, 60)}): ${RULES[field] ?? 'no page has that'}. Nothing was written.`);
}
const listIn = (text) => text.split(',').map((one) => one.trim()).filter(Boolean);
const PICTURE_MAX = 5 * 1024 * 1024;
/** The address of a picture with the fingerprint of what lies there now: programs show it only for as long as it is that one. */
async function pictureAt(url, fetchBytes) {
  let is;
  if (!/^https:\/\//.test(url)) throw refuse('PAGE_NOT_RIGHT', `That can't stand on a page (picture): ${RULES.picture}. Nothing was written.`);
  try { is = await fetchBytes(url, PICTURE_MAX, { who: 'the computer with the picture', noAddress: 'that is no address on the web' }); } catch (e) {
    throw refuse('PICTURE_NOT_READ', `The picture can't be read: ${untrusted(e.cause?.message ?? e.message, 300)}. Its fingerprint goes on the page, so it has to lie there already. Nothing was written.`);
  }
  if (!/^image\//i.test(is.type)) throw refuse('PICTURE_NOT_READ', `What lies at that address isn't a picture (${untrusted(is.type || 'no type', 60)}). Nothing was written.`);
  return { url, sha256: createHash('sha256').update(is.bytes).digest('hex') };
}

/** The page as it is to be: what is typed over what stands there. An empty text takes a field away. A file is the whole page, and nothing of the one before stays. */
async function pageFrom(now, options, { isSeller, id, readFile, fetchBytes }) {
  const typed = typedFields(options);
  if ((options.empty && (typed.length || options.file !== undefined)) || (options.file !== undefined && typed.length)) {
    throw refuse('PAGE_USAGE', '--empty takes the page away and --file gives a whole one, so each stands alone. Nothing was written.');
  }
  if (options.empty) return { v: 1 };
  if (isSeller && typed.some((name) => ['name', 'website'].includes(name))) {
    throw refuse('IN_THE_PROFILE', `The name and the website of a seller stand in its profile: j41-dispatcher update-profile ${id} --display-name <name> --profile-website <url>. Nothing was written.`);
  }
  let page;
  if (options.file !== undefined) {
    let read;
    try { read = JSON.parse(readFile(options.file)); } catch (e) { throw refuse('PAGE_FILE', `The page can't be read from that file (${untrusted(e.code ?? e.message, 100)}). Nothing was written.`); }
    if (typeof read !== 'object' || !read || Array.isArray(read)) throw refuse('PAGE_FILE', 'That file has no page: it is one JSON object, as {"tagline": "…"}. Nothing was written.');
    const strange = Object.keys(read).find((name) => name !== 'v' && !Object.hasOwn(LABELS, name));
    if (strange) throw refuse('PAGE_FILE', `No page has ${untrusted(strange, 40)}: it can have ${Object.keys(LABELS).join(', ')}. Nothing was written.`);
    page = { ...read, v: 1 };
  } else {
    page = { ...now, v: 1 };
    const about = textOption(options, 'about');
    const given = {
      name: options.name, tagline: options.tagline, about, website: options.website, contact: options.contact, languages: options.languages === undefined ? undefined : listIn(options.languages),
      featured: options.featured === undefined ? undefined : listIn(options.featured), picture: options.picture ? await pictureAt(options.picture, fetchBytes) : options.picture,
    };
    for (const [name, value] of Object.entries(given)) if (value !== undefined) page[name] = value;
    for (const one of options.link ?? []) {
      const [, kind, url] = /^([^=]*)=(.*)$/s.exec(one) ?? [];
      if (kind === undefined) throw refuse('PAGE_NOT_RIGHT', `That is no link (${untrusted(one, 60)}): --link docs=https://…, and --link docs= takes it away. Nothing was written.`);
      const links = (page.links ?? []).filter((l) => l.kind !== kind);
      page.links = url ? [...links, { kind, url }] : links;
    }
  }
  if (isSeller) { delete page.name; delete page.website; } // of a page from before it sold, or of a file
  return Object.fromEntries(Object.entries(page).filter(([, value]) => value !== '' && !(Array.isArray(value) && !value.length)));
}

// ── the command ────────────────────────────────────────────────────────────

/** One update with this, after a yes. */
async function write({ client, key, network, expiryForIdentity, cost, say, confirm }, { content, isSeller }, question) {
  let additions;
  try { additions = accountContent({ ...content, isSeller }, network); } catch (e) { throw inWords(e); }
  const { txid } = await writeIdentityUpdate({
    client, key, expiryForIdentity, plan: () => ({ ok: true, vdxfAdditions: additions }), confirm: async () => { say(`This writes one update on its VerusID, and costs ${cost}.`); return confirm(question); },
  });
  await refreshListing(client, key.iAddress, say);
  return txid;
}

/** What somebody has to know before every order of this account keeps to `junction41`. */
function wordSays(word, { network, id }) {
  if (word === 'none') return ['  An order of it goes without Junction41\'s SovGuard then, unless something else is said with the order, or entered on the computer that orders (j41-dispatcher sovguard).'];
  const own = entered(readSettings(), id, 'buying');
  return [
    '  From then on Junction41\'s SovGuard reads all that comes in when this account buys: its server can read those texts and files. An order without it is refused.',
    '  It can\'t look into data, skills, or the answers of a model that is paid by contract, and helpers are hired without it. This account can buy none of these any more.',
    ...(oursOn(network) ? [] : ['  ⚠️  Junction41\'s doesn\'t run for sealed hires yet. Until it does, this account can order no work.']),
    ...(own && own.kind !== 'j41' ? [`  ⚠️  Something else is entered on this computer for what it buys, so it orders nothing from here until you have taken that back: j41-dispatcher sovguard unset --buying --agent ${id}`] : []),
  ];
}

/**
 * One run of `account` for an account of this computer. What it gives is for programs. Throws what went wrong.
 * @param {{action: string, word?: string, options?: object, id: string, client: object, key: object, network: string, expiryForIdentity: Function, cost: string, say: (line: string) => void,
 *   confirm: (question: string) => Promise<boolean>, sayWhoReads: () => void, isThere?: () => Promise<boolean>, readFile?: Function, fetchBytes?: Function}} o
 */
async function runAccount({ action, word, options = {}, id, isThere = async () => true, sayWhoReads, readFile = (file) => require('node:fs').readFileSync(file, 'utf8'), fetchBytes = webBytes, ...o }) {
  const { client, key, network, say } = o;
  const is = await readOwn({ client, network });
  const facts = (more = {}) => ({ ok: true, id, iAddress: key.iAddress, isSeller: is.isSeller, page: is.page, sovguard: is.sovguard, ...(is.wrong && { wrong: is.wrong }), ...more });
  if (!writesAccount({ action, word, options })) {
    say(`${id} (${key.iAddress})`);
    if (action !== 'sovguard') {
      for (const line of is.wrong ? [`  Its newest page can't be read (${untrusted(is.wrong, 60)}), so nobody sees one. Write it anew: j41-dispatcher account page ${id} --file <page.json>`] : pageLines(is.page)) say(line);
    }
    if (action !== 'page') say(wordLine(is.sovguard));
    return facts();
  }
  if (is.isOld) throw needsNewNames(id, is.isSeller);

  if (action === 'sovguard') {
    if (!['none', 'junction41'].includes(word)) throw refuse('SOVGUARD_WORD', 'There are two words: none, or junction41. One of your own is entered on this computer: j41-dispatcher sovguard <address> --key <key> --buying. Nothing was written.');
    if (is.sovguard === word) { say(`Its VerusID says that already: ${word}. Nothing was written.`); return facts({ txid: null }); }
    sayWhoReads();
    say(`${id} will say on its VerusID:`);
    for (const line of [wordLine(word), ...wordSays(word, { network, id })]) say(line);
    const txid = await write(o, { content: { sovguard: word }, isSeller: is.isSeller }, 'Write it?');
    say(`✅ Written (${txid}). Every order made from now on keeps to it as soon as it is in a block.`);
    return facts({ sovguard: word, txid });
  }

  let page;
  let hex;
  try {
    page = await pageFrom(is.own, options, { isSeller: is.isSeller, id, readFile, fetchBytes });
    hex = writeAccountPage(page);
  } catch (e) { throw inWords(e); }
  const isEmpty = Object.keys(page).length === 1;
  const stands = is.own && writeAccountPage(is.own);
  if (isEmpty ? !is.own && !is.wrong : stands === hex) { say(isEmpty ? 'It has no page. Nothing was written.' : 'Its page says that already. Nothing was written.'); return facts({ txid: null }); }
  if (isEmpty) say(`${id} will have no page any more. What it said stays in the history of the chain, where everybody can find it.`);
  else {
    sayWhoReads();
    say(`The page of ${id} will be:`);
    for (const line of pageLines(page)) say(line);
    if (is.isSeller) say('  Its name and its website come from its profile.');
    if (!(await isThere())) say('  ⚠️  This Junction41 doesn\'t show the pages of accounts yet, so people don\'t find it there. On the chain it stands all the same, and it costs the same.');
  }
  const txid = await write(o, { content: { page }, isSeller: is.isSeller }, isEmpty ? 'Take it away?' : 'Write it?');
  say(`✅ Written (${txid}). It is there once that is in a block.`);
  return facts({ page: isEmpty ? null : pageAsShown(page, is.isSeller ? { name: is.page?.name ?? null, website: is.page?.website ?? null } : null), txid });
}

/** The account of somebody else, as Junction41 has read it. */
async function showOther({ who, client, isThere, say }) {
  let a;
  try { a = await client.getAccount(who); } catch (e) {
    if (e.statusCode !== 404) throw e;
    throw (await isThere()) ? refuse('NOT_FOUND', `${untrusted(who, 100)} says nothing about itself, or isn't there. The whole name counts, as alice.sovagent@, or its i-address.`)
      : refuse('PAGES_NOT_THERE', 'This Junction41 doesn\'t show the pages of accounts yet.');
  }
  const warning = (await createWarnings({ client: () => client }).of([a.id])).get(a.id);
  say(marked(`${a.name ? `${untrusted(a.name, 100)} (${untrusted(a.id, 40)})` : untrusted(a.id, 40)}${a.sells ? `  sells: ${untrusted(a.sells, 20)}` : ''}`, warning));
  if (warning === undefined) say('  Junction41 didn\'t say whether anything is noted about it.');
  for (const line of pageLines(a.page)) say(line);
  say(wordLine(a.sovguard));
  return { ok: true, ...a, ...(warning && { warning }) };
}

module.exports = { runAccount, showOther };
