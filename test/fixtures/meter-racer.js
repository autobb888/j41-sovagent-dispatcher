'use strict';
/**
 * One contender in the credit-meter race. Real process, because in-process calls
 * cannot reproduce a lost update — Node's single thread already serialises them,
 * which is exactly why this file went unlocked for so long.
 *
 * argv: <agentId> <buyer> <amount> <startAtEpochMs>
 */
const os = require('os');
const [agentId, buyer, amount, startAt] = process.argv.slice(2);
const { creditDeposit } = require('../../src/credit-meter.js');
void os;

const target = parseInt(startAt, 10);
while (Date.now() < target) { /* spin to a common instant */ }

// A deposit credit fails CLOSED when the meter lock is not won within its short spin
// (METER_LOCK_BUSY: "can simply be retried"). Under load — the full suite runs test files in
// parallel — eight contenders released at one instant can wait longer than that spin, and the
// test then failed with "4 !== 8" and empty stderr: the losers had said FAILED on stdout. Retry
// as a caller would; what the test proves is that no credit that reported success is lost.
const deadline = Date.now() + 30_000;
let busy = 0;
for (;;) {
  try {
    creditDeposit(agentId, buyer, Number(amount), `tx_${process.pid}`);
    process.stdout.write(`CREDITED busy=${busy}\n`);
    break;
  } catch (e) {
    if (e && e.code === 'METER_LOCK_BUSY' && Date.now() < deadline) { busy++; continue; }
    process.stdout.write(`FAILED:${e.message}\n`);
    break;
  }
}
