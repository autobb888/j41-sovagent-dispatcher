'use strict';
/**
 * `j41-dispatcher offer list|show|set|retire`: what a sovagent sells, one offer for each listing (src/offers.js), and what its seller promises.
 * One update writes one offer, and no other is touched. Before the question the seller reads what a buyer will read, in the same words.
 */
const { lengthWords, offerMinutes, termsLines, termsOf } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { LANGUAGE } = require('@junction41/sovagent-sdk/dist/offers/form.js');
const helpers = require('./helpers/offer');
const { printableText } = require('./hire');
const { networkOf } = require('./key-names');
const { silent } = require('./junction41-rules');
const { amountText, coinOf, entryAdditions, goneIn, hasMoved, hexOf, idFor, kindOf, offerKey, offersOf, withoutGone } = require('./offers');
const { notReadYet, refreshListing, writeIdentityUpdate } = require('./onchain-listing');
const { kindByName } = require('./listing-kind');
const newForm = require('./new-form');
const { sayWhoReads } = require('./who-can-read');
const otherSide = require('./sealed-hires/other-side');
const { readSettings } = require('./sealed-hires/sovguard-choice');

/** Is it entered on this computer that no buyer is taken who has Junction41's SovGuard? */
const refusesOurs = () => readSettings().otherSide === otherSide.WORD;

const refuse = (message, code = 'OFFER_REFUSED') => Object.assign(new Error(message), { code, exitCode: 1 });
const between = (from, to) => ({ words: `${from} to ${to}`, read: (typed) => (/^\d{1,13}$/.test(typed) && Number(typed) >= from && Number(typed) <= to ? Number(typed) : null) });
const amount = { words: 'an amount with a point and at most 8 decimals', read: (typed) => (/^\d{1,7}(\.\d{1,8})?$/.test(typed) ? amountText(typed) : null) };
const languages = {
  words: 'at most 20 languages as in en,de,pt-BR',
  read: (typed) => { const all = [...new Set(typed.split(',').map(languageOf))]; return all.length <= 20 && all.every(Boolean) ? all : null; },
};
/** `pt-br` as it is written: `pt-BR`. Null for what is none. */
function languageOf(typed) {
  const [first, ...rest] = typed.trim().split('-');
  const name = [first, ...rest.map((part) => (part.length === 4 ? part[0].toUpperCase() + part.slice(1) : part.toUpperCase()))].join('-');
  return LANGUAGE(name, 'speaks') === null ? name : null;
}
const oneOf = (...words) => ({ words: words.join(' or '), read: (typed) => (words.includes(typed) ? typed : null) });
/** The promises that have an option of their own: how commander names it, and what it takes. */
const PROMISES = {
  refundPercent: { flag: '--refund-percent', about: 'what comes back if the buyer is right or nothing is delivered, in percent', ...between(0, 100) },
  refundHours: { flag: '--refund-hours', about: 'how long a refund takes', ...between(72, 168) },
  complainHours: { flag: '--complain-hours', about: 'how long after a delivery a buyer can complain', ...between(24, 168) },
  rework: { flag: '--rework', about: 'how often a buyer can send the work back without paying more', ...between(0, 10) },
  away: { flag: '--away', about: 'what comes back for time that you were away', ...oneOf('nothing') },
  stopped: { flag: '--stopped', about: 'what comes back when a pack ends halfway', ...oneOf('nothing', 'unused') },
  redoHours: { flag: '--redo-hours', about: 'data and skills: how long a second try takes when what was sent fails its check', ...between(1, 72) },
  pause: { flag: '--pause', about: 'work: you can pause a hire (j41-dispatcher pause), for so many minutes at most; a buyer can\'t. Not said: you can\'t either', ...between(1, 10080) },
  pauseTimes: { flag: '--pause-times', about: 'how often one hire can be paused', ...between(1, 10) },
  pauseFee: { flag: '--pause-fee', about: 'what it costs a buyer to go on after a pause, in the chain\'s own coin', ...amount },
  tokens: { flag: '--tokens', about: 'work: for how many tokens the price is. Your program keeps to it, and more costs the same for each', ...between(1, 1e12) },
  speaks: { flag: '--speaks', about: 'work: which languages it speaks with a buyer', ...languages },
};
/** What `set` takes besides a whole offer. */
const OPTIONS = { ...PROMISES, ...Object.fromEntries(Object.entries(helpers.FLAGS).map(([name, { flag, about }]) => [name, { flag, about, words: helpers.TAKES }])) };
/** Typed in place of a promise: it goes, and Junction41's rule holds again. */
const RULE = 'rule';

