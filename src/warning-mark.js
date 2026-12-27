'use strict';
/**
 * The mark of an account that Junction41 notes something about: `[!] Warning: <text>`, after its name, wherever that stands. The words are
 * Junction41's, also for a kind that this program doesn't know. It stops nothing and sorts nothing.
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

/** `[!] Warning: …` for Junction41's `warning` ([{ kind, times, last, text }] or null), or nothing. */
function markOf(warning) {
  const texts = (Array.isArray(warning) ? warning : []).map((w) => (typeof w?.text === 'string' ? untrusted(w.text, 500).trim() : '')).filter(Boolean);
  return texts.length ? `[!] Warning: ${texts.join('; ')}` : '';
}
/** A name, or a line that ends with one, with the mark after it. */
const marked = (name, warning) => [name, markOf(warning)].filter(Boolean).join('  ');

/** What was noted when something was asked for, or what is noted now where that is known. `noted`: account → warning, as a Map or an object. */
const nowOr = (then, noted, account) => { const now = noted?.get ? noted.get(account) : noted?.[account]; return now === undefined ? then : now; };

/** @param {{client: () => object, now?: () => number, waitMs?: number}} o - `client`: Junction41's; this needs no sign-in */
function createWarnings({ client, now = Date.now, waitMs = WAIT_MS }) {
  const kept = new Map(); // account → { at, warning }
  let askedInVain = -Infinity;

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

  /** What is noted about these accounts: Map(account → warning, or null for none). One that couldn't be asked about isn't in it, and nothing fails. */
  async function of(accounts) {
    const all = [...new Set(accounts)].filter((account) => I_ADDRESS.test(account ?? ''));
    const isFresh = (account) => now() - (kept.get(account)?.at ?? -Infinity) < KEPT_MS;
    const due = all.filter((account) => !isFresh(account));
    if (due.length && now() - askedInVain >= KEPT_MS) {
      const parts = Array.from({ length: Math.ceil(due.length / AT_ONCE) }, (_, i) => due.slice(i * AT_ONCE, (i + 1) * AT_ONCE));
      let timer;
      const tooLong = new Promise((_, no) => { timer = setTimeout(() => no(new Error('too long')), waitMs); });
      await Promise.race([Promise.all(parts.map(ask)), tooLong]).catch(() => { askedInVain = now(); }).finally(() => clearTimeout(timer)); // WARNINGS_NOT_THERE: this Junction41 can't be asked
    }
    return new Map(all.filter(isFresh).map((account) => [account, kept.get(account).warning]));
  }

  /** The same rows with `warning`. A row that brings one, or null, keeps it. */
  async function add(rows, accountOf) {
    const has = await of(rows.filter((row) => row.warning === undefined).map(accountOf));
    return rows.map((row) => ({ ...row, warning: (row.warning === undefined ? has.get(accountOf(row)) : row.warning) ?? null }));
  }

  return { of, add, one: async (account) => (await of([account])).get(account) ?? null };
}

/** The one of this program: it signs nobody in, and what one command or one look asked, the next knows. */
let ofProgram = null;
const warningsAt = (apiUrl) => (ofProgram ??= createWarnings({
  client: () => { const { J41Client } = require('@junction41/sovagent-sdk/dist/index.js'); return new J41Client({ app: APP, apiUrl }); },
}));

module.exports = { createWarnings, markOf, marked, nowOr, warningsAt };
