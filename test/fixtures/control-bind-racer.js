'use strict';
// A child of test/control-bind.test.js: waits behind a barrier file, then binds the control socket.
// Prints "ready", then one JSON line { ok, code }. A winner keeps listening until it is killed.
const fs = require('fs');
const path = require('path');

const [, , srcDir, socketPath, barrier] = process.argv;
// Run with no arguments (a bare `node --test` picks this file up): nothing to do.
if (!srcDir || !socketPath || !barrier) process.exit(0);
const control = require(path.join(srcDir, 'control.js'));
console.log = () => {};

(async () => {
  process.stdout.write('ready\n');
  const giveUp = Date.now() + 30_000;
  // A busy wait: both children leave it within microseconds of the barrier appearing.
  while (!fs.existsSync(barrier)) {
    if (Date.now() > giveUp) process.exit(3);
  }
  const r = await control.bindControlSocket({ socketPath });
  process.stdout.write(`${JSON.stringify({ ok: r.ok, code: r.code || null })}\n`);
  if (!r.ok) process.exit(0);
  setInterval(() => {}, 1000);
})();
