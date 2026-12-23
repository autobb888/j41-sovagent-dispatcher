'use strict';
/**
 * What a clock means for a worker that has delivered. It only waits for what the buyer says, so nothing has failed: its wait
 * ends, it cleans up once and leaves with 0, as after a job that the buyer completed. For a dispute or a rework that comes
 * later the dispatcher starts another worker (reconcileOrphanedDisputes in cli.js). While it works on a rework it is a worker
 * like any other, with the time of a whole job for it.
 */
const SOON_MS = 5000;

function createAfterDelivery({ jobMs, now = Date.now }) {
  let step = 'working'; // then 'delivered', 'waiting' and 'leaving'. A rework is 'working' again
  let endWait = null;
  let reworkUntilMs = 0;
  return {
    delivered() { step = 'delivered'; reworkUntilMs = 0; },
    waits(end = endWait) { step = 'waiting'; endWait = end; reworkUntilMs = 0; },
    reworks() { step = 'working'; reworkUntilMs = now() + jobMs; },
    leaves() { step = 'leaving'; },
    isWorking: () => step === 'working',
    isLeaving: () => step === 'leaving',
    /** The job clock waits until then: a rework that begins late has its own time. */
    reworkUntilMs: () => reworkUntilMs,
    /** The job clock ran out. Null: the work isn't delivered, so it failed. 0: this worker leaves as done. Else ask again after so many ms. */
    clockRanOut() {
      if (step === 'working') return null;
      if (step === 'delivered') return SOON_MS;
      if (step === 'waiting') endWait({ reason: 'job-clock' });
      return 0;
    },
  };
}

module.exports = { createAfterDelivery, SOON_MS };
