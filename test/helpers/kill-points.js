'use strict';
const assert = require('node:assert/strict');

const REQUESTS = ['/v1/jobs', '/v1/tx/broadcast', '/payment-combined'].flatMap((r) => [`${r} before`, `${r} after`]);

/**
 * Kills a program at each of its steps (test/fixtures/buyer-kill.js): before and after the requests that count, and after each file that it
 * puts in its place, until one that never comes. Several worlds at once, because each point takes seconds.
 * @param {() => Promise<(kill: string, no: number) => Promise<boolean>>} o.makeWorld - gives what goes to one point in that world, and says whether it was killed there
 */
async function killAtEveryStep({ makeWorld, least, worlds = 4 }) {
  let no = 0;
  let last = Infinity; // the first write that never came
  let killed = 0;
  let isOver = false; // one failed: the others begin nothing new
  await Promise.all(Array.from({ length: worlds }, async () => {
    const goTo = await makeWorld();
    for (let i = no++; !isOver && (i < REQUESTS.length || i - REQUESTS.length + 1 < last); i = no++) {
      const write = i - REQUESTS.length + 1;
      const kill = REQUESTS[i] ?? `write ${write} after`;
      const is = await goTo(kill, i).catch((e) => { isOver = true; e.message = `${kill}: ${e.message}`; throw e; });
      if (is) killed += 1;
      else {
        assert.ok(write > 0, `${kill} never came`);
        last = Math.min(last, write);
      }
    }
  }));
  assert.ok(killed >= least, `only ${killed} points`);
}

module.exports = { killAtEveryStep };
