'use strict';
/**
 * Preloaded (`-r`) into a program under test: where it waits three or ten seconds before it asks again, it waits 20 ms. Known by who waits, not by the number:
 * a limit on how long somebody may take for an answer (chain-rpc.js has one of ten seconds) stays as it is, else a busy computer fails the test.
 */
const real = globalThis.setTimeout;
const ASKS_AGAIN = /[\\/](?:register-identity|more-names|authority)\.js|pollOnboardStatus/;
globalThis.setTimeout = (f, ms, ...a) => real(f, (ms === 10_000 || ms === 3_000) && ASKS_AGAIN.test(new Error().stack) ? 20 : ms, ...a);
