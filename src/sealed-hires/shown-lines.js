'use strict';
/**
 * Single lines of a sealed hire that a side shows in its dispute: the messages of either side and the text of the order, each with the
 * proof of who wrote it. From then on Junction41 and the other side can read them. All else in the hire stays closed. Junction41 judges
 * nothing: it says when a line came to it, and passes it on.
 *
 * What was shown is checked here, with this side's own keys of the hire. A line whose proof doesn't hold is never given as anybody's.
 * What the other side wrote goes through SovGuard, as each of their messages does.
 *
 * Does Junction41 leave one out? For each line that is shown there is an event in the hire (`line_shown`), and what was shown from here
 * is written down in the hire's folder, before it goes. Who showed a line, and when, is only Junction41's word. If it hides from one
 * side a line and its event too, that side can't notice it.
 */
const { canShow, verifyShown, verifyShownOrder } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { SHOW_LINE_REFUSALS } = require('@junction41/sovagent-sdk');
const { HireError, codeOf } = require('./errors');
const { fateOf, waitOf } = require('./junction41');
const { askAbout, lookedAt } = require('./look-at');
const { entriesOf } = require('./show-hire');

/** The order's name in the place of a number. */
const ORDER = 'order';
/** So many lines a side shows in one dispute. Junction41 counts them. */
const MOST = 20;

const SAYS = {
  ...SHOW_LINE_REFUSALS,
  LINE_UNKNOWN: 'There is no message with this number in the hire. The numbers: j41-dispatcher dispute show <job>',
  LINE_IS_STEP: 'This is a step of the hire, and no message. Junction41 knows it already',
  LINE_IS_FILES: 'This is a list of files. It holds the keys that open them, so it is never shown. Which file was sent can\'t be proven to Junction41',
  LINE_IS_PRIVATE: 'This is the private note to the seller. It is never shown',
  LINE_UNREAD: 'This message can\'t be read here, so it can\'t be shown',
  LINE_SHOW_UNSURE: 'It isn\'t known whether Junction41 has this line now. Do the same again: a line that is there already counts once',
};
const says = (code, more = {}) => new HireError(code, { sentence: SAYS[code], ...more });

/** What is wrong with what Junction41 gives, in words. `who`: the side it is about. */
const PROBLEMS = {
  SHOWN_FORGED: () => 'Junction41 gives this as a line of this hire, and its proof doesn\'t hold. Nobody can say who wrote it, so it isn\'t shown here and counts for nothing. Tell the other side what you see',
  SHOWN_UNREADABLE: () => 'Junction41 says that it can\'t open this line any more',
  SHOWN_NOT_SENT: () => 'The proof holds, but this isn\'t among the messages that Junction41 gives you of this hire. It was written, and nobody can say that it was ever sent to you',
  SHOWN_UNOPENED: ({ line }) => `The proof holds, but this program couldn't open message ${line} when it came: only now that its writer shows it can you read it`,
  SHOWN_PLACE_DIFFERS: () => 'Junction41 gives this message another number or another time here than in the hire. Don\'t count on either',
  SHOWN_BY_DIFFERS: () => 'Who showed this line isn\'t what this program knows. Either you did it with another one, or Junction41 mixes the two of you up',
  SHOWN_HIDDEN: ({ who, count }) => `Junction41 says that ${who} showed ${count === 1 ? 'one more line' : `${count} more lines`} than it gives you. Ask them which`,
  SHOWN_GONE: ({ line }) => `You showed line ${line} here, and Junction41 doesn't give it any more. Tell the other side, and support`,
  SHOW_UNSURE: ({ line }) => `Showing line ${line} was begun here, and Junction41 doesn't have it. If you still want to show it, do it again`,
};

/**
 * @param {object} o
 * @param {object} o.hire - hire.js
 * @param {object} o.junction41 - the calls (junction41.js)
 * @param {(question: object) => Promise<string|object>} o.lookAt - this side's SovGuard
 */
