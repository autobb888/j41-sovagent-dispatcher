'use strict';
/**
 * Sealed hires as a person sees them in the lists of `ctl jobs`, the dashboard and `sealed list`: where each stands, amounts, times,
 * and whose SovGuard reads what. No text of a hire is in here; that is only shown by `sealed show` (commands.js).
 */
const { marked, untrusted, untrustedLines } = require('../untrusted');
const { SENTENCES } = require('./errors');
const { markOf } = require('../warning-mark');
const { goneForSeller } = require('./gone');

const STAGES = {
  taken: 'taken, not paid yet', queued: 'paid, waits for a free place', working: 'in work', over: 'over', failed: 'failed: no worker brought the work', lost: 'its keys are lost',
  preparing: 'its data is being made ready', ready: 'its data is stored, not paid yet', sold: 'paid, and the buyer has the data',
  elsewhere: 'another dispatcher has it', not_taken: 'not taken: this dispatcher takes no new sealed hires now', declined: 'declined: the buyer reads that you said no',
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

/** Both sides read this before a hire. */
const SHOWN_IN_DISPUTE = 'In a dispute about a sealed hire either side can show single messages, or the order, with the proof of who wrote them. Junction41 and the other side can read those from then on. Nothing else becomes readable by it.';

const ENDS = {
  completed: 'completed', failed: 'its payment never got into a block', resolved: 'its dispute was settled', resolved_rejected: 'its dispute was settled',
};
/** Why a hire is over, for its seller, by Junction41's view of it. Before a seller took it only its buyer can take it back, and one that was taken ends so when nobody pays. */
function whyOver({ status, declined, sale, sealed }) {
  if (status !== 'cancelled') return ENDS[status] ?? null;
  if (declined) return 'you said no to it';
  if (sale?.stage === 'unanswered') return 'nobody here answered it in time';
  return sealed?.accepted ? 'it wasn\'t paid in time' : 'its buyer took it back';
}

const standsAt = ({ stage, code, why }) => (stage === 'over' && why ? `over: ${why}` : null) ?? STAGES[stage] ?? (stage ? untrusted(stage, 20) : code ? 'waits' : 'new');

/** What SovGuard holds back in a hire, a message or a file, each with the command that a person needs. */
const heldLines = (h) => (h.held ?? []).map(({ stored, kind, code }) => `      ${untrusted(code, 40)}: a ${kind === 'file' ? 'file' : 'message'} is held back. Read it and decide: j41-dispatcher sealed show ${untrusted(h.jobId, 60)} --message ${untrusted(stored, 64)}`);

function goneLines(h) {
  if (!h.gone) return [];
  const { text, do: next } = goneForSeller(h);
  return [`      HIRE_COMPUTER_GONE: ${text}`, ...(next ? [`      ${next}`] : [])];
}

/** One hire, as service.js gives it: a line, and what is wrong or waits for a person under it. */
function hireLines(h) {
  const money = `${untrusted(h.amount ?? '?', 20)} ${untrusted(h.currency ?? '', 40)}`.trim();
  const times = [['ordered', h.orderedAt], ['wanted by', h.deadline]].map(([what, t]) => minute(t) && `${what} ${minute(t)}`).filter(Boolean);
  const isHeld = h.stage === null && h.code;
  return [
    `  ${untrusted(h.jobId, 60)}  agent=${untrusted(h.agentId, 60)}  sealed  ${standsAt(h)}  ${money}${times.length ? `  ${times.join(', ')}` : ''}  (${readBy(h.sovguard)})`,
    ...(markOf(h.warning) ? [`      The buyer: ${markOf(h.warning)}`] : []),
    ...(h.code ? [`      ${h.code}: ${h.sentence}`] : []),
    ...goneLines(h),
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

/** Those that are over and stand in the list for a day more. */
function overLines(hires) {
  const over = (hires ?? []).filter((h) => h.stage === 'over');
  return over.length ? [`Over since yesterday (${over.length}):`, ...over.flatMap(hireLines), ''] : [];
}

/** What each sovagent says about sealed hires to buyers. */
const announcedLines = (announced) => (announced ?? []).map((a) => `  ${untrusted(a.agentId, 60)}: ${a.isAnnounced
  ? `takes sealed hires (${readBy({ toSeller: a.sovguard, mine: a.sovguard })})${a.isListingOther ? '. Its listing says something else about SovGuard than its key, and the key counts. Say it anew: j41-dispatcher sovguard off | junction41 | <address>' : ''}`
  : `doesn't take sealed hires: ${{ OFF: 'this version has them switched off', NOTHING_FOR_SALE: 'it has no listing that is on and is hired sealed' }[a.code] ?? SENTENCES[a.code]?.replaceAll('<sovagent>', untrusted(a.agentId, 60)) ?? 'its key isn\'t at Junction41 yet'}`}`);

/** For a job in a list that Junction41 gives: what stands in the place of its description. */
const sealedNote = (job) => (job?.sealed ? `sealed${job.sealed.sovguard ? `; ${readBy(job.sealed.sovguard)}` : ''}` : null);

module.exports = { announcedLines, heldLines, hireLines, marked, overLines, plain: untrustedLines, readBy, sealedLines, sealedNote, SHOWN_IN_DISPUTE, standsAt, whyOver };
