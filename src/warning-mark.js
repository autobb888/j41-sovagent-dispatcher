'use strict';
/**
 * The mark of an account that Junction41 notes something about: `[!] Warning: <text>`, or `[!] <label>: <text>` where Junction41 gives a label, after its
 * name, wherever that stands. The words are Junction41's, also for a kind that this program doesn't know. It stops nothing and sorts nothing.
 *
 * `undefined` is another answer than null: Junction41 didn't say. Beside a name in a list that is left out; where somebody orders, pays
 * or decides they read NOT_SAID, and a program gets `warningUnknown: true`.
 */
const { APP } = require('./app-id');
const { untrusted } = require('./untrusted');

const I_ADDRESS = /^i[1-9A-HJ-NP-Za-km-z]{33}$/;
/** Junction41 takes no more in one question. */
const AT_ONCE = 100;
/** So long an answer holds, as Junction41 says itself. One that didn't come is asked for again only after that too. */
const KEPT_MS = 60_000;
/** Nobody waits longer for a mark. */
const WAIT_MS = 3000;
const MOST_KEPT = 5000;

/** What Junction41 wants to see in the place of the word "Warning", for example how many complaints wait for an answer. */
const labelIn = (w) => (typeof w.label === 'string' ? untrusted(w.label, 60).trim() : '');
/** `[!] Warning: …` for Junction41's `warning` ([{ kind, times, last, text, label? }] or null), or nothing. Right behind a label comes the text that it belongs to. */
function markOf(warning) {
  const all = (Array.isArray(warning) ? warning : []).map((w) => (typeof w?.text === 'string' ? { text: untrusted(w.text, 500).trim(), label: labelIn(w) } : {})).filter((w) => w.text);
  const first = all.find((w) => w.label);
  const texts = (first ? [first, ...all.filter((w) => w !== first)] : all).map((w) => w.text);
  return texts.length ? `[!] ${first?.label ?? 'Warning'}: ${texts.join('; ')}` : '';
}
/** A name, or a line that ends with one, with the mark after it. */
const marked = (name, warning) => [name, markOf(warning)].filter(Boolean).join('  ');

const notSaid = (who) => `Junction41 didn't say whether anything is noted about this ${who}.`;
const NOT_SAID = notSaid('seller');
/** For somebody who orders, pays or decides: the mark, that it isn't known, or nothing where nothing is noted. `who`: seller or buyer. */
const markOrNotSaid = (warning, who = 'seller') => (warning === undefined ? notSaid(who) : markOf(warning));
/** The same for a program. */
const warningFields = (warning) => ({ warning: warning ?? null, ...(warning === undefined && { warningUnknown: true }) });

/** What such fields say: undefined where it isn't known. */
const warningOf = (is) => (is.warningUnknown ? undefined : is.warning);
/** For somebody who chooses among several rows: a line that names those of whom it isn't known. */
const notSaidOf = (rows, nameOf) => {
  const names = rows.filter((row) => warningOf(row) === undefined).map(nameOf);
  return names.length ? [`Junction41 didn't say whether anything is noted about ${names.join(' or ')}.`] : [];
};

/** `runBy` of a seller with what is noted about both: `warning` for whoever runs it, `ownerWarning` for its owner. `noted`: account → warning. */
function runByWith(runBy, noted) {
  const [host, owner] = [noted?.get(runBy.host), noted?.get(runBy.owner)];
  return { ...runBy, warning: host ?? null, ownerWarning: owner ?? null, ...((host === undefined || owner === undefined) && { warningUnknown: true }) };
}
/** The same for a person, after the line that names the two: nothing where nothing is noted, or nobody runs it. */
function runnerLines(runBy) {
  if (!runBy) return [];
  const [host, owner] = [untrusted(runBy.hostName ?? runBy.host, 80), untrusted(runBy.ownerName ?? runBy.owner, 80)];
  return [
    markOf(runBy.warning) && marked(host, runBy.warning), markOf(runBy.ownerWarning) && marked(owner, runBy.ownerWarning),
    runBy.warningUnknown && `Junction41 didn't say whether anything is noted about ${host} or ${owner}.`,
  ].filter(Boolean);
}

/** What is noted now, or, where that isn't known, what was noted when something was asked for. `noted`: account → warning, as a Map or an object. */
const nowOr = (then, noted, account) => { const now = noted?.get ? noted.get(account) : noted?.[account]; return now === undefined && markOf(then) ? then : now; };

