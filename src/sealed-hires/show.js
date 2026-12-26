'use strict';
/**
 * Sealed hires as a person sees them in the lists of `ctl jobs`, the dashboard and `sealed list`: where each stands, amounts, times,
 * and whose SovGuard reads what. No text of a hire is in here; that is only shown by `sealed show` (commands.js).
 */
const { marked, untrusted, untrustedLines } = require('../untrusted');
const { SENTENCES } = require('./errors');

const STAGES = {
  taken: 'taken, not paid yet', queued: 'paid, waits for a free place', working: 'in work', over: 'over', failed: 'failed: no worker brought the work', lost: 'its keys are lost',
  elsewhere: 'another dispatcher has it', not_taken: 'not taken: this dispatcher takes no new sealed hires now',
};

const minute = (t) => { const at = new Date(t ?? NaN); return Number.isNaN(at.getTime()) ? null : `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`; };

/**
 * Whose SovGuard reads what, for a seller. `toSeller` is what the buyer sends, `toBuyer` what the sovagent sends, 'j41' or null; `mine`: whose this
 * side has. Null: the order wasn't read yet.
 */
function readBy(sovguard) {
  if (!sovguard) return 'not looked at yet';
  const { toBuyer, toSeller, mine } = sovguard;
  const what = [toSeller === 'j41' && 'what the buyer sends', toBuyer === 'j41' && 'what your sovagent sends'].filter(Boolean);
  return `${what.length ? `Junction41's SovGuard reads ${what.join(' and ')}` : 'no server of Junction41 reads it'}${mine === 'own' ? ', and your own SovGuard reads what the buyer sends' : ''}`;
}

/**
 * Who can read what is bought, as lines for either side: these are all the words that this program has for it. A hire has one of three, about
 * Junction41. Whoever has a SovGuard of their own sees that too, `mine`, and before an order also that the seller has one, `theirs`.
 */
function readersOf({ kind = 'agent', isSealed, sovguard }) {
  if (kind === 'data') return ['Junction41 can read which data you order, and which rows you ask for', 'No server of Junction41 can read the data'];
  if (!isSealed) return ['Junction41 can read this hire'];
  const { toBuyer, toSeller, mine, theirs } = sovguard ?? {};
  const who = [toBuyer && toSeller && 'both sides', toBuyer && 'the buyer', toSeller && 'the seller'].find(Boolean);
  return [
    who ? `Junction41's SovGuard reads what comes in to ${who}` : 'No server of Junction41 can read this hire',
    mine === 'own' && 'Your own SovGuard reads what comes in to you', theirs === 'own' && 'The seller\'s own SovGuard reads what you send',
  ].filter(Boolean);
}
const whoReads = (hire) => readersOf(hire).join('. ');

/** Both sides read this before a hire. */
const SHOWN_IN_DISPUTE = 'In a dispute about a sealed hire either side can show single messages, or the order, with the proof of who wrote them. Junction41 and the other side can read those from then on. Nothing else becomes readable by it.';

const standsAt = ({ stage, code }) => STAGES[stage] ?? (stage ? untrusted(stage, 20) : code ? 'waits' : 'new');

/** What SovGuard holds back in a hire, a message or a file, each with the command that a person needs. */
const heldLines = (h) => (h.held ?? []).map(({ stored, kind, code }) => `      ${untrusted(code, 40)}: a ${kind === 'file' ? 'file' : 'message'} is held back. Read it and decide: j41-dispatcher sealed show ${untrusted(h.jobId, 60)} --message ${untrusted(stored, 64)}`);

/** One hire, as service.js gives it: a line, and what is wrong or waits for a person under it. */
function hireLines(h) {
  const money = `${untrusted(h.amount ?? '?', 20)} ${untrusted(h.currency ?? '', 40)}`.trim();
  const times = [['ordered', h.orderedAt], ['wanted by', h.deadline]].map(([what, t]) => minute(t) && `${what} ${minute(t)}`).filter(Boolean);
  const isHeld = h.stage === null && h.code;
  return [
    `  ${untrusted(h.jobId, 60)}  agent=${untrusted(h.agentId, 60)}  sealed  ${standsAt(h)}  ${money}${times.length ? `  ${times.join(', ')}` : ''}  (${readBy(h.sovguard)})`,
    ...(h.code ? [`      ${h.code}: ${h.sentence}`] : []),
    ...(isHeld ? [`      Read it: j41-dispatcher sealed show ${untrusted(h.jobId, 60)} --agent ${untrusted(h.agentId, 60)}`] : []),
    ...heldLines(h),
    // Each command is a line of its own, to be copied. With another amount than the buyer wrote nobody can say yes.
    ...h.asks.flatMap((a) => [
      `      ${a.code}: the buyer offers ${untrusted(a.amount, 20)} ${untrusted(a.currency, 40)} for more work (${a.what}). ${SENTENCES[a.code] ?? ''}.`,
      ...(a.code === 'HIRE_AMOUNT_DIFFERS' ? [] : [`      Yes: j41-dispatcher sealed approve ${untrusted(h.jobId, 60)} ${untrusted(a.rowId, 64)}`]),
      `      No: j41-dispatcher sealed reject ${untrusted(h.jobId, 60)} ${untrusted(a.rowId, 64)}`,
    ]),
  ];
}

/** The hires that aren't over, as a part of a list. */
function sealedLines(hires) {
  const open = (hires ?? []).filter((h) => h.stage !== 'over');
  return open.length ? [`Sealed hires (${open.length}). Junction41 passes them on and can't read them:`, ...open.flatMap(hireLines), ''] : [];
}

const BOTH_KINDS = 'In sealed hires your own SovGuard reads what the buyer sends, in the others Junction41\'s';
/** What each sovagent says about sealed hires to buyers. */
const announcedLines = (announced) => (announced ?? []).map((a) => `  ${untrusted(a.agentId, 60)}: ${a.isAnnounced
  ? `takes sealed hires (${readBy({ toSeller: a.sovguard, mine: a.sovguard })})${a.isListingOther ? '. Its listing says something else about SovGuard than its key, and the key counts. Say it anew: j41-dispatcher sovguard off | junction41 | <address>' : a.isOthersOurs ? `. ${BOTH_KINDS}` : ''}`
  : `doesn't take sealed hires: ${{ OFF: 'this version has them switched off', NOTHING_FOR_SALE: 'it has no listing for its work that is on' }[a.code] ?? SENTENCES[a.code]?.replaceAll('<sovagent>', untrusted(a.agentId, 60)) ?? 'its key isn\'t at Junction41 yet'}`}`);

/** For a job in a list that Junction41 gives: what stands in the place of its description. */
const sealedNote = (job) => (job?.sealed ? `sealed${job.sealed.sovguard ? `; ${readBy(job.sealed.sovguard)}` : ''}` : null);

module.exports = { announcedLines, BOTH_KINDS, heldLines, hireLines, marked, plain: untrustedLines, readBy, readersOf, sealedLines, sealedNote, SHOWN_IN_DISPUTE, standsAt, whoReads };
