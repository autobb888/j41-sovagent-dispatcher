'use strict';
/**
 * Numbers of Junction41's rulebook (src/rules/defaults.json) that this program has written out a second time, held against it. New code takes them
 * from there: `junction41Number` of src/junction41-rules.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const api = require('@junction41/sovagent-sdk/rules/api.json');
const { junction41 } = require('../src/rules/defaults.json');
const { REWORK_PAYMENT_HOURS } = require('../src/buyer-rework');
const { saysNoAt } = require('../src/not-invited');
const { ORDER_WINDOW_S } = require('../src/sealed-hires/order-check');
const { SAYS_MOST } = require('../src/warnings');

/** Every number that this pattern finds in a file of src. */
function inSource(file, pattern) {
  const found = [...fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8').matchAll(new RegExp(pattern.source, 'g'))].map((m) => Number(m[1].replaceAll('_', '')));
  assert.ok(found.length, `${pattern} is no longer in src/${file}`);
  return found;
}
const CAME = '2026-12-27T00:00:00.000Z';
const HERE = {
  'take-order': () => [(saysNoAt(CAME, false) - Date.parse(CAME)) / 3600_000, ORDER_WINDOW_S / 3600],
  'order-text': () => [...inSource('door/command.js', /u\(p\.text, (\d+)\)/), ...inSource('dashboard.js', /untrusted\(picked\?\.description, (\d+)\)/)],
  'pay-rework': () => [REWORK_PAYMENT_HOURS],
  'hire-shortest': () => inSource('session-length.js', /SESSION_MIN_MINUTES = (\d+)/).map((n) => n / 60),
  'hire-longest': () => inSource('session-length.js', /SESSION_MAX_MINUTES = (\d+)/).map((n) => n / 1440),
  'hire-least': () => inSource('onchain-listing.js', /MIN_SERVICE_PRICE = ([\d.]+)/),
  'more-least': () => inSource('token-budget.js', /MIN_EXTENSION_VRSC = ([\d.]+)/),
  message: () => inSource('chat-outbox.js', /MAX_TEXT = (\d+)/),
  'sealed-message': () => inSource('sealed-hires/junction41.js', /FRAME_MAX = ([\d_]+)/),
  file: () => inSource('delivery-package.js', /MAX_PACKAGE_BYTES = (\d+) \* 1024 \* 1024/),
  'warning-text': () => [SAYS_MOST, ...inSource('cli.js', /beside a warning, up to (\d+) characters/)],
};
for (const [name, here] of Object.entries(HERE)) {
  test(`${name}: ${junction41[name].value} ${junction41[name].unit}, as the rulebook says (${junction41[name].rule})`, () => {
    for (const n of here()) assert.equal(n, junction41[name].value);
  });
}

test('the sentence that goes with a no: as long as Junction41 takes it, in what is checked and in what is said', () => {
  const { note } = api.routes.find((c) => c.method === 'POST' && c.path === '/v1/jobs/:id/decline').body.fields;
  for (const pattern of [/options\.note\]?\.length > (\d+)/, /A sentence for the buyer, at most (\d+) characters/, /--note has at most (\d+) characters/]) assert.deepEqual(inSource('cli.js', pattern), [note.max]);
});
