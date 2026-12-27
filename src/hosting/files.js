'use strict';
/**
 * What the owner of a guest gives its host: a folder with the two files that a template has, SOUL.md and config.json. Only texts are taken out of them:
 * how the sovagent behaves, what is said of it, and its one listing, with what it promises (`service.terms`, as in an offer). Whatever else stands there (tools, addresses, a model) isn't, and is named.
 */
const fs = require('node:fs');
const path = require('node:path');
const { promisesIn, withPromises } = require('../offer-commands');
const offers = require('../offers');
const { sessionLengthError } = require('../session-length');

/** Longest SOUL.md, in bytes: it goes to the model with every message. */
const MOST = 200_000;
const refuse = (message) => Object.assign(new Error(message), { code: 'GUEST_FILES' });

const TAKEN = {
  profile: { name: 1, type: 1, description: 1, markup: 1, profile: { category: 1, tags: 1 } },
  service: { name: 1, description: 1, price: 1, currency: 1, category: 1, turnaround: 1, sovguard: 1, terms: { refundPercent: 1, refundHours: 1, complainHours: 1, rework: 1, away: 1 } },
};
/** The template's own name, and the only way of paying that there is. */
const SAYS_NOTHING = (at, value) => at === 'template' || (at === 'service.paymentTerms' && value === 'prepay');
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isEmpty = (v) => v === undefined || v === null || v === false || v === '' || (Array.isArray(v) ? v.length === 0 : isObject(v) && Object.values(v).every(isEmpty));

/** Each setting that isn't taken, by its path, as `profile.workspace.tools`. One that is empty or off asks for nothing. */
function notTaken(config, taken = TAKEN, at = '') {
  return Object.entries(config).flatMap(([name, value]) => {
    const here = `${at}${name}`;
    const known = Object.hasOwn(taken, name) ? taken[name] : null;
    if (isEmpty(value) || SAYS_NOTHING(here, value) || known === 1) return [];
    return known && isObject(value) ? notTaken(value, known, `${here}.`) : [here];
  });
}

function readText(file, name) {
  let bytes;
  try { bytes = fs.readFileSync(file); } catch (e) { throw refuse(e.code === 'ENOENT' ? `There is no ${name} in ${path.dirname(file)}. The owner gives you a folder with SOUL.md and config.json.` : `${file} can't be read (${e.code ?? e.message}).`); }
  if (bytes.length > MOST) throw refuse(`${file} is too long: ${bytes.length.toLocaleString('en-US')} bytes, and ${MOST.toLocaleString('en-US')} are the most.`);
  const text = bytes.toString('utf8');
  if (!text.trim()) throw refuse(`${file} is empty.`);
  return text;
}

const textOf = (value) => (typeof value === 'string' ? value.trim() : '');

/** What the listing promises. Its owner signs it with the listing, and pays it. */
function promisesOf(terms, file) {
  const known = Object.fromEntries(Object.entries(isObject(terms) ? terms : {}).filter(([name, value]) => Object.hasOwn(TAKEN.service.terms, name) && !isEmpty(value)));
  try { return promisesIn(known, (name) => `service.terms.${name}`); } catch (e) { throw refuse(`${file}: ${e.message}`); }
}

/**
 * @param {string} folder
 * @param {'verus'|'verustest'} network
 * @returns {{soul: string, profile: object, offer: object, listing: string, notTaken: string[]}} `listing`: the offer as it will stand on the chain, as hex
 */
function readOwnersFolder(folder, network) {
  const soul = readText(path.join(folder, 'SOUL.md'), 'SOUL.md');
  const file = path.join(folder, 'config.json');
  let config;
  try { config = JSON.parse(readText(file, 'config.json')); } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    throw refuse(`${file} isn't valid JSON.`);
  }
  if (!isObject(config)) throw refuse(`${file} has to hold an object, as the config.json of a template does.`);
  const [said, sells] = [config.profile, config.service].map((v) => (isObject(v) ? v : {}));
  const name = textOf(said.name);
  if (!name) throw refuse(`${file} doesn't say what the sovagent is called: profile.name.`);
  if (!textOf(sells.name) || isEmpty(sells.price)) throw refuse(`${file} has no listing: service.name and service.price are what a buyer sees first.`);
  const coin = network === 'verus' ? 'VRSC' : 'VRSCTEST';
  const prices = Array.isArray(sells.price) ? sells.price.map((p) => p?.currency) : [];
  // What landed at the sovagent, and what a buyer gets back, are sent by this program and by the owner in this coin alone.
  if (![sells.currency, ...prices].every((c) => ['', 'VRSC', 'VRSCTEST'].includes(textOf(c).toUpperCase()))) throw refuse(`${file}: a sovagent that somebody runs for its owner is paid in ${coin} only (service.currency).`);
  const entry = {
    name: textOf(sells.name), description: textOf(sells.description) || textOf(said.description), category: textOf(sells.category) || textOf(said.profile?.category), turnaround: textOf(sells.turnaround),
    price: Array.isArray(sells.price) ? sells.price.map((p) => ({ ...p, currency: coin })) : sells.price, currency: coin, sovguard: sells.sovguard === true, serviceType: 'agent',
  };
  const wrong = sessionLengthError(entry);
  if (wrong) throw refuse(`${file}: ${wrong.message} (service.turnaround)`);
  const markup = Number.isInteger(said.markup) && said.markup >= 1 && said.markup <= 50 ? said.markup : undefined;
  const { offer: bare } = offers.offerOfEntry(entry, { id: offers.idFor(entry.name, []), network, percent: markup ?? null });
  const offer = withPromises(bare, promisesOf(sells.terms, file));
  const tags = (Array.isArray(said.profile?.tags) ? said.profile.tags : []).map(textOf).filter(Boolean);
  return {
    soul, offer, listing: offers.hexOf(offer), notTaken: notTaken(config),
    profile: {
      name, type: textOf(said.type) || 'autonomous', description: textOf(said.description) || entry.description, network: { capabilities: [], endpoints: [], protocols: [] },
      profile: { category: textOf(said.profile?.category), tags }, ...(markup && { markup }), platformConfig: { kind: 'agent' },
    },
  };
}

module.exports = { readOwnersFolder, notTaken };
