'use strict';
/** One entry of a sealed hire, for the terminal of either side, and as plain data for a program. Its words go nowhere else. */
const { sentenceOf } = require('./errors');
const { CHECKS, HELD, heldSentence } = require('./look-at');
const { entryWords } = require('./plain-words');
const { marked, plain } = require('./show');

/** @param {'buyer'|'seller'} me - whose terminal this is @param {(line: string) => void} out */
function createEntries(me, out) {
  const other = me === 'buyer' ? 'the seller' : 'the buyer';
  const WHO = me === 'buyer' ? { buyer: 'you', seller: other } : { buyer: other, seller: 'your sovagent' };
  const showText = (who, text) => { out(`\n── ${who} ──`); if (text) out(marked(text)); };
  return {
    showText,
    showEntry(e) {
      const who = WHO[e.by] ?? 'Junction41';
      if (e.away) { out(`\n── ${e.no}. ${e.away} ──`); return; }
      if (e.event) { out(`\n── ${e.no}. ${who}: ${plain(e.event).replace(/_/g, ' ')} ──`); return; }
      if (e.code) { out(`\n── ${e.no}. ${who}: ${e.code}: ${HELD.has(e.code) || e.why ? `${heldSentence(e.code, e.why)}.` : sentenceOf({ code: e.code })} ──`); if (e.hash) out(`   Its number: ${e.hash}`); return; }
      const price = e.about?.amount ? `, ${plain(e.about.amount)} ${plain(e.about.currency ?? '')}` : '';
      if (e.flagged) out('\n   SovGuard isn\'t sure about the next one: it may be there to trick you, or whoever reads it for you.');
      if (e.heldFor) out(`\n   Held back, ${e.heldFor.code}: ${heldSentence(e.heldFor.code, e.heldFor.why)}.`);
      if (Object.hasOwn(CHECKS, String(e.check))) out(`\n   About the next one: ${CHECKS[e.check]}.`);
      showText(`${e.no}. ${who}: ${plain(e.kind).replace(/_/g, ' ')}${price}`, e.text ?? '');
      for (const f of e.files ?? []) out(`   file: ${plain(f.name)} (${f.size} bytes)`);
    },
  };
}

/** The same for a program. What opens a file isn't in it. */
const dataOf = ({ no, at, ts, by, kind, event, hash, text, about, files, code, why, flagged, check, heldFor, away }) => ({
  no, at, by: by ?? null,
  ...(event ? { event } : { kind: kind ?? null, hash: hash ?? null, ts: ts ?? null, text: text ?? null, ...(about?.amount ? { amount: about.amount, currency: about.currency, tokens: about.tokens ?? null } : {}) }),
  ...(files?.length ? { files: files.map(({ stored, name, type, size }) => ({ stored, name, type: type ?? null, size })) } : {}),
  ...(code ? { code, ...(why ? { why } : {}) } : {}), ...(flagged ? { flagged: true } : {}), ...(check ? { check } : {}), ...(heldFor ? { heldFor } : {}), ...(away ? { away } : {}),
});

/** All entries behind that place, a page at a time, in the words for a person. `asSent`: with their own, for what is proven or shown to others. */
async function* entriesOf(hire, after = 0, { asSent = false } = {}) {
  for (let at = after, more = true; more;) {
    const page = await hire.history({ after: at, limit: 100 });
    yield* asSent ? page.entries : page.entries.map((e) => entryWords(hire, e));
    more = page.more && page.next > at;
    at = page.next;
  }
}

module.exports = { createEntries, dataOf, entriesOf };
