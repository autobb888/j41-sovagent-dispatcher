'use strict';
/**
 * The listings of a sovagent that has moved to offers (`j41-dispatcher keys move`). Each stands in a value of its own under
 * `listing.offer`, and of each `id` the newest counts, however many updates ago it was written. So an update sends only the offers that it
 * changes, and Junction41 says which ones count (`content` in GET /v1/me/identity/raw).
 *
 * The rest of this program knows a listing as an entry of `agent.services`. Here an offer is read as one, and what was changed in the entry
 * goes back into the offer as it stood: with everything in it that this version doesn't know.
 */
const { keyAddress, kindOfParent } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { NEW_WORDS, OFFER_KINDS, addUp, newWord, offerHash, offerMinutes, readOffer, sinceNow, writeOffer } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { canonicalize } = require('json-canonicalize');
const { wrongSum } = require('./helpers/offer');
const { REPLACED, hasMoved, networkOf, sellsByParent, valuesOf } = require('./key-names');
const { formatRentalPeriod, periodMinFromTurnaround } = require('./rental-period');
const { currencies } = require('./rules/defaults.json');
const { sessionMinutesFromTurnaround } = require('./session-length');

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isSame = (a, b) => (a === undefined || b === undefined ? a === b : canonicalize(a) === canonicalize(b));
/** `isUnsold`: nobody can buy it as it is, so it needn't stand on the chain. */
const refuse = (message, code = 'OFFER_REFUSED', more = {}) => Object.assign(new Error(message), { code, ...more });
const WHAT = { agent: 'work', compute: 'time on a computer', data: 'data', model: 'the use of a model', skill: 'skills' };
const kindOf = (offer) => OFFER_KINDS.find((kind) => Object.hasOwn(offer, kind));
const oldWord = (field, now) => Object.keys(NEW_WORDS[field]).find((old) => NEW_WORDS[field][old] === now);

/** Why nothing of this seller counts, or null. Junction41 says `update_open` too where their block is there and they have no offer yet: that is no fault. */
const whyOpen = ({ since, block, refused }) => (refused === 'update_open' && since > 0 && since <= block ? null : refused ?? null);

/** Below one of the five parents a seller who has written nothing yet: no offer counts, and nobody has to say so. */
const hasNotBegun = ({ content, identity }) => !content && Boolean(sellsByParent(identity)) && !valuesOf(identity, 'listing.since');

/** Every offer that counts, as { id, hex, offer, field, block }. `offer` is null for one that nobody can read, and `field` says where. */
function offersOf({ content, identity }) {
  if (hasNotBegun({ content, identity })) return [];
  if (!Array.isArray(content?.values)) throw refuse('Junction41 didn\'t say which offers of this sovagent count, so nothing is written. Try again.', 'OFFERS_UNREAD');
  if (whyOpen(content)) {
    throw refuse(content.refused === 'history_too_long'
      ? 'Its VerusID has had too many updates since it moved, so Junction41 doesn\'t add them up any more. Write them anew: j41-dispatcher keys move <sovagent>'
      : sellsByParent(identity) ? 'What it wrote last isn\'t in a block that Junction41 has read, so nobody can say yet which of its offers count. Try again in a few minutes.'
        : 'Its move to offers isn\'t finished, so it can\'t be hired. Finish it: j41-dispatcher keys move <sovagent>', 'MOVE_OPEN');
  }
  return content.values.filter((v) => v.key === 'listing.offer').map(({ item, value, block, closed }) => {
    const read = closed ? { ok: false, field: closed } : readOffer(value);
    return read.ok ? { id: item, hex: value, offer: read.offer, block } : { id: item, hex: value, offer: null, field: read.field, block };
  });
}

/**
 * `content` as Junction41 gives it, out of the values themselves, oldest first: for what this program reads from a chain by itself. `closed` is the
 * field for which the earlier values close an offer that can be read by itself. `parent`: that of the name. Below one of the five parents an offer of
 * another kind than its own is closed.
 */