function createShownLines({ hire, junction41, lookAt, now = Date.now }) {
  const facts = hire.facts();
  const { role } = hire;
  const sideOf = (iAddress) => ({ [facts.from]: 'buyer', [facts.to]: 'seller' }[iAddress] ?? null);
  const keyOf = (hash) => hash ?? ORDER;
  const nameOf = (no) => no ?? ORDER;

  /** Everything in the hire that has a number, as what it is for a dispute. `no`: why it can't be shown. */
  const linesOf = (entries) => [
    { line: ORDER, no: null, hash: null, by: 'buyer', kind: ORDER, at: null, ts: facts.ts, text: hire.orderText(), isShown: false, cant: null },
    ...entries.filter((e) => !e.event).map((e) => ({
      ...e, line: e.no, isShown: false, cant: !e.frame ? 'LINE_UNREAD' : canShow(e.kind) ? null : e.kind === 'file' ? 'LINE_IS_FILES' : 'LINE_IS_PRIVATE',
    })),
  ];

  /** One line that Junction41 gives: whose it is, by its proof alone. */
  function proven({ hash, line, order }) {
    if (hash === null) return { hash: null, by: 'buyer', kind: ORDER, ts: facts.ts, text: verifyShownOrder(hire.line, order).text };
    const { sender: by, kind, ts, text, about, hash: is } = verifyShown(line, hire.sigKeys());
    if (is !== hash) throw new HireError('SHOWN_FORGED', { sentence: 'another message than the one it names' });
    return { hash, by, kind, ts, text, about };
  }

  /** What SovGuard says of it: the same as of the message in the hire, or it is asked now. */
  async function passed(is, there) {
    if (is.by === role || is.kind === ORDER) return {};
    if (there) return there.code ? { code: there.code, why: there.why ?? null } : { ...(there.flagged && { flagged: true }), ...(there.check && { check: there.check }) };
    const { no, isUnsure, check } = await lookedAt(lookAt, askAbout({ ref: hire.ref, jobId: hire.jobId, role, line: facts, guard: hire.guard, kind: hire.kind }, is));
    return no ? { code: no.code, why: no.why } : { ...(isUnsure && { flagged: true }), ...(check && { check }) };
  }

  /** @returns {Promise<{lines: object[], shown: object[], problems: object[]}>} all lines with their numbers; what was shown, checked; and what is wrong */
  async function look() {
    const noted = { ...hire.kept().shown };
    const entries = [];
    for await (const e of entriesOf(hire, 0, { asSent: true })) entries.push(e);
    // The hire comes first: a line that is shown meanwhile is then one too many here, and never one too few.
    const given = await junction41.shownLines(hire.jobId);
    const begun = hire.kept().shown ?? {}; // written down before a line goes, so none of this side's is missing here
    const lines = linesOf(entries);
    const problems = [];
    const shown = [];
    const has = new Set();
    const wrong = (code, about, item = null) => { problems.push({ code, ...about, item, sentence: PROBLEMS[code]({ ...about, who: about.by === role ? 'you' : `the ${about.by}` }) }); };
    for (const g of given) {
      const item = { line: nameOf(g.no), hash: g.hash, shownBy: sideOf(g.shownBy), shownAt: g.shownAt, storedAt: g.storedAt, by: null, kind: null, ts: null, text: null, holds: null };
      if ((g.hash === null ? g.order : g.line) === null) {
        shown.push(item);
        has.add(keyOf(g.hash));
        wrong('SHOWN_UNREADABLE', { line: item.line }, item);
        continue;
      }
      let is = null;
      try { is = proven(g); } catch (e) {
        if (e?.name !== 'SealedHireError' && e?.name !== 'HireError') throw e;
        shown.push(Object.assign(item, { holds: false, code: codeOf(e) }));
        wrong('SHOWN_FORGED', { line: item.line }, item);
        continue;
      }
      if (has.has(keyOf(is.hash))) continue;
      has.add(keyOf(is.hash));
      const there = lines.find((l) => l.hash === is.hash || (l.unopened && l.unopened === is.hash));
      const isOpened = Boolean(there) && !there.unopened;
      const { code = null, why = null, ...more } = await passed(is, is.hash !== null && isOpened ? there : null);
      // A proof says who wrote a line, and not who read it. Where the other side wrote it, this program knows that for itself.
      if (is.by === role && item.shownBy === role) more.isReadUnchecked = true;
      shown.push(Object.assign(item, is, { holds: true, text: code ? null : is.text, ...(code ? { code, why } : {}), ...more }));
      if (there) there.isShown = true;
      if (item.shownBy === role ? !begun[keyOf(is.hash)] : begun[keyOf(is.hash)]?.isMine) wrong('SHOWN_BY_DIFFERS', { line: item.line }, item);
      if (!there) wrong('SHOWN_NOT_SENT', { line: item.line }, item);
      else if (!isOpened && is.by !== role) wrong('SHOWN_UNOPENED', { line: there.no }, item);
      if (there && is.hash !== null && (there.no !== g.no || Date.parse(there.at) !== Date.parse(g.storedAt))) wrong('SHOWN_PLACE_DIFFERS', { line: there.no }, item);
    }
    const arrived = [];
    for (const [key, { no, isThere }] of Object.entries(noted)) {
      if (has.has(key)) { if (!isThere) arrived.push(key); } else wrong(isThere ? 'SHOWN_GONE' : 'SHOW_UNSURE', { line: nameOf(no) });
    }
    if (arrived.length) await hire.change((kept) => { for (const key of arrived) if (kept.shown?.[key]) kept.shown[key].isThere = true; });
    for (const by of ['buyer', 'seller']) {
      const count = entries.filter((e) => e.event === 'line_shown' && e.by === by).length - given.filter((g) => sideOf(g.shownBy) === by).length;
      if (count > 0 && !(by === role && problems.some((p) => p.code === 'SHOWN_GONE'))) wrong('SHOWN_HIDDEN', { by, count });
    }
    return { lines, shown, problems };
  }

  /** The lines with these names, each once and with its text, also where SovGuard holds it back: whoever shows it has to know what it says. */
  async function pick(lines, names) {
    const picked = [];
    for (const name of new Set(names.map((n) => String(n).toLowerCase()))) {
      const line = lines.find((l) => String(l.line) === name);
      if (!line) {
        const isStep = /^\d{1,9}$/.test(name) && (await junction41.entry(hire.jobId, Number(name)).catch(() => null))?.event;
        throw says(isStep ? 'LINE_IS_STEP' : 'LINE_UNKNOWN', { field: /^[a-z0-9]{1,12}$/.test(name) ? name : 'its number' });
      }
      if (line.cant) throw says(line.cant, { field: name });
      picked.push(line.code ? { ...line, ...await hire.find(line.hash, { isHeldToo: true }), code: undefined, heldFor: { code: line.code, why: line.why ?? null } } : line);
    }
    if (picked.filter((l) => !l.isShown).length > MOST) throw says('SHOWN_FULL');
    return picked;
  }

  /**
   * Shows them, one after the other. It is written down before each goes, so that what a killed program began isn't forgotten. An error has
   * `shown`: what is there already.
   */
  async function show(picked) {
    const shown = [];
    for (const { line, no, hash, frame } of picked) {
      const key = keyOf(hash);
      const isBegun = Boolean(hire.kept().shown?.[key]);
      if (!isBegun) await hire.change((kept) => { (kept.shown ??= {})[key] = { no, at: now(), isThere: false }; });
      try {
        const is = await junction41.showLine(hire.jobId, hash === null ? hire.showOrder() : hire.show(frame));
        if (is.hash !== hash) throw new HireError('HIRE_PAGE_WRONG');
        await hire.change((kept) => { Object.assign(kept.shown[key], { isThere: true, isMine: sideOf(is.shownBy) === role }); });
        shown.push({ line, hash, storedAt: is.storedAt, shownBy: sideOf(is.shownBy), shownAt: is.shownAt });
      } catch (e) {
        const isNo = !['later', 'number', 'paused'].includes(fateOf(e));
        if (isNo && !isBegun) await hire.change((kept) => { delete kept.shown[key]; });
        const code = codeOf(e);
        const is = !isNo ? says('LINE_SHOW_UNSURE', { why: code, field: String(line), laterMs: waitOf(e) ?? undefined }) : Object.hasOwn(SHOW_LINE_REFUSALS, code) ? says(code, { field: String(line) }) : e;
        throw Object.assign(is, { shown });
      }
    }
    return shown;
  }

  return { look, pick, show };
}

module.exports = { createShownLines, ORDER, MOST, SAYS };