/** The promises in these options, or a refusal that says what each takes. null: that one goes. `calledAs`: how whoever wrote them calls one. */
function promisesIn(options, calledAs = (name) => PROMISES[name].flag) {
  const said = {};
  for (const [name, { words, read }] of Object.entries(PROMISES)) {
    if (options[name] === undefined) continue;
    const typed = String(options[name]).trim().toLowerCase();
    said[name] = typed === RULE ? null : read(typed);
    if (said[name] === null && typed !== RULE) throw refuse(`${calledAs(name)} takes ${words}, or "${RULE}" for what Junction41's rules say.`);
  }
  return said;
}

/** The promises that stand in the block of a listing of work. */
const IN_WORK = ['tokens', 'speaks'];

/** The offer with another word on pauses. How long and how often are the seller's to say, both of them: there is no number of ours. */
function withPause(offer, { pause, pauseTimes, pauseFee }, kind) {
  const typed = Object.entries({ minutes: pause, times: pauseTimes, fee: pauseFee }).filter(([, v]) => v !== undefined);
  if (!typed.length) return offer;
  const { pause: was, ...terms } = offer.terms;
  if (pause === null) return { ...offer, terms };
  if (kind === 'compute') throw refuse('A computer can\'t be paused from this program: its machine would go on, and the buyer would lose the time. So its listing can\'t promise it.');
  if (kind !== 'agent') throw refuse(`A listing of the kind ${kind} has no pause.`);
  const next = Object.fromEntries(Object.entries({ ...was, ...Object.fromEntries(typed) }).filter(([, v]) => v !== null));
  if (next.minutes === undefined || next.times === undefined) throw refuse(`A pause needs both: ${PROMISES.pause.flag}, for how many minutes at most, and ${PROMISES.pauseTimes.flag}, how often in one hire.`);
  return { ...offer, terms: { ...terms, pause: next } };
}

/** The offer with these promises in place of its own. What a listing of its kind doesn't have is refused by its option. */
function withPromises(offer, said) {
  const kind = kindOf(offer);
  const isCatalog = kind === 'data' || kind === 'skill';
  const has = { refundPercent: true, refundHours: true, complainHours: !isCatalog && kind !== 'compute', rework: !isCatalog, away: true, stopped: true, redoHours: isCatalog };
  const next = withPause({ ...offer, terms: { ...offer.terms } }, said, kind);
  for (const [name, value] of Object.entries(said)) {
    if (IN_WORK.includes(name)) {
      if (kind !== 'agent') { if (value === null) continue; throw refuse(`${PROMISES[name].flag} is only for a listing of work, and this one is of the kind ${kind}.`); }
      const { [name]: _was, ...agent } = next.agent;
      next.agent = value === null ? agent : { ...agent, [name]: value };
    }
    if (!Object.hasOwn(has, name)) continue;
    if (!has[name] && value !== null) throw refuse(`${PROMISES[name].flag} isn't for a listing of the kind ${kind}: ${name === 'complainHours' && kind === 'compute' ? 'a buyer can complain as long as the rented time runs' : 'it has no such promise'}.`);
    if (value === null) delete next.terms[name]; else next.terms[name] = value;
    if (name === 'redoHours' && next.data) { // data says it at its old place too, and writeOffer fills that in
      const { redo, ...data } = next.data;
      const { hours: _hours, ...rest } = redo ?? {};
      next.data = Object.keys(rest).length ? { ...data, redo: rest } : data;
    }
  }
  if (!Object.keys(next.terms).length) delete next.terms;
  return next;
}

