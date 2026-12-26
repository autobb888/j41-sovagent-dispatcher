'use strict';
/**
 * Keeps every open purchase going, one step after the other, until it waits for somebody. What the next step is stands in the purchase
 * (`todo`), so a start after a stop goes on with the same one. A step may be done twice, and each is made so that this buys nothing twice.
 *
 * Whatever touches one purchase, a step or a call of its program, waits its turn. Steps that move money wait for each other for each
 * sovagent that pays, because its wallet pays one after the other.
 */
const { isOver } = require('./codes');

const FIRST_WAIT_MS = 5000;
const LONGEST_WAIT_MS = 10 * 60_000;

/** One after the other, for each name. */
function createLanes() {
  const lanes = new Map();
  return {
    in(name, work) {
      const run = (lanes.get(name) ?? Promise.resolve()).then(work);
      const over = run.catch(() => {}).then(() => { if (lanes.get(name) === over) lanes.delete(name); });
      lanes.set(name, over);
      return run;
    },
  };
}

/**
 * @param {object} o
 * @param {object} o.book
 * @param {Object<string, (p: object) => Promise<{again?: number}|void>>} o.steps - by the name in `todo`. `again`: in so many milliseconds once
 *   more. Without it the purchase waits until somebody wakes it, or the step has named another one
 * @param {Set<string>} o.money - the steps that may pay
 * @param {() => (() => void)|null} o.enter - counts a payment in, so that a stop waits for it; null where the dispatcher stops
 * @param {(line: string) => void} o.log - never gets words of a purchase
 */
function createPurchaseRunner({ book, steps, money, enter = () => () => {}, log = () => {}, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, firstWaitMs = FIRST_WAIT_MS }) {
  const lanes = createLanes();
  const timers = new Map(); // id -> { timer, at }
  const waits = new Map(); // id -> how long it waited after the last failure
  let isStopped = false;

  async function step(id) {
    const p = book.get(id);
    if (isStopped || !p || isOver(p.state) || !Object.hasOwn(steps, String(p.todo))) return null;
    if (!money.has(p.todo)) return steps[p.todo](p);
    return lanes.in(`pays ${p.buyerAgent}`, async () => {
      const leave = isStopped ? null : enter();
      if (!leave) return null;
      try { return await steps[p.todo](book.get(id)); } finally { leave(); }
    });
  }

  async function goOn(id) {
    for (;;) {
      const { todo, version } = book.get(id) ?? {};
      let is;
      try {
        is = await step(id);
        waits.delete(id);
      } catch (e) {
        waits.set(id, Math.min((waits.get(id) ?? firstWaitMs / 2) * 2, LONGEST_WAIT_MS));
        log(`[Door] ${id}: ${todo} is tried again (${e.more?.cause ?? e.code ?? e.name})`);
        wake(id, waits.get(id));
        return;
      }
      if (is?.again !== undefined) { wake(id, is.again); return; }
      const p = book.get(id);
      if (!p || p.todo === todo || p.version === version) return;
    }
  }

  /** Looks at a purchase, now or in `afterMs`. An earlier look that was planned stays. */
  function wake(id, afterMs = 0) {
    if (isStopped) return;
    const planned = timers.get(id);
    const at = now() + afterMs;
    if (planned && planned.at <= at) return;
    if (planned) clearTimer(planned.timer);
    const timer = setTimer(() => {
      timers.delete(id);
      lanes.in(id, () => goOn(id)).catch((e) => log(`[Door] ${id}: ${e.code ?? e.name}`));
    }, afterMs);
    timer.unref?.();
    timers.set(id, { timer, at });
  }

  return {
    wake,
    /** A call of the program or the owner: after what runs for this purchase now. */
    inTurn: (id, work) => lanes.in(id, work),
    /** The next steps now, for whoever has the turn already. */
    goOn,
    start() { for (const p of book.open()) wake(p.id); },
    /** Nothing new begins. A payment that is on its way ends by itself, and is waited for by whoever counts it (`enter`). */
    stop() {
      isStopped = true;
      for (const { timer } of timers.values()) clearTimer(timer);
      timers.clear();
    },
  };
}

module.exports = { createPurchaseRunner, createLanes };
