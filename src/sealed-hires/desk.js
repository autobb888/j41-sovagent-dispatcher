'use strict';
/**
 * What a worker may ask of its sealed hire. The worker has no key of the hire, no login at Junction41 and no VerusID: it has these
 * functions, and `startWork` is what the dispatcher calls to begin.
 *
 *   startWork(hire, sealed) → Promise<{ message(m), step(e), stop(why) }>     (worker.js; throws when the worker can't start)
 *
 *   hire     { ref, jobId, agentId, dir, service, text, amount, currency, buyer, deadline (s, or null), dataTerms, terms (as Junction41 has them), session, lifecycle,
 *              round, by ('paid', or why it is done again: 'rejected', 'rework'), reworks (how many were delivered, and the one of this round),
 *              reworkCost (what the buyer paid for this round, 0: nothing), isAgain, flagged, check }
 *            `text` is the order, opened, checked and looked at by SovGuard; `flagged`: SovGuard isn't sure about it. `check`: it was looked at only in part, on this
 *            computer only, or not at all (look-at.js). `dir`: the hire's own folder; what is written there goes with it. `isAgain`: a worker began on it before, so it goes on with what lies in its folder.
 *   sealed   the functions below. Each needs an `id` of the worker's own: the same id again is the same thing, so after a crash it
 *            asks once more and nothing goes twice. They give { isDone or sent, code, why, laterMs } and throw what can never go.
 *
 *   message(m)   resolves once the worker has it on its disk. { no, at, ts, kind: 'chat'|'file'|'end_reason'|'rejection_reason'|'dispute_reason', text, about,
 *                files ({ stored, name, type, size }), hash, commit, unseen, missing, repeated, flagged, check }. `commit` is its number: the same one may come twice. `unseen` > 0: when
 *                they wrote it they hadn't seen the last messages from here, so it is no answer to those. `flagged`: SovGuard isn't sure about it
 *   step(e)      { key, what, … }, the same way: 'again' { round, by: 'rejected'|'rework' }, 'agreed' { by, amount, currency, tokens, id } not paid yet,
 *                'more' (the same, paid for), 'no_more' { id }, 'end' (the buyer ends it: bring what there is), 'paused', 'resumed', 'time' { endsAt, minutes }
 *                (the session ends then: it was set, or moved because more was paid for or SovGuard was away)
 *                'helper' { no, name, state, says, files } and 'helper_says' { no, name, text }: of one that was hired with `helper`. Its words and files are another
 *                seller's, and no order of the buyer's
 *   stop(why)    the hire is over, or the dispatcher stops: resolves when the worker has ended
 */
const { HelperError } = require('../helpers/errors');
const { HireError } = require('./errors');

const need = (id) => { if (typeof id !== 'string' || !/^[\x21-\x7e]{1,150}$/.test(id)) throw new HireError('HIRE_VALUE', { field: 'id' }); return id; };

const COUNTS = ['promptTokens', 'completionTokens', 'totalTokens', 'llmCalls'];

function createDesk({ hire, steps, client, round, kick, gone, helpers = null }) {
  const { currency } = hire.facts();
  const take = async (id, step) => { const is = await steps.take(hire, id, step); kick(); return is; };
  return {
    /** An answer or a question to the buyer. */
    answer: ({ id, text, waitMs }) => hire.say({ id: `chat-${need(id)}`, kind: 'chat', text, waitMs }),
    sendFiles: ({ id, files }) => hire.sendFiles({ id: `files-${need(id)}`, files }),
    /** A file that a message named, by its `stored`: it lies at `path` in `into` when this resolves, whole and checked. Never make a path of its `name`. */
    getFile: async ({ stored, into }) => {
      if (helpers?.isFile(hire, stored)) return helpers.getFile(hire, { stored, into }); // one that a helper delivered
      const file = Object.hasOwn(hire.kept().files ?? {}, stored) ? hire.kept().files[stored] : null;
      if (!file) throw new HireError('HIRE_FILE_NONE');
      return hire.getFile({ file, into });
    },
    /** The round that is worked on: it goes with a delivery, so that one of an earlier round never counts for this one. */
    round,
    /**
     * The work is done: its text and its files, one delivery in each round. The files stay where they are until `isDone`.
     * `isInstead`: the one of this round couldn't be sent at all, and this one goes in its place.
     */
    async deliver({ text, files = [], isInstead = false }) {
      const id = `delivery-${round()}`;
      if (isInstead) await steps.drop(hire, id);
      return take(id, { what: 'delivery', round: round(), files, words: { kind: 'delivery', text } });
    },
    /** The worker needs more money to go on. When it is paid, `step({ what: 'more', id })` says so. */
    askMore: ({ id, amount, tokens = null, why }) => take(`more-${need(id)}`, { what: 'extension', amount, currency, tokens, words: { kind: 'extension_reason', text: why, about: { amount, currency, tokens } } }),
    askBudget: ({ id, amount, breakdown = null, why }) => take(`more-${need(id)}`, { what: 'budget', amount, currency, words: { kind: 'budget_reason', text: why, about: { amount, currency, breakdown } } }),
    /**
     * Another sovagent that does a part of this, paid by the owner's wallet (src/helpers/host.js). `what`: find, hire, tell or finish. Its answer is a code and
     * what the worker needs of it; what comes of a helper is a `step`: 'helper' (how it stands, with its files) and 'helper_says' (its words).
     */
    helper: ({ what, ...o }) => (helpers ? helpers.asks[what](hire, o) : { isDone: true, code: 'HELPERS_OFF', result: { says: new HelperError('HELPERS_OFF').message } }),
    /** Ends the session, with a reason for the buyer. */
    end: ({ why }) => take(`end-${round()}`, { what: 'end', words: why ? { kind: 'end_reason', text: why } : null }),
    /** The hire rests. Junction41 takes it at most three times. */
    pause: async () => { await client().pauseJob(hire.jobId); kick(); },
    /** The worker ended without having been told to: { code, refused, isModelAway }. Started again if there is work left, three times at most; else when there is some. */
    gone,
    /**
     * Counts only, all from the start of the hire: { promptTokens, completionTokens, totalTokens, llmCalls }. The model isn't named to
     * Junction41. That one adds up what it gets, so it gets what is new since the last time, and never the same twice.
     */
    async usage(all) {
      let more = null;
      await hire.change((kept) => {
        const was = kept.usage ?? {};
        const is = Object.fromEntries(COUNTS.map((k) => [k, Math.max(was[k] ?? 0, all[k])]));
        more = Object.fromEntries(COUNTS.map((k) => [k, is[k] - (was[k] ?? 0)]));
        kept.usage = is;
      });
      if (COUNTS.every((k) => more[k] === 0)) return;
      await client().request('POST', `/v1/jobs/${hire.jobId}/token-usage`, more).catch(() => {}); // the signed attestation has all of them
    },
  };
}

module.exports = { createDesk };
