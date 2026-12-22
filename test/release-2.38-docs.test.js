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

test('the break of a stop costs paid time: the buyer, the CHANGELOG and the README say so, and nobody promises any of it back', () => {
  const { SET_ASIDE_LINE, isSetAsideLine } = require('../src/answer-journal');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.match(SET_ASIDE_LINE, /paid time keeps running/i);
  assert.ok(isSetAsideLine(SET_ASIDE_LINE));
  assert.ok(isSetAsideLine('The seller is restarting their service. Your hire is not over: it goes on here when they are back, and anything you write until then will be answered.'), 'the line of an earlier build');
  for (const text of [release238(), readme]) {
    assert.match(text, /paid time goes\s+on (during the break|while you are away)/);
    assert.match(text, /Junction41\s+gives none/);
  }
});

test('the upgrade notes: the first upgrade, unspent credit, the job image, and hires that go on after a crash', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  for (const text of [release238(), readme]) {
    assert.match(text, /--end-live-hires/);
    assert.match(text, /credit-meters\.json/);
    assert.match(text, /`start`\s+refuses\s+one of another version/);
    assert.match(text, /After a crash or a kill\*?\*? the hires go on/);
    assert.doesNotMatch(text, /Nothing\s+detects a stale image/);
  }
});
