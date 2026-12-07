'use strict';
// Final review lane B, M3: a token whose namespace field differs from ours is foreign, including
// when one side has a namespace and the other does not (a non-Linux host CLI and a container
// sharing ~/.j41). Such an owner is never judged dead by our local pid table.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-sg-ns-'));
const sg = require('../src/steal-gate');

// A pid that is not running here.
function deadPid() {
  for (let p = 4_000_000; p > 300_000; p -= 7919) {
    try { process.kill(p, 0); } catch (e) { if (e.code === 'ESRCH') return p; }
  }
  throw new Error('no free pid');
}

test('M3: an "s-" token (no namespace known) with a dead local pid is foreign here: alive (fail closed)', { skip: sg.PID_NS ? false : 'this host has no pid namespace' }, () => {
  const owner = sg.parseOwner(`${deadPid()}:${Date.now()}:b0123456789abcdef:s-:abcd`);
  assert.equal(owner.ns, '');
  assert.equal(sg.ownerAlive(owner), true);
  assert.match(sg.foreignOwnerNote(owner), /another pid namespace \(unknown\)/);
});

test('M3: a token of another namespace is foreign (judged without our pids)', () => {
  // Simulate the other direction by naming a namespace that is not ours.
  const other = sg.PID_NS === '4026531836' ? '4026531837' : '4026531836';
  const owner = sg.parseOwner(`${deadPid()}:${Date.now()}:b0123456789abcdef:s${other}:abcd`);
  assert.equal(sg.ownerAlive(owner), true);
});

test('M3: a legacy token (no namespace field) and a same-namespace token are judged locally', () => {
  const pid = deadPid();
  assert.equal(sg.ownerAlive(sg.parseOwner(`${pid}:${Date.now()}`)), false);
  assert.equal(sg.ownerAlive(sg.parseOwner(`${pid}:${Date.now()}:b0123456789abcdef:s${sg.PID_NS || '-'}:abcd`)), false);
  assert.equal(sg.foreignOwnerNote(sg.parseOwner(`${pid}:${Date.now()}:b0123456789abcdef:s${sg.PID_NS || '-'}:abcd`)), '');
});