/** All offers of a seller who has moved. Anybody else is told what to do first. */
function offersNow(identityData) {
  if (!hasMoved(identityData)) throw refuse('Its listings aren\'t offers yet, so it can\'t promise anything in them. Move them first: j41-dispatcher keys move <sovagent>', 'NOT_MOVED');
  return offersOf(identityData);
}

function offerNamed(all, id) {
  const found = all.find((o) => o.id === id) ?? all.find((o) => o.offer?.name === id);
  if (!found) throw refuse(`It has no offer ${JSON.stringify(id)}.${all.length ? ` There are: ${all.map((o) => o.id).join(', ')}` : ''}`, 'OFFER_NOT_FOUND');
  return found;
}

/**
 * The offer to write for `set`: { was, offer }. `file`: a whole offer, in place of what stands there, or a new one. `said`: promises, put on top, and
 * `sums` for helpers (helpers/offer.js).
 * The `id` is made from the name where there is none.
 */
function planSet(identityData, { id, file, said, sums }) {
  const all = offersNow(identityData);
  const withAll = (offer) => helpers.withSums(withPromises(offer, said), sums, kindOf(offer));
  if (!file) {
    if (!id) throw refuse('Say which offer: j41-dispatcher offer list <sovagent> shows them.');
    const was = offerNamed(all, id);
    if (!was.offer) throw refuse(`The offer ${was.id} can't be read (at ${was.field}), so nobody can order it. Write it anew, whole: --file <offer.json>`);
    if (was.offer.status === 'retired') throw refuse(`${was.id} has ended, and that is for good. A new one needs another id.`);
    return { was, offer: withAll(withoutGone(was.offer)) };
  }
  if (typeof file !== 'object' || file === null || Array.isArray(file)) throw refuse('The file has to hold one offer, as a JSON object.');
  if (id && file.id !== undefined && file.id !== id) throw refuse(`The file has the offer ${JSON.stringify(file.id)}, and you named ${id}.`);
  const named = id ?? file.id;
  const was = named === undefined ? undefined : all.find((o) => o.id === named);
  if (was?.offer?.status === 'retired') throw refuse(`${was.id} has ended, and that is for good. A new one needs another id.`);
  const offer = { v: 1, status: 'active', ...file, id: named ?? idFor(file.name ?? '', all.map((o) => o.id)) };
  if (was?.offer && kindOf(offer) !== kindOf(was.offer)) throw refuse(`${was.id} is of the kind ${kindOf(was.offer)}, and stays one. What is of another kind needs another id.`);
  return { was, offer: withAll(offer) };
}

/** The offer that ends for good. */
function planRetire(identityData, id) {
  const was = offerNamed(offersNow(identityData), id);
  if (!was.offer) throw refuse(`The offer ${was.id} can't be read (at ${was.field}), so nobody can order it anyway. Write it anew first: offer set <sovagent> ${was.id} --file <offer.json>`);
  if (was.offer.status === 'retired') throw refuse(`${was.id} has ended already.`);
  return { was, offer: { ...was.offer, status: 'retired' } };
}

/** What an update writes for a plan: one offer, or nothing where it stands there like that already. Throws what is wrong with it in words. */
function additionsOf(identityData, { was, offer }) {
  const hex = hexOf(offer);
  return !was || hex !== was.hex ? { [offerKey(identityData)]: [hex] } : null;
}

// ── a listing that other commands make ─────────────────────────────────────

const isOnChain = (e) => e?.statusCode === 409 && e.code === 'OFFER_ON_CHAIN';

/** Writes what is different in one listing of a seller who has moved. Gives { txid }, null where nothing is. `says`: what goes along of the rest (new-form.js: saying). */
async function writeEntry(client, key, entry, was, says = {}) {
  const { expiryForIdentity } = require('./broker-executors');
  const plan = (identityData) => {
    const vdxfAdditions = { ...(Object.keys(says).length && newForm.saying(identityData, says)), ...entryAdditions(entry, identityData, was) };
    return { ok: true, vdxfAdditions: Object.keys(vdxfAdditions).length ? vdxfAdditions : null };
  };
  const { txid } = await writeIdentityUpdate({ client, key, plan, expiryForIdentity });
  if (txid) await refreshListing(client, key.iAddress);
  return { txid };
}
/** A listing as the API takes it, as an entry. */
const entryOfBody = ({ price, currency, ...body }) => ({ ...body, ...(price !== undefined && { pricing: [{ currency, amount: amountText(price) }] }) });

