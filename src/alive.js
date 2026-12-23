'use strict';
/**
 * The health of a job container. The worker touches a file again and again; `node alive.js`, which is the image's
 * HEALTHCHECK, fails once that stops: the worker is stuck in something that never gives way, or it isn't there.
 */
const fs = require('fs');

const EVERY_MS = 10_000;
const STALE_MS = 60_000;

/** Never keeps the worker from ending. A file that can't be written shows as unhealthy, and costs the hire nothing. */
function showAlive(file, everyMs = EVERY_MS) {
  const touch = () => { try { fs.writeFileSync(file, ''); } catch { /* the check says it */ } };
  touch();
  setInterval(touch, everyMs).unref();
}

function isAlive(file, now = Date.now()) {
  try { return now - fs.statSync(file).mtimeMs < STALE_MS; } catch { return false; }
}

module.exports = { showAlive, isAlive };

if (require.main === module) process.exit(isAlive(process.env.J41_ALIVE_FILE) ? 0 : 1);
