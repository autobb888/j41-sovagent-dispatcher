'use strict';
/**
 * A folder with a skill goes on sale. It goes the data seller's own way: the package is a file in the sovagent's folder, an entry in
 * its agent-config.json names it, and `datasets publish` makes the edition, the catalog and the hash on the chain (datasets-cli.js).
 *
 *   <agentDir>/skills/<id>/<its fingerprint>.zip
 *
 * The number of an edition is found here: the same package that says the same stays what it is, and any other gets the next number.
 */
const fs = require('node:fs');
const path = require('node:path');
const { DATASET_ID_RE, RESERVED_DATASET_IDS } = require('../data-setup');
const { publishedEditions } = require('../dataset-editions');
const { readAgentConfig, writeAgentConfig } = require('../agent-config-file');
const { makeFolder, replace } = require('../disk-files');
const { networkCurrency } = require('../wallet');
const { buildLocalCatalog, runDatasetsPublish } = require('../datasets-cli');
const { SKILL_MD, NO_NEEDS, checkNeeds, factsHash, packFolder } = require('./package');

const NEED_KEYS = Object.keys(NO_NEEDS);
const refusal = (code, message) => ({ ok: false, code, message: `${message} Nothing was published.` });
const inWords = (list) => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`);

/** What a person gave with this command, over what the settings have from the last time. The price is one of the two, or neither is new. */
function wholeEntry(before, given, { id, coin }) {
  if (given.free && given.price !== undefined) return refusal('SKILL_PRICE', 'A skill has a price or is free, one of the two.');
  const needs = { ...before?.needs, ...given.needs };
  const missing = NEED_KEYS.filter((key) => needs[key] === undefined);
  if (missing.length > 0) {
    return refusal('SKILL_NEEDS', `Say what the skill needs, also where that is nothing: ${inWords(missing.map((key) => `--${key}`))}, each a list with commas, or none.`);
  }
  const said = checkNeeds(needs);
  if (!said.ok) return refusal('SKILL_NEEDS', `--${said.field}: ${said.message}`);
  const licence = given.licence ?? before?.licence;
  if (!licence) return refusal('SKILL_LICENCE', 'Say what a buyer may do with it: --licence <words>, for example MIT.');
  const title = given.title ?? before?.title;
  if (!title) return refusal('SKILL_TITLE', 'Give it a name that people read: --title <words>.');
  let price;
  if (given.free) price = { free: true };
  else if (given.price !== undefined) price = { whole_price: { currency: given.currency ?? before?.whole_price?.currency ?? coin, amount: String(given.price) } };
  else if (before?.free || before?.whole_price) price = before.free ? { free: true } : { whole_price: before.whole_price };
  else return refusal('SKILL_PRICE', 'Say what it costs: --price <amount>, or --free.');
  return { ok: true, entry: {
    id, kind: 'package', title, description: given.description ?? before?.description ?? '', ...price, format: given.format ?? before?.format ?? SKILL_MD, licence, needs: said.needs,
  } };
}

/** What is there beyond the seller's lists, in the words that a buyer reads. */
const foundInWords = (pack) => [...pack.found.map((f) => f.message), ...(pack.isMoreFound ? ['And more than can be shown.'] : [])];

function editionFor(entry, pack, last) {
  if (!last) return 1;
  const isSame = last.kind === 'package' && last.sha256 === pack.sha256 && last.factsSha256 === factsHash(entry);
  return isSame ? last.number : last.number + 1;
}

/** Only the package that the settings name stays. The editions have copies of their own. */
function removeOthers(dir, keep) {
  for (const name of fs.readdirSync(dir)) if (name.endsWith('.zip') && name !== keep) fs.rmSync(path.join(dir, name), { force: true });
}

/**
 * Packs the folder, writes the entry and publishes. With `isPreview` nothing goes on sale and the settings stay as they are.
 * @param {object} o - as runDatasetsPublish, and:
 * @param {string} o.folder
 * @param {{id?: string, title?: string, description?: string, price?: string, currency?: string, free?: boolean, licence?: string, format?: string,
 *   needs?: object, asIs?: boolean, edition?: number}} o.given - `asIs`: the seller means it, although the files show more than they say
 * @returns {Promise<object>} what runDatasetsPublish gives, and {id, edition, isNew, entry, pack}; or {ok: false, code, message}
 */
async function runSkillPublish({ folder, given, isPreview = false, now = () => new Date(), ...options }) {
  const { agentDir, key } = options;
  const id = given.id ?? path.basename(path.resolve(folder));
  if (!DATASET_ID_RE.test(id) || RESERVED_DATASET_IDS.has(id)) {
    return refusal('SKILL_ID', `"${id}" can't be the id of a skill: 1 to 48 of a-z, 0-9 and -. Give it one with --id.`);
  }
  let config;
  try { config = readAgentConfig(agentDir) ?? {}; } catch (e) { return refusal('DATASETS_CONFIG', e.message); }
  const list = Array.isArray(config.datasets) ? config.datasets : [];
  const before = list.find((d) => d?.id === id);
  const whole = wholeEntry(before, given, { id, coin: networkCurrency(key.network) });
  if (!whole.ok) return whole;
  const { entry } = whole;

  const pack = packFolder(folder, entry);
  if (!pack.ok) return { ...pack, message: `${pack.message} Nothing was published.` };
  if (entry.format === SKILL_MD && pack.isMoreOrders) {
    return refusal('SKILL_ORDERS', 'More lines in it act by themselves than a person is asked about one by one, so nobody could add it.');
  }
  const found = foundInWords(pack);
  if (found.length > 0 && !given.asIs) {
    return refusal('SKILL_NEEDS_MORE', `Your buyers would read this about it:\n${found.map((line) => `  ${line}`).join('\n')}\n`
      + `Add it to ${inWords([...new Set(pack.found.map((f) => `--${f.need}`))])}, or publish it as it is with --as-is.`);
  }
  let edition;
  try { edition = given.edition ?? editionFor(entry, pack, publishedEditions(agentDir).get(id)); } catch (e) {
    return refusal('DATASETS_NOT_READ', `What was published before can't be read (${e.message}).`);
  }
  const name = `${pack.sha256}.zip`;
  const dir = path.join(agentDir, 'skills', id);
  makeFolder(dir);
  replace(path.join(dir, name), pack.zip);
  const next = { ...entry, edition, file: path.join('skills', id, name) };
  const agentConfig = { ...config, datasets: before ? list.map((d) => (d === before ? next : d)) : [...list, next] };
  const about = { id, edition, isNew: !before, entry: next, pack };

  if (isPreview) return { ...await buildLocalCatalog({ agentDir, agentConfig, forPublish: true, now, say: options.say }), isPreview, ...about };
  writeAgentConfig(agentDir, agentConfig);
  const is = await runDatasetsPublish({ ...options, now });
  if (is.ok) removeOthers(dir, name);
  return { ...is, ...about };
}

module.exports = { NEED_KEYS, runSkillPublish, foundInWords };