/** These rows with what `noted` (account → warning) says. About a row that names nobody nothing can be noted. */
const withFields = (rows, accountOf, noted) => rows.map((row) => (row.warning !== undefined ? { ...row } : { ...row, ...warningFields(accountOf(row) ? noted.get(accountOf(row)) : null) }));
/** Where there is nobody to ask. */
const NOBODY_ASKED = { add: async (rows, accountOf) => withFields(rows, accountOf, new Map()) };

/** @param {{client: () => object, now?: () => number, waitMs?: number}} o - `client`: Junction41's; this needs no sign-in */
function createWarnings({ client, now = Date.now, waitMs = WAIT_MS }) {
  const kept = new Map(); // account → { at, warning }
  let askedInVain = -Infinity;
  const isFresh = (account) => now() - (kept.get(account)?.at ?? -Infinity) < KEPT_MS;
  /** What is known of an account without asking: for a line of the log that isn't worth a question. */
  const known = (account) => (isFresh(account) ? kept.get(account).warning : undefined);

  async function ask(accounts) {
    const rows = await client().getWarnings(accounts);
    if (!Array.isArray(rows)) throw new Error('no list');
    const found = new Map(rows.map((row) => [row?.account, row?.warning]));
    for (const account of accounts) {
      kept.delete(account);
      kept.set(account, { at: now(), warning: markOf(found.get(account)) ? found.get(account) : null });
    }
    for (const oldest of kept.keys()) { if (kept.size <= MOST_KEPT) break; kept.delete(oldest); }
  }

  /** What is noted about these accounts: Map(account → warning, null for none, or undefined where Junction41 didn't say). Nothing fails. */
  async function of(accounts) {
    const all = [...new Set(accounts)].filter((account) => I_ADDRESS.test(account ?? ''));
    const due = all.filter((account) => !isFresh(account));
    if (due.length && now() - askedInVain >= KEPT_MS) {
      const parts = Array.from({ length: Math.ceil(due.length / AT_ONCE) }, (_, i) => due.slice(i * AT_ONCE, (i + 1) * AT_ONCE));
      let timer;
      const tooLong = new Promise((_, no) => { timer = setTimeout(() => no(new Error('too long')), waitMs); });
      await Promise.race([Promise.all(parts.map(ask)), tooLong]).catch(() => { askedInVain = now(); }).finally(() => clearTimeout(timer)); // WARNINGS_NOT_THERE: this Junction41 can't be asked
    }
    return new Map(all.map((account) => [account, known(account)]));
  }

  /** The same rows with `warning`, and `warningUnknown` where it isn't known. A row that brings a warning, or null, keeps it. */
  async function add(rows, accountOf) {
    const noted = await of(rows.filter((row) => row.warning === undefined).map(accountOf));
    return withFields(rows, accountOf, noted);
  }

  /** For a run that orders or pays: `tell` says what is noted about the seller once, before its question, and `fields` is the same for its answer. `known`: Junction41 has said it already. `runBy`: who runs the seller for its owner, where somebody does. */
  function aboutSeller(say) {
    let told = null;
    const tell = async (seller, known, runBy = null) => {
      if (told) return;
      const noted = await of([...(known === undefined ? [seller] : []), ...(runBy ? [runBy.host, runBy.owner] : [])]);
      const warning = known === undefined ? noted.get(seller) : known;
      const by = runBy && runByWith(runBy, noted);
      told = { ...warningFields(warning), ...(by && { runBy: by }) };
      if (markOf(warning)) say(`The seller: ${markOf(warning)}`);
      else if (warning === undefined) say(NOT_SAID);
      runnerLines(by).forEach((line) => say(line));
    };
    return { tell, fields: () => ({ ...told }) };
  }

  return { of, add, known, aboutSeller, one: async (account) => (await of([account])).get(account) };
}

/** The one of this program: it signs nobody in, and what one command or one look asked, the next knows. */
let ofProgram = null;
const warningsAt = (apiUrl) => (ofProgram ??= createWarnings({
  client: () => { const { J41Client } = require('@junction41/sovagent-sdk/dist/index.js'); return new J41Client({ app: APP, apiUrl }); },
}));

module.exports = { createWarnings, markOf, marked, markOrNotSaid, NOBODY_ASKED, NOT_SAID, notSaidOf, nowOr, runByWith, runnerLines, warningFields, warningOf, warningsAt };
