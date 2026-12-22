'use strict';
// Task 1.3 fix round 1: the worker is not an accept path. Accepting belongs only to the
// three price-gated paths in cli.js (plus the manual accept-job override).
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { workerMayStart } = require('../src/job-agent.js');

test('a requested (unaccepted) job does not start the worker', () => {
  assert.equal(workerMayStart('requested'), false);
  assert.equal(workerMayStart(undefined), false);
  assert.equal(workerMayStart('accepted'), true);
  assert.equal(workerMayStart('in_progress'), true);
  assert.equal(workerMayStart('delivered'), true);
});

// Kept as a source scan: the check runs in the job-agent process's main (src/job-agent.js), which
// has no seam to drive; an absent acceptJob call can only be asserted on the source.
test('the worker exits non-zero and never calls acceptJob or signAccept', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/job-agent.js'), 'utf8');
  assert.doesNotMatch(src, /agent\.client\.acceptJob\(/);
  assert.doesNotMatch(src, /signer\.signAccept\(/);
  const start = src.indexOf("'getJob', { maxAttempts: 5");
  const step = src.slice(start, src.indexOf('await agent.connectChat()', start));
  assert.match(step, /if \(!workerMayStart\(fullJob\.status\)\) \{[\s\S]*?process\.exit\(2\)/);
});