function contentOf({ since, block, parent, network }, values) {
  const isOpen = since === null || since > block;
  const { offers } = isOpen ? { offers: [] } : addUp(values, undefined, kindOfParent(parent, network));
  return { since: since ?? 0, block, refused: offers.length ? null : 'update_open', values: offers.map((o) => ({ key: 'listing.offer', item: o.id, value: o.hex, ...(o.field && { closed: o.field }) })) };
}

/** The same out of an identity's updates, [{ height, identity }] with the oldest first; undefined for one who hasn't moved. */
function contentIn(updates, network) {
  const under = (from, name) => updates.filter((u) => u.height >= from).flatMap((u) => valuesOf(u.identity, name, network) ?? []);
  const since = sinceNow(under(0, 'listing.since'));
  const { height: block, identity } = updates.at(-1) ?? {};
  return since === undefined ? undefined : contentOf({ since, block, parent: identity.parent, network: networkOf(identity, network) }, under(since ?? Infinity, 'listing.offer'));
}

/** The offer with that id, open or not, as { entry, hex, termsHash, offer }, or null. `termsHash` is what a buyer signs: that of its bytes on the chain. */
function offerNamed(identityData, id) {
  const { offer, hex } = offersOf(identityData).find((o) => o.id === id) ?? {};
  return offer ? { offer, hex, termsHash: offerHash(hex), entry: entryOf(offer) } : null;
}

// ── reading one as an entry ────────────────────────────────────────────────

/** A length as an entry says it. */
const lengthOf = (minutes) => (minutes === null ? undefined : formatRentalPeriod(minutes));

/** One offer as an entry of `agent.services`, with `offerId` beside it. What an entry has no word for isn't in it. */
function entryOf(offer) {
  const kind = kindOf(offer);
  const entry = {
    offerId: offer.id, name: offer.name, description: offer.text, category: offer.category, serviceType: oldWord('serviceType', kind === 'skill' ? 'data' : kind), status: oldWord('status', offer.status),
    pricing: offer.price?.map(({ currency, amount }) => ({ currency, amount })), currency: offer.model?.currency,
    turnaround: lengthOf(offer.data?.turnaround ? offer.data.turnaround * 60 : offerMinutes(offer)), sovguard: offer.sovguard === 'junction41', catalog: (offer.data ?? offer.skill)?.catalog,
    modelPricing: offer.model?.models.map((m) => ({ model: m.model, inputTokenRate: m.in, outputTokenRate: m.out })), rateLimits: offer.model?.limits,
    packs: offer.packs, contractTerms: offer.contract, machine: offer.compute?.machine, buyerSovguard: offer.buyerSovguard,
  };
  return JSON.parse(JSON.stringify(entry));
}

/** The listings of a seller who has moved, as entries. One that is retired is over, and one that can't be read is no listing. */
const entriesOf = (identityData) => offersOf(identityData).filter((o) => o.offer && o.offer.status !== 'retired').map((o) => entryOf(o.offer));

// ── writing one ────────────────────────────────────────────────────────────

/** A number as an offer has it: text, without an exponent. */
function amountText(raw, decimals = 8) {
  if (typeof raw !== 'number') return String(raw ?? '').trim();
  return Number.isFinite(raw) ? raw.toFixed(decimals).replace(/\.?0+$/, '') : '';
}

/** A currency by its name: an offer never has the address. */
const currencyName = (currency) => currencies.find((c) => c.address === currency)?.name ?? currency;

