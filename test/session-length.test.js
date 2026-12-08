'use strict';
// Hire duration (J41 2026-12-06 plan, Task 2): the dispatcher's copy of the backend's
// sessionMinutesFromTurnaround (src/utils/session-length.ts). The golden vectors below are the
// plan's list, copied verbatim; the backend and the dashboard pin the same list, so the three agree.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  sessionMinutesFromTurnaround, sessionLengthError, SESSION_LENGTH_REQUIRED_MESSAGE,
  SESSION_MIN_MINUTES, SESSION_MAX_MINUTES,
} = require('../src/session-length');

// Golden vectors (`turnaround` → session minutes), verbatim from the plan.
const GOLDEN = [
  ['1 hour', 60], ['4 hours', 240], ['90 minutes', 90], ['30 minutes', 60], ['1h', 60], ['24h', 1440],
  ['45m', 60], ['2 days', 2880], ['2d', 2880], ['1 day', 1440], [' 3 HOURS ', 180], ['8 days', 10080],
  ['0 hours', null], ['fast', null], ['', null], [null, null], ['1.5 hours', null], ['1-2 days', null],
];

for (const [input, want] of GOLDEN) {
  test(`golden: ${JSON.stringify(input)} → ${want}`, () => {
    assert.equal(sessionMinutesFromTurnaround(input), want);
  });
}

test('clamped to [60, 10080]', () => {
  assert.equal(SESSION_MIN_MINUTES, 60);
  assert.equal(SESSION_MAX_MINUTES, 10080);
  assert.equal(sessionMinutesFromTurnaround('1m'), 60);
  assert.equal(sessionMinutesFromTurnaround('59 minutes'), 60);
  assert.equal(sessionMinutesFromTurnaround('61 minutes'), 61);
  assert.equal(sessionMinutesFromTurnaround('7 days'), 10080);
  assert.equal(sessionMinutesFromTurnaround('10081m'), 10080);
});

test('the backend grammar: one optional space, ASCII digits, case-insensitive, nothing else', () => {
  assert.equal(sessionMinutesFromTurnaround('2  hours'), null, 'two spaces');
  assert.equal(sessionMinutesFromTurnaround('2 Hrs'), null);
  assert.equal(sessionMinutesFromTurnaround('2 weeks'), null);
  assert.equal(sessionMinutesFromTurnaround('-2 hours'), null);
  assert.equal(sessionMinutesFromTurnaround('+2 hours'), null);
  assert.equal(sessionMinutesFromTurnaround('2 hours later'), null);
  assert.equal(sessionMinutesFromTurnaround('٢ hours'), null, 'non-ASCII digits');
  assert.equal(sessionMinutesFromTurnaround('instant'), null);
  assert.equal(sessionMinutesFromTurnaround('real-time'), null);
  assert.equal(sessionMinutesFromTurnaround('2H'), 120);
  assert.equal(sessionMinutesFromTurnaround('2 MINUTE'), 60);
  assert.equal(sessionMinutesFromTurnaround('3 day'), 4320);
  assert.equal(sessionMinutesFromTurnaround('\t2h\n'), 120, 'JS trim()');
  assert.equal(sessionMinutesFromTurnaround(120), null, 'a non-string is not a turnaround');
  assert.equal(sessionMinutesFromTurnaround(undefined), null);
  assert.equal(sessionMinutesFromTurnaround('00 hours'), null, 'N >= 1');
  assert.equal(sessionMinutesFromTurnaround('01h'), 60);
});

test('sessionLengthError: agent and dataset listings need a readable length, with the backend message', () => {
  assert.equal(SESSION_LENGTH_REQUIRED_MESSAGE, 'Set how long a hire lasts, for example "1 hour" or "24h".');
  assert.equal(sessionLengthError({ turnaround: '1h' }), null, 'the CLI default passes');
  assert.equal(sessionLengthError({ service_type: 'agent', turnaround: 'fast' }).message, SESSION_LENGTH_REQUIRED_MESSAGE);
  assert.equal(sessionLengthError({ service_type: 'agent', turnaround: 'fast' }).code, 'SESSION_LENGTH_REQUIRED');
  assert.ok(sessionLengthError({ turnaround: 'instant' }), 'no type is an agent listing');
  assert.ok(sessionLengthError({ service_type: 'dataset', turnaround: '' }));
  assert.equal(sessionLengthError({ service_type: 'gpu-rental', turnaround: 'fast' }), null, 'a rental keeps its own period rule');
  assert.equal(sessionLengthError({ service_type: 'api-endpoint', turnaround: 'real-time' }), null);
});

// Fix round 1, M6: the type resolves with `??`, as the backend's (listing.service_type ?? null). An
// empty type is a type (not "no type"): the backend exempts it, so the CLI must not refuse it.
test('M6 sessionLengthError: an empty service_type is a type, as on the backend (?? not ||)', () => {
  assert.equal(sessionLengthError({ service_type: '', turnaround: 'fast' }), null);
  assert.equal(sessionLengthError({ service_type: '', serviceType: 'agent', turnaround: 'fast' }), null, 'service_type wins even when empty');
  assert.notEqual(sessionLengthError({ service_type: null, serviceType: 'agent', turnaround: 'fast' }), null, 'null falls through to serviceType');
  assert.notEqual(sessionLengthError({ turnaround: 'fast' }), null, 'no type: an agent listing');
  assert.equal(sessionLengthError({ serviceType: 'gpu-rental', turnaround: 'fast' }), null, 'a camelCase listing (the SDK\'s) is typed too');
});

// Final review B-M3: a template's listing length is the length its hire really lasts. A readable
// value under an hour is clamped to 60 minutes, so "15 minutes" in the listing text disagreed with
// the hire. Every template that lists a labour service states a length in [1 hour, 7 days] as is.
test('B-M3: every template states a readable hire length of at least 1 hour (no silent clamp)', () => {
  const fs = require('fs');
  const path = require('path');
  const dir = path.join(__dirname, '..', 'templates');
  const raw = (v) => {
    const m = /^(\d+) ?(minutes?|hours?|days?|m|h|d)$/.exec(String(v).trim().toLowerCase());
    return m ? Number(m[1]) * ({ m: 1, h: 60, d: 1440 }[m[2][0]]) : null;
  };
  let checked = 0;
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name, 'config.json');
    if (!fs.existsSync(file)) continue;
    const svc = JSON.parse(fs.readFileSync(file, 'utf8')).service;
    if (!svc || svc.turnaround == null) continue;
    checked += 1;
    const minutes = sessionMinutesFromTurnaround(svc.turnaround);
    assert.notEqual(minutes, null, `${name}: "${svc.turnaround}" is readable`);
    assert.equal(raw(svc.turnaround), minutes, `${name}: "${svc.turnaround}" is the length the hire lasts (not clamped)`);
  }
  assert.ok(checked >= 5, `${checked} templates checked`);
});