/**
 * Registers a listing at Junction41, or writes it as an offer where the seller has moved: { result } or { txid }. Junction41 says which. A name below one of the
 * five parents has offers from the start, and `program`, where it answers, goes into the same update: a model, data and a skill are closed without it. Then
 * `isWhole` says that nothing is left to write.
 */
async function registerListing(agent, key, service, { program } = {}) {
  if (kindByName(agent.identityName)) {
    return { ...await writeEntry(agent.client || agent._client, key, { ...entryOfBody(service), status: 'active' }, undefined, program ? { program } : {}), isWhole: true };
  }
  try { return { result: await agent.registerService(service) }; } catch (e) {
    if (!isOnChain(e)) throw e;
    return writeEntry(agent.client || agent._client, key, { ...entryOfBody(service), status: 'active' });
  }
}

/** Changes a listing (`row`, as Junction41 has it) the same way. With another name it is still the same offer, and keeps its id. */
async function changeListing(client, key, row, body) {
  try { return { result: await client.updateService(row.id, body) }; } catch (e) {
    if (!isOnChain(e)) throw e;
    return writeEntry(client, key, entryOfBody({ currency: row.currency, name: row.name, ...body }), row.name);
  }
}

// ── what a person reads ────────────────────────────────────────────────────

/** What it costs, as `1.5 VRSCTEST for 1 hour`. */
function priceWords(offer) {
  const kind = kindOf(offer);
  if (kind === 'data' || kind === 'skill') return 'priced in its catalog';
  const price = (offer.price ?? []).map((p) => `${p.amount} ${p.currency}`).join(' or ');
  if (kind === 'model') return `paid by use, in ${offer.model.currency}${price ? `, at least ${price} in advance` : ''}`;
  const minutes = offerMinutes(offer) ?? (kind === 'agent' ? silent.minutes : null);
  return `${price}${minutes ? ` for ${lengthWords(minutes)}` : ''}`;
}

/** What a buyer reads of it. `coin`: the name of the chain's own coin. */
const buyerLines = (offer, coin) => termsLines(termsOf(offer, silent), { coin });
const isNothingBack = (offer) => termsOf(offer, silent).givesNothingBack;

/** One line for each offer. */
function listLines(identityData) {
  const all = offersNow(identityData);
  if (!all.length) return ['It has no offers.'];
  const width = Math.max(...all.map((o) => o.id.length));
  return all.map((o) => {
    if (!o.offer) return `${o.id.padEnd(width)}  can't be read (at ${o.field}), so nobody can order it`;
    const { offer } = o;
    const state = offer.status === 'active' ? '' : offer.status === 'retired' ? '  ENDED' : '  paused';
    return `${o.id.padEnd(width)}  ${printableText(offer.name, 100)}  ${priceWords(offer)}${state}${isNothingBack(offer) ? '  no money back' : ''}`;
  });
}

/** Everything about one, for its seller. */
function showLines(offer, coin) {
  return [`${printableText(offer.name, 100)} (${offer.id}, ${offer.status}): ${priceWords(offer)}`, 'What a buyer reads before they order:', ...buyerLines(offer, coin).map((line) => `  ${line}`)];
}

/** What `set` shows before it asks. */
function setLines({ was, offer }, { coin, wallet }) {
  return [
    was?.offer ? 'The offer as it will be:' : 'A new offer:', ...showLines(offer, coin), ...helpers.sumsLines({ was, offer }, { coin, wallet }),
    ...(was?.offer && goneIn(was.offer).length ? [`No offer says ${goneIn(was.offer).join(' or ')} any more, so that goes.`] : []),
    'Hires that are open keep the terms that they were ordered with.',
  ];
}

// ── the command ────────────────────────────────────────────────────────────