/** The prices of an entry, each currency once. Two different ones in one currency are nobody's price. */
function pricesOf(entry) {
  const list = (Array.isArray(entry.pricing) ? entry.pricing : []).filter(isObject);
  const all = (list.length ? list : [entry].filter((e) => e.price !== undefined)).map((e) => ({ currency: currencyName(e.currency), amount: amountText(e.price !== undefined ? e.price : e.amount) }));
  const prices = [];
  for (const price of all) {
    const same = prices.find((p) => String(p.currency).toLowerCase() === String(price.currency).toLowerCase());
    if (same && Number(same.amount) !== Number(price.amount)) throw refuse(`it has two prices in ${price.currency}, ${same.amount} and ${price.amount}. Give it one`);
    if (!same) prices.push(price);
  }
  return prices;
}

const modelsOf = (list) => (Array.isArray(list) ? list : []).filter(isObject).map((m) => ({ model: m.model, in: amountText(m.inputTokenRate, 12), out: amountText(m.outputTokenRate, 12) }));

/** Prices as they are now in the ones that stood there: what else is written beside an amount stays. */
const withPrices = (stood, now) => now.map((p) => ({ ...(stood ?? []).find((s) => s.currency.toLowerCase() === p.currency.toLowerCase()), ...p }));

function setLength(offer, kind, turnaround) {
  if (kind === 'model' || kind === 'skill') return; // these have none
  const minutes = kind === 'compute' ? periodMinFromTurnaround(turnaround) : sessionMinutesFromTurnaround(turnaround);
  const block = { ...offer[kind] };
  if (kind === 'data') {
    if (minutes === null) delete block.turnaround; else block.turnaround = Math.min(168, Math.ceil(minutes / 60));
  } else if (minutes === null && kind === 'agent') delete block.length; // Junction41's rule: an hour
  else if (minutes === null) throw refuse('it doesn\'t say how long one payment holds the computer. Give it a time, such as "4 hours"');
  else block.length = `${minutes}m`;
  offer[kind] = block;
}

function setCatalog(offer, kind, catalog) {
  if (kind !== 'data' && kind !== 'skill') return;
  if (!catalog) throw refuse('it has no catalog, so nobody could buy from it. Publish its data first: j41-dispatcher datasets publish <sovagent>', 'OFFER_REFUSED', { isUnsold: true });
  offer[kind] = { ...offer[kind], catalog };
}

const setModel = (offer, kind, change) => { if (kind === 'model') offer.model = { ...offer.model, ...change }; };
const put = (offer, field, value) => { if (value === undefined || value === null) delete offer[field]; else offer[field] = value; };

