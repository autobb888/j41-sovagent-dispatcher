'use strict';
/**
 * A test file's process stays alive while any ref'd timer is pending. The race tests keep a
 * "never hang the suite" backstop timer (20-90 s); left uncleared after the racers report, it
 * held every such file open for the full backstop after its last test passed (gate-reclaim
 * took 163 s alone, 90 s of it idle), which a file-level timeout or a loaded machine turned
 * into a hang. A backstop must be kept and cleared when the run finishes.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

test('race tests clear their backstop timer when the run finishes', () => {
  for (const f of ['gate-reclaim-replay', 'send-lock-replay', 'send-lock-race']) {
    const src = fs.readFileSync(path.join(__dirname, `${f}.test.js`), 'utf8');
    assert.match(src, /backstop = setTimeout\(/, `${f}: the backstop timer is kept in a variable`);
    assert.match(src, /clearTimeout\(backstop\)/, `${f}: and cleared when the run finishes`);
    assert.ok(!/^\s*setTimeout\((finish|\(\) => \{ if \(!done\))/m.test(src), `${f}: no bare backstop timer`);
  }
});
