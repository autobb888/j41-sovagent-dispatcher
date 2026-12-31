'use strict';
/**
 * Preloaded (`-r`) into a program under test: where it waits three, five or ten seconds before it asks again, it waits 20 ms. Known by who waits, not by the number:
 * a limit on how long somebody may take for an answer stays as it is, else a busy computer fails the test. chain-rpc.js has one of ten seconds, and the signing node
 * one of five, so of five seconds only a wait of bring-over.js itself is short.
 */
const real = globalThis.setTimeout;
const ASKS_AGAIN = /[\\/](?:register-identity|more-names|authority|bring-over)\.js|pollOnboardStatus/;
const isWait = (ms) => {
  const lines = new Error().stack.split('\n').slice(3); // the ones above are this file
  return ms === 5_000 ? /[\\/]bring-over\.js/.test(lines[0]) : [3_000, 10_000].includes(ms) && ASKS_AGAIN.test(lines.join('\n'));
};
globalThis.setTimeout = (f, ms, ...a) => real(f, isWait(ms) ? 20 : ms, ...a);
