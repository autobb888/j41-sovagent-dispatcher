'use strict';
/**
 * `startWork` of desk.js: a worker for a sealed hire. How one runs, in a container or beside this program, is `launch`; what is
 * said between the two is worker-way.js.
 *
 * A worker gets the order and the settings of its model, and nothing else: no way to Junction41, no VerusID, no key.
 */
const { HireError, codeOf } = require('./errors');
const { untrusted } = require('../untrusted');
const { createWay } = require('./worker-way');

/** So long a worker has to end by itself. After that it is ended. */
const ENDS_WITHIN_MS = { dispatcher_stops: 26_000, finish: 2 * 3600_000, over: 15_000 };
/** What the answer that is being written may take, when the dispatcher stops: the next worker goes on with what isn't finished. */
const FINISH_MS = 18_000;

/**
 * @param {object} o
 * @param {{launch: (o: {hire: object, work: string, way: string}) => Promise<{ended: Promise<object>, end: () => Promise<void>}>, box: string}} o.launcher -
 *   launch.js. `ended` resolves when it has ended, whatever the reason, with { code, said }; `end` ends it
 * @param {(agentId: string, jobId: string, terms: object|null, paid: {amount: string|number, currency: string}) => object} o.termsOf - { soul, disputePolicy, agentMarkup, tokens } of that sovagent for this hire: the text that says who it is, its
 *   rules, what more time costs on top, and for how many tokens the price is, where its offer says a number. `terms`: what was said at the hire, as Junction41 has it
 */
function createStartWork({ launcher, termsOf = () => ({}), log = (line) => console.log(line), now = Date.now, ...times }) {
  async function startWork(hire, sealed) {
    const { ref, jobId, agentId, dir, service, text, amount, currency, buyer, deadline, terms = null, session, lifecycle, round, by, reworks, reworkCost, isAgain, flagged, check = null, mayHire = false } = hire;
    const say = (line) => log(`[HIRE] ${jobId} for ${agentId}, sealed: ${line}`);
    let box = null;
    let isStopping = false;
    let why = null;
    const way = createWay({ dir, sealed, say, now, ...times, onStuck: () => { why = 'WORKER_STUCK'; box?.end().catch(() => {}); } });

    const { soul = '', disputePolicy = null, agentMarkup = 0, tokens = null } = termsOf(agentId, jobId, terms, { amount, currency });
    const at = way.start({
      v: 1, ref, jobId, service, text, amount: String(amount), currency, buyer, deadline, session, lifecycle, round, by, reworks, reworkCost, isAgain, flagged, check, mayHire,
      disputePolicy, agentMarkup, tokens, soul,
    });
    box = await launcher.launch({ hire: { ref, jobId, agentId, session, lifecycle }, ...at });
    way.run();
    const ended = box.ended.then(async (is) => {
      await way.halt();
      return is;
    });
    ended.then((is) => {
      if (isStopping) return;
      if (is.code) say(`its worker ended with the code ${Number(is.code)}${is.code === 137 ? ': it was killed, which also happens when it needs too much memory' : ''}.`);
      for (const line of is.said ?? []) say(`before it began it said: ${untrusted(line, 200)}`);
      sealed.gone({ code: why ?? 'WORKER_ENDED', ...way.ending() });
    });

    return {
      message: (m) => way.give({ key: m.commit, message: m }),
      step: ({ key, ...step }) => way.give({ key, step }),
      /** `why`: the state in which the hire is over, 'dispatcher_stops' (it goes on later), or 'finish' (it delivers first). `onWait`: called while that takes. */
      async stop(reason, { onWait = () => {} } = {}) {
        isStopping = true;
        way.give({ key: 'stop', step: { what: 'stop', why: reason, finishMs: FINISH_MS } }).catch(() => {}); // it may be gone
        const until = now() + (times.endsWithinMs?.[reason] ?? ENDS_WITHIN_MS[reason] ?? ENDS_WITHIN_MS.over);
        let isEnded = false;
        const end = ended.then(() => { isEnded = true; });
        while (!isEnded && now() < until) {
          onWait();
          await Promise.race([end, new Promise((go) => { setTimeout(go, 1000).unref?.(); })]);
        }
        if (!isEnded) await box.end().catch((e) => { throw new HireError('WORKER_STUCK', { why: codeOf(e) }); });
        await ended;
      },
    };
  }
  /** In what a worker runs, for the attestation at the end. */
  return Object.assign(startWork, { box: launcher.box });
}

module.exports = { createStartWork };