/** What each field of an entry is in an offer. */
const FIELDS = {
  name: (o, v) => put(o, 'name', v),
  description: (o, v) => put(o, 'text', v || undefined),
  category: (o, v) => put(o, 'category', v || undefined),
  status: (o, v) => {
    const word = newWord('status', String(v ?? 'active').trim().toLowerCase() || 'active');
    if (!word) throw refuse(`its status is ${JSON.stringify(v)}, and a listing is active or inactive`);
    o.status = word;
  },
  pricing: (o, _v, kind, entry) => {
    const prices = withPrices(o.price, pricesOf(entry));
    if (kind === 'data' || kind === 'skill') {
      if (prices.some((p) => Number(p.amount) !== 0)) throw refuse('what is sold out of a catalog has its prices there. Change them in the dataset, and publish it');
      return;
    }
    // A model without a price costs the least of any hire. Nothing is no price for it.
    put(o, 'price', kind === 'model' && prices.every((p) => Number(p.amount) === 0) ? undefined : prices);
  },
  turnaround: (o, v, kind) => setLength(o, kind, v),
  sovguard: (o, v) => { o.sovguard = v === true || v === 'true' ? 'junction41' : 'none'; },
  catalog: (o, v, kind) => setCatalog(o, kind, v),
  modelPricing: (o, v, kind) => {
    if (kind !== 'model') return;
    const models = modelsOf(v);
    if (!models.length) throw refuse('it doesn\'t say what a token of its model costs, so nobody could be charged. Set it up again: j41-dispatcher api-setup <sovagent>', 'OFFER_REFUSED', { isUnsold: true });
    setModel(o, kind, { models });
  },
  rateLimits: (o, v, kind) => { setModel(o, kind, { limits: v }); if (o.model && !v) delete o.model.limits; },
  packs: (o, v) => put(o, 'packs', v),
  buyerSovguard: (o, v) => put(o, 'buyerSovguard', v),
  /** Of a computer: what it is. Only an offer says it. */
  machine: (o, v, kind) => { if (kind === 'compute') { o.compute = { ...o.compute, machine: v }; if (!v) delete o.compute.machine; } },
};
/** These say something also where an entry leaves them out. */
const ALWAYS = new Set(['status', 'pricing', 'sovguard', 'catalog', 'turnaround', 'modelPricing']);
/** Fields of an entry that nobody keeps to, or that say what another field says. The address of a seller's own model is nobody's business. */
const LEFT_OUT = new Set(['offerId', 'serviceType', 'price', 'currency', 'acceptedCurrencies', 'amount', 'endpointUrl', 'privateMode', 'paymentTerms', 'costBreakdown', 'idleTimeout', 'pauseTTL', 'reactivationFee', 'resolutionWindow', 'refundPolicy', 'hosting', 'contractTerms']);
/** Those of them that a seller should hear of when they go. */
const SAID = new Set(['hosting', 'contractTerms', 'privateMode', 'paymentTerms', 'costBreakdown', 'idleTimeout', 'pauseTTL', 'reactivationFee', 'resolutionWindow', 'refundPolicy']);
/** What an offer means by a word. An entry that has one of these meant something else: a promise is only what the seller writes as one. */
const OFFER_WORDS = new Set(['v', 'id', 'text', 'terms', 'contract', ...OFFER_KINDS]);

