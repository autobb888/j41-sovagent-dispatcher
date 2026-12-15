'use strict';
/**
 * Backend change B (pre-live pass): one active listing per name per sovagent. The dispatcher's side:
 *  - listingNameKey is J41's rule (outer spaces, ASCII case), so the warnings match what J41 refuses;
 *  - the dashboard's add, API-add and edit screens stop before sending a name another listing holds;
 *  - a profile.json publish that would put two services of one name on the identity is refused before broadcast; a
 *    clash only among services carried from chain is said in the summary;
 *  - `listings` spells out DUPLICATE_LISTING_NAME.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { listingNameKey, listingHoldingName, nameInUseLines, nameClashGroups } = require('../src/listing-names');

test('listingNameKey: outer spaces and ASCII case only', () => {
  assert.equal(listingNameKey('  Pippinwork Labour '), 'pippinwork labour');
  assert.equal(listingNameKey('BB Spike Labour Dogfood'), listingNameKey('bb spike labour dogfood'));
  assert.equal(listingNameKey('Two  Spaces'), 'two  spaces');
  assert.equal(listingNameKey('\tTab'), '\ttab');
  assert.notEqual(listingNameKey('Élan'), listingNameKey('élan'));
});

test('listingHoldingName: an active or paused listing holds its name; a retired one, or the one being renamed, does not', () => {
  const list = [
    { id: 's1', name: 'Code Review', status: 'active' },
    { id: 's2', name: 'Paused One', status: 'inactive' },
    { id: 's3', name: 'Old One', status: 'deprecated' },
    { id: 's4', name: 'No Status' },
  ];
  assert.equal(listingHoldingName(list, ' code review').id, 's1');
  assert.equal(listingHoldingName(list, 'PAUSED ONE').id, 's2');
  assert.equal(listingHoldingName(list, 'old one'), null);
  assert.equal(listingHoldingName(list, 'no status').id, 's4');
  assert.equal(listingHoldingName(list, 'CODE REVIEW', 's1'), null);
  assert.equal(listingHoldingName(list, 'Codé Review'), null);
  assert.equal(listingHoldingName(null, 'x'), null);
  const lines = nameInUseLines('code review', list[0]).join(' ');
  assert.match(lines, /^Name already in use: your listing "Code Review" \(active\)/);
  assert.match(lines, /DUPLICATE_LISTING_NAME/);
  assert.match(lines, /Nothing was sent/);
});

test('nameClashGroups: active services only, compared by the key', () => {
  assert.deepEqual(nameClashGroups([{ name: 'A' }, { name: 'a ', status: 'active' }, { name: 'B' }]), [['A', 'a ']]);
  assert.deepEqual(nameClashGroups([{ name: 'A' }, { name: 'a', status: 'inactive' }]), []);
  assert.deepEqual(nameClashGroups([{ name: 'A', status: ' Active ' }, { name: 'a', status: null }]), [['A', 'a']]);
  assert.deepEqual(nameClashGroups([{ name: 'A' }, { name: 'Á' }]), []);
});

test('the listings table spells out DUPLICATE_LISTING_NAME; other codes stay codes', () => {
  const { listingRowFromService, listingTableLine } = require('../src/hire');
  const base = { id: 'svc-dup', kind: 'agent', serviceType: 'agent', price: 1, currency: 'VRSCTEST', verusId: 'iSeller' };
  const dup = listingTableLine(listingRowFromService({ ...base, hireable: false, hireBlockedReason: 'DUPLICATE_LISTING_NAME' }));
  assert.match(dup, /\[refused: DUPLICATE_LISTING_NAME, name already in use: this listing is not shown\]$/);
  const price = listingTableLine(listingRowFromService({ ...base, hireable: false, hireBlockedReason: 'SERVICE_PRICE_TOO_HIGH' }));
  assert.match(price, /\[refused: SERVICE_PRICE_TOO_HIGH\]$/);
  // A code J41 might send that happens to be an Object.prototype name is never looked up as words.
  assert.match(listingTableLine({ ...listingRowFromService(base), hireable: false, refuseCode: 'constructor' }), /\[refused: constructor\]$/);
});

test('the dashboard add, API-add and edit screens check the name before they send it', () => {
  const DASH = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard.js'), 'utf8');
  const cases = [
    { prompt: "name: 'svcName'", call: 'warnNameInUse(inquirer, list, svcName)', send: 'agent.registerService(' },
    { prompt: "name: 'apiName'", call: 'warnNameInUse(inquirer, list, apiName)', send: 'agent.registerService(' },
    { prompt: "name: 'newName'", call: 'warnNameInUse(inquirer, list, newName, svc.id)', send: 'agent.client.updateService(svc.id' },
  ];
  for (const c of cases) {
    const at = DASH.indexOf(c.prompt);
    assert.ok(at > 0, c.prompt);
    const call = DASH.indexOf(c.call, at);
    const send = DASH.indexOf(c.send, at);
    assert.ok(call > at && call < send, `${c.call} between the prompt and ${c.send}`);
    assert.match(DASH.slice(call - 20, call + c.call.length + 15), /if \(await warnNameInUse\([^)]*\)\) continue;/);
  }
  assert.match(DASH, /const holder = listingHoldingName\(list, name, exceptId\);\s+if \(!holder\) return false;/);
});

// Final fix wave (I-4): a catalog seller's dataset listing is sold by dataset (J41 hireBlockedReason SOLD_BY_DATASET).
test('the listings table says where a SOLD_BY_DATASET listing is bought', () => {
  const { listingRowFromService, listingTableLine } = require('../src/hire');
  const row = listingRowFromService({ id: 'svc-data', kind: 'data', serviceType: 'dataset', price: 0.0001, currency: 'VRSCTEST', verusId: 'iSeller', hireable: false, hireBlockedReason: 'SOLD_BY_DATASET' });
  assert.equal(row.refuseCode, 'SOLD_BY_DATASET');
  assert.match(listingTableLine(row), /\[refused: SOLD_BY_DATASET, sold by dataset: use listings --kind data and hire --dataset <id>\]$/);
});
