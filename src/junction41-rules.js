'use strict';
/**
 * Junction41's rules, as far as this program needs them: src/rules/, a copy of two files that the SDK has under rules/ (SOURCE.json has their
 * fingerprints). `defaults.json` says what holds where a seller says nothing, by edition, and Junction41's own numbers. `door.json` has the
 * words and numbers of the local door and of the chat on a website. Neither is changed here: in the SDK's folder,
 * `node scripts/export-rules.mjs <src/rules of this one> defaults.json door.json`.
 */
const defaults = require('./rules/defaults.json');
const door = require('./rules/door.json');

const edition = defaults.editions.find((e) => e.id === defaults.inForce);
/** What holds where a listing says nothing: hours, times and nulls, by name. */
const silent = { ...edition.terms, ...edition.other };
/** The same in the first edition, for hires of an older Junction41. */
const firstRules = { ...defaults.editions[0].terms, ...defaults.editions[0].other };
const MS = { minutes: 60_000, hours: 3600_000, days: 24 * 3600_000, seconds: 1000 };
const of = (table, name) => {
  if (!table[name]) throw new Error(`Junction41's rules have no number ${name}`);
  return table[name];
};

/** One of Junction41's own numbers. */
const junction41Number = (name) => of(defaults.junction41, name).value;
/** One number of the local door. */
const doorNumber = (name) => of(door.numbers, name).value;
/** The same as milliseconds, for a time. */
const doorTime = (name) => doorNumber(name) * MS[of(door.numbers, name).unit];
/** How long a text of the door's calls can be, in characters: `text`, `message`, `sealedMessage`, `sendBack`, `dispute`, `review`. */
const lengthOf = (name) => of(defaults.junction41, door.lengths[name]).value;
/** What holds for the door where config.toml says nothing under `[door]`. */
const doorSetting = (name) => of(door.settings, name).value;
/** The longest time that a seller can take for a refund, in hours. */
const lastRefundHours = of(defaults.junction41, 'refund-longest').value;
/** What Junction41 asks of a payment: its fee in percent, and by all that a buyer pays how many blocks it waits for. */
const paymentRules = Object.fromEntries([['fee', 'fee'], ['atOnceBelow', 'at-once-below'], ['oneBlockUpTo', 'one-block-up-to'], ['blocksAbove', 'blocks-above'], ['blocksData', 'blocks-data']]
  .map(([name, rule]) => [name, of(defaults.junction41, rule).value]));
/** How long texts are kept after the end, in milliseconds. */
const keptFor = () => { const { value, unit } = of(defaults.junction41, door.kept); return value * MS[unit]; };

/** Hours for a person, as the SDK says them: `1 hour`, `72 hours`, `7 days`. */
const hoursInWords = (hours) => (hours > 72 && hours % 24 === 0 ? `${hours / 24} days` : `${hours} hour${hours === 1 ? '' : 's'}`);
const timesInWords = (n) => (n === 1 ? 'once' : `${n} times`);

let sentences;
/** What Junction41 says to people for one of its codes, or null. The list is the SDK's own (rules/api.json, `codes`): read when it is first needed. An older SDK doesn't have it. */
function sentenceOfCode(code) {
  if (!sentences) try { sentences = require('@junction41/sovagent-sdk/rules/api.json').codes ?? {}; } catch { sentences = {}; }
  return Object.hasOwn(sentences, String(code)) ? sentences[code] : null;
}
/** The same with the code after it, `… or try again later (OWNER_STOPPED)`, or only the code where there is no sentence. */
const codeInWords = (code) => { const said = sentenceOfCode(code); return said ? `${said.replace(/\.$/, '')} (${code})` : code; };

module.exports = { door, editionId: edition.id, silent, firstRules, junction41Number, doorNumber, doorTime, doorSetting, lengthOf, keptFor, lastRefundHours, paymentRules, hoursInWords, timesInWords, sentenceOfCode, codeInWords };