const characters = (text) => [...String(text ?? '')].length;
/** What is wrong with an offer, for its seller. */
function wrongAt(field, offer) {
  if (field.startsWith('agent.helpers')) return wrongSum(field);
  if (field === 'terms.away' && offer.terms?.away === 'time') return `it promises money back for time that you were away, and no offer says that any more. Take it out: j41-dispatcher offer set <sovagent> ${offer.id} --away nothing`;
  if (GONE.includes(field)) return `no offer says ${field} any more. Take it out`;
  const [top] = field.split(/[.[]/);
  const words = {
    size: 'it is too long for one value on the chain (5,000 bytes)',
    name: 'its name has to have 3 to 100 characters, and none that can\'t be seen',
    text: characters(offer.text) > 1000 ? `its description has ${characters(offer.text).toLocaleString('en-US')} characters, and an offer holds 1,000. Shorten it` : 'its description has characters that can\'t be seen',
    category: 'its category has more than 50 characters',
    price: /currency/.test(field) ? 'the currency of its price is none that Junction41 knows by name' : 'its price isn\'t right',
    terms: `what it promises isn't right at ${field.slice(6)}`,
    packs: `its packs aren't right at ${field}`,
    model: 'a model needs its names and what a token of each costs, in one currency',
    kind: 'it is of a kind that nobody knows',
  };
  return words[top] ?? `${field} isn't right`;
}

/** Words that offers had and no offer gets any more, since nobody keeps to them. One that is written again goes on without them. */
const GONE = ['hosting', 'contract', 'terms.judge'];
function withoutGone(offer) {
  const { hosting: _hosting, contract: _contract, ...rest } = offer;
  if (!isObject(rest.terms) || !Object.hasOwn(rest.terms, 'judge')) return rest;
  const { judge: _judge, ...terms } = rest.terms;
  if (Object.keys(terms).length) return { ...rest, terms };
  delete rest.terms;
  return rest;
}
/** Which of them this offer has. */
const goneIn = (offer) => GONE.filter((at) => at.split('.').reduce((v, name) => v?.[name], offer) !== undefined);

/** The value to write. Throws what is wrong in words. */
function hexOf(offer) {
  try { return writeOffer(offer); } catch (e) {
    if (e?.name !== 'OfferError') throw e;
    throw refuse(`"${offer.name}" can't be written as an offer: ${wrongAt(e.field, offer)}. Nothing was written.`, 'OFFER_REFUSED', { field: e.field });
  }
}

/** Runs `work` on this entry; what goes wrong names it. */
function named(name, work) {
  try { return work(); } catch (e) {
    if (e?.code !== 'OFFER_REFUSED' || e.field !== undefined) throw e;
    throw refuse(`"${name}" can't be written as an offer: ${e.message}. Nothing was written.`, e.code, { field: null, isUnsold: Boolean(e.isUnsold) });
  }
}

/**
 * An entry of before as an offer: { offer, left }. Everything in it goes along, also what this version doesn't know. `left` names what
 * doesn't: nobody keeps to it. No promise is made for the seller. `percent`: what they take on top for more time.
 */
function offerOfEntry(entry, { id, network, percent = null, sells = null }) {
  return named(entry.name, () => {
    const word = newWord('serviceType', entry.serviceType ?? 'agent');
    if (!word) throw refuse('it is of a kind that nobody knows');
    const kind = word === 'data' && sells === 'skill' ? sells : word; // an entry has one word for both, and their catalogs are different ones
    if (sells && kind !== sells) throw refuse(`this name sells ${WHAT[sells]}, and it is ${WHAT[kind]}. Each kind has a name of its own`);
    const unknown = Object.keys(entry).filter((f) => !FIELDS[f] && !LEFT_OUT.has(f));
    const offer = { v: 1, id, name: entry.name, status: 'active', [kind]: kind === 'model' ? { models: [], currency: currencyName(pricesOf(entry)[0]?.currency ?? entry.currency ?? coinOf(network)) } : {} };
    for (const [field, set] of Object.entries(FIELDS)) {
      if (field === 'pricing' && (kind === 'data' || kind === 'skill')) continue; // it never counted beside a catalog
      if (entry[field] !== undefined || ALWAYS.has(field)) set(offer, entry[field], kind, entry);
    }
    if (kind === 'agent' && Number(percent) > 0) offer.agent.extensionPercent = Math.min(50, Math.max(1, Math.floor(Number(percent))));
    for (const field of unknown) if (!OFFER_WORDS.has(field)) offer[field] = entry[field];
    hexOf(offer);
    return { offer, left: [...Object.keys(entry).filter((f) => SAID.has(f)), ...unknown.filter((f) => OFFER_WORDS.has(f))] };
  });
}
const coinOf = (network) => (network === 'verus' ? 'VRSC' : currencies.find((c) => c.isOwnCoin).name);

/** The offer with what is different in its entry now, or the same one where nothing is. */
function changedOffer(offer, now) {
  const was = entryOf(offer);
  const kind = kindOf(offer);
  if (now.serviceType !== undefined && now.serviceType !== was.serviceType) throw refuse('a listing can\'t become one of another kind. Retire it, and write a new one', 'OFFER_REFUSED');
  const next = { ...offer };
  for (const field of new Set([...Object.keys(was), ...Object.keys(now)])) {
    if (isSame(was[field], now[field]) || LEFT_OUT.has(field)) continue;
    if (FIELDS[field]) FIELDS[field](next, now[field], kind, now);
    else if (!OFFER_WORDS.has(field)) put(next, field, now[field]);
  }
  return next;
}

/** An id out of a name, that none of `taken` has. It stays the listing's for good. */
function idFor(name, taken) {
  const plain = String(name).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const cut = (most) => plain.replace(/^-+/, '').slice(0, most).replace(/-+$/, '') || 'listing';
  const used = new Set(taken);
  for (let n = 1; ; n += 1) {
    const end = n === 1 ? '' : `-${n}`;
    const id = cut(32 - end.length) + end;
    if (!used.has(id)) return id;
  }
}

/** The key of offers on the network of this identity. */
const offerKey = (identityData) => keyAddress('listing.offer', networkOf(identityData.identity));

/** What a seller says of all their work, in an offer of it. `words`: { agent, terms } as new-form.js reads them out of a profile. */
const withWords = (offer, words) => (words && offer.agent
  ? { ...offer, agent: { ...offer.agent, ...words.agent }, ...(Object.keys(words.terms ?? {}).length && { terms: { ...offer.terms, ...words.terms } }) } : offer);

/** The offers of this seller as `services` has them now: only those that are different, under their key. Empty where none is. `words`: for each new offer of work. */
function offerAdditions(services, identityData, words = null) {
  const before = offersOf(identityData);
  const percent = percentOf(identityData.identity);
  const taken = before.map((o) => o.id);
  const out = [];
  for (const entry of services) {
    const stood = before.find((o) => o.offer && o.id === entry.offerId);
    if (stood) {
      const next = named(stood.offer.name, () => changedOffer(stood.offer, entry));
      const hex = isSame(next, stood.offer) ? stood.hex : hexOf(withoutGone(next));
      if (hex !== stood.hex) out.push(hex);
      continue;
    }
    const id = idFor(entry.name, taken);
    taken.push(id);
    out.push(hexOf(withWords(offerOfEntry(entry, { id, network: networkOf(identityData.identity), percent, sells: sellsByParent(identityData.identity) }).offer, words)));
  }
  const kept = new Set(services.map((s) => s.offerId));
  for (const o of before) if (o.offer && o.offer.status !== 'retired' && !kept.has(o.id)) out.push(hexOf({ ...o.offer, status: 'retired' }));
  return out.length ? { [offerKey(identityData)]: out } : {};
}

/** The same for one listing, new or changed: `entry` has what is different, and the rest of the offer with that name (`was`) stays. */
function entryAdditions(entry, identityData, was = entry.name) {
  const services = entriesOf(identityData);
  const at = services.findIndex((s) => s.name === was);
  return offerAdditions(at < 0 ? [...services, entry] : services.with(at, { ...services[at], ...entry }), identityData);
}

/** The offers of work of a seller that aren't over. */
const workOffers = (identityData) => offersOf(identityData).filter((o) => o.offer?.agent && o.offer.status !== 'retired').map((o) => o.offer);

/** The offers of work that say something else about it, under their key: `change` has the fields of their `agent` block, and one without a value goes. */
function workAdditions(change, identityData) {
  const out = workOffers(identityData).filter(({ agent }) => Object.entries(change).some(([field, value]) => !isSame(agent[field], value)))
    .map((offer) => hexOf({ ...withoutGone(offer), agent: JSON.parse(JSON.stringify({ ...offer.agent, ...change })) }));
  return out.length ? { [offerKey(identityData)]: out } : {};
}

const percentIn = (percent) => Math.min(50, Math.max(0, Math.floor(Number(percent)) || 0));
/** The offers of work with another percent for more time: it holds by each offer, and `agent.markup` only says it once more. Empty for a seller who hasn't moved. */
const percentAdditions = (percent, identityData) => (hasMoved(identityData) ? workAdditions({ extensionPercent: percentIn(percent) }, identityData) : {});

/** What a seller takes on top for more time, as their profile says it, or null. */
function percentOf(identity) {
  const { valueText } = require('./onchain-listing');
  const said = valuesOf(identity, 'agent.markup');
  const percent = Number(said?.length ? valueText(said.at(-1)) : NaN);
  return percent > 0 ? percent : null;
}

module.exports = { REPLACED, amountText, coinOf, contentIn, contentOf, entriesOf, entryAdditions, entryOf, goneIn, hasMoved, hexOf, idFor, kindOf, offerAdditions, offerKey, offerNamed, offerOfEntry, offersOf, percentAdditions, percentIn, percentOf, whyOpen, workAdditions, workOffers, withoutGone, wrongAt };