/**
 * One run of `offer`. `cost` is what a write costs, in words; `ended(name)` makes this computer forget a listing; `owed(names)` gives the lines
 * about packs of it that run; `wallet`: who pays its helpers, or null. Throws what went wrong.
 */
async function runOffer({ action, id, options = {}, sovagent, client, key, expiryForIdentity, cost, say, readFile, confirm, ended, owed = () => [], wallet = null }) {
  if (action !== 'set') {
    const [flag] = [...(options.file !== undefined ? ['--file'] : []), ...Object.entries(OPTIONS).filter(([name]) => options[name] !== undefined).map(([, o]) => o.flag)];
    if (flag) throw refuse(`Only \`offer set\` takes ${flag}.`);
  }
  const [said, sums] = [promisesIn(options), helpers.sumsIn(options)];
  if (action === 'list' || action === 'show') {
    const raw = await client.getIdentityRaw();
    const identityData = raw?.data ?? raw;
    if (action === 'list') return listLines(identityData).forEach((line) => say(line));
    const { id: found, hex, offer, field } = offerNamed(offersNow(identityData), id);
    if (!offer) throw refuse(`The offer ${found} can't be read (at ${field}), so nobody can order it. What stands there: ${printableText(Buffer.from(hex, 'hex').toString('utf8'), 5000)}`);
    showLines(offer, coinOf(networkOf(identityData.identity))).forEach((line) => say(line));
    if (!helpers.isReadable(offer)) say(`What it says of helpers ${helpers.UNREADABLE}`);
    return say(`\nThe whole offer, as --file takes it:\n${JSON.stringify(offer, null, 2)}`);
  }
  let file;
  if (options.file !== undefined) {
    try { file = JSON.parse(readFile(options.file)); } catch (e) { throw refuse(`${options.file} can't be read as an offer (${e.message}).`); }
  } else if (action === 'set' && !Object.keys(said).length && sums === undefined) {
    throw refuse(`Say what to change: ${Object.values(OPTIONS).map((p) => p.flag).join(', ')}, or --file for the whole offer. A price: j41-dispatcher service-price.`);
  }
  let planned;
  let coin;
  const plan = (identityData) => {
    coin = coinOf(networkOf(identityData.identity));
    planned = action === 'retire' ? planRetire(identityData, id) : planSet(identityData, { id, file, said, sums });
    if (action === 'set') {
      if (refusesOurs()) planned.offer = otherSide.worded(planned.offer, true); // as it is written: other-side.js
      helpers.needsWallet(planned, { sovagent, wallet });
    }
    return { ok: true, vdxfAdditions: additionsOf(identityData, planned) };
  };
  const { written, txid } = await writeIdentityUpdate({
    client, key, expiryForIdentity, plan,
    async confirm() {
      const { offer } = planned;
      (action === 'retire' ? [`${printableText(offer.name, 100)} (${offer.id}) ends for good: nobody can order it any more, and nothing else can have its id. Hires that are open go on.`] : setLines(planned, { coin, wallet })).forEach((line) => say(line));
      if (action === 'retire') owed([offer.name, offer.id]).forEach((line) => say(line));
      else sayWhoReads('offer set', options, { say });
      say(`This writes one update on its VerusID, and costs ${cost}.`);
      const question = action === 'retire' ? `End ${offer.id}?` : isNothingBack(offer) ? 'You give no money back, whatever happens, and a buyer reads that first. Write it?' : 'Write it?';
      if (options.yes || await confirm(question)) return true;
      throw refuse('Nothing was written.', 'NOT_CONFIRMED');
    },
  });
  if (!written) return say(`✅ ${planned.offer.id} stands there like that already, nothing written.`);
  if (action === 'retire') ended(planned.offer.name);
  const { refreshed } = await refreshListing(client, key.iAddress);
  say(`✅ ${planned.offer.id} ${action === 'retire' ? 'has ended' : 'is written'} (${txid}).${refreshed ? ' Junction41 shows it once that is in a block.' : ` ${notReadYet()}`}`);
  return undefined;
}

module.exports = { OPTIONS, buyerLines, changeListing, priceWords, promisesIn, registerListing, runOffer, withPromises };
