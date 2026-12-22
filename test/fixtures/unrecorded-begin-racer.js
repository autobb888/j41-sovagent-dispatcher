'use strict';
// N of these race store.begin() for one key (test/buyer-pay-intent.test.js): exactly one may win.
// usage: node unrecorded-begin-racer.js <storeDir> <syncDir> <role>
const fs = require('fs');
const path = require('path');
const [, , dir, sync, role] = process.argv;
const { unrecordedStore } = require('../../src/unrecorded-payments');
const store = unrecordedStore(dir);
const sab = new Int32Array(new SharedArrayBuffer(4));
fs.writeFileSync(path.join(sync, `ready-${role}`), '');
const until = Date.now() + 20000;
while (!fs.existsSync(path.join(sync, 'go')) && Date.now() < until) Atomics.wait(sab, 0, 0, 1);
let out;
try {
  out = store.begin('job-race', { kind: 'hire-pay', role }).ok ? 'WON' : 'refused';
} catch (e) {
  out = `error:${e.message}`;
}
process.stdout.write(`${role}:${out}\n`);
