'use strict';
// J41 scale-audit Stage 2, Task 8 (A5): text carried from the hire-duration branch review
// (fixwave DISP N1 and N3, final-fix-be concern 2). The docs must say what 2.38.0 does.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CHANGELOG = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
const CLOCK = fs.readFileSync(path.join(ROOT, 'src/session-end-clock.js'), 'utf8');

function release238() {
  const start = CHANGELOG.indexOf('## 2.38.0');
  assert.ok(start >= 0, 'CHANGELOG must have a 2.38.0 section');
  const next = CHANGELOG.indexOf('\n## ', start + 1);
  return CHANGELOG.slice(start, next === -1 ? undefined : next);
}

test('session-end-clock header: the worker wraps up at its own reading of the end (B-I1), not the backend\'s', () => {
  const header = CLOCK.slice(0, CLOCK.indexOf('*/'));
  assert.doesNotMatch(header, /not with this machine's clock/);
  assert.doesNotMatch(header, /still wraps up when the backend says the end has come/);
  assert.match(header, /own clock/);
  assert.match(header, /grace/);
});

test('CHANGELOG 2.38.0: a timer delay past Node\'s limit re-armed in a loop; it did not end the hire', () => {
  const rel = release238();
  assert.doesNotMatch(rel, /ending or killing the hire/);
  assert.match(rel, /MAX_ARM_MS|steps of at most 6 hours/);
  assert.match(rel, /re-arm(ed)? in a (tight )?loop/);
});

test('CHANGELOG 2.38.0: the backend it needs is live, so deploying it is no instruction; a stop keeps live hires; deposits are gone', () => {
  const rel = release238();
  assert.match(rel, /live since 13 December 2026/);
  assert.doesNotMatch(rel, /deploy(ed)? (the|its) backend|backend (is )?(deployed )?(first|\*\*before)/i);
  assert.match(rel, /A stop keeps live hires; the next start continues them/);
  assert.match(rel, /ctl shutdown --finish/);
  for (const text of [rel, fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8')]) {
    assert.doesNotMatch(text, /a stop ends every live hire/i);
  }
  assert.match(rel, /Buyer deposits are gone/);
});
