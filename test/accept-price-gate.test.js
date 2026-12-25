'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { acceptPriceGate } = require('../src/listing-price');

// D2 (payment-gaming review 2026-12-04): one fail-closed price gate for every auto-accept. The
// webhook, poll and bounty.awarded paths are driven through the real handlers in
// test/rental-lan-accept.test.js; the listed rental period in test/payment-freeze-4c.test.js (D2).
const labour = { id: 'svc-l', serviceType: 'agent', price: 5 };
const gpu = { id: 'svc-g', serviceType: 'gpu-rental', price: 2 };

test('a hire under the listed price is not auto-accepted', () => {
  assert.equal(acceptPriceGate({ job: { serviceId: 'svc-l', amount: 0.00000001 }, services: [labour] }).ok, false);
  assert.equal(acceptPriceGate({ job: { serviceId: 'svc-l', amount: 4.99 }, services: [labour] }).code, 'LISTING_PRICE');
  assert.equal(acceptPriceGate({ job: { serviceId: 'svc-l', amount: 5 }, services: [labour] }).ok, true);
  assert.equal(acceptPriceGate({ job: { serviceId: 'svc-l', amount: 9 }, services: [labour] }).ok, true);
});

test('a GPU period is exactly its listed price', () => {
  assert.equal(acceptPriceGate({ job: { serviceId: 'svc-g', amount: 2 }, services: [gpu] }).ok, true);
  assert.equal(acceptPriceGate({ job: { serviceId: 'svc-g', amount: 4 }, services: [gpu] }).code, 'COMPUTE_PRICE');
});

test('fails closed: no listing named, or the listing not loaded', () => {
  assert.equal(acceptPriceGate({ job: { amount: 5 }, services: [labour] }).code, 'NO_LISTING');
  assert.equal(acceptPriceGate({ job: { serviceId: 'svc-x', amount: 5 }, services: [labour] }).code, 'LISTING_UNKNOWN');
  assert.equal(acceptPriceGate({ job: { serviceId: 'svc-l', amount: 5 }, services: undefined }).code, 'LISTING_UNKNOWN');
});

test('a free listing still accepts a free hire', () => {
  assert.equal(acceptPriceGate({ job: { serviceId: 'f', amount: 0 }, services: [{ id: 'f', serviceType: 'agent', price: 0 }] }).ok, true);
});



// Task 1.3 (payment-integrity roadmap 2026-12-05): every listed hire auto-accepts, bounty
// awards are gated, and the backend's data-sharing floor (minAcceptableAmount) is honoured.

test('a job that names no listing is not accepted on a price of another one', () => {
  const r = acceptPriceGate({ job: { amount: 5 }, services: [labour] });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NO_LISTING');
});

test('a bounty job carrying the winner listing passes at or above the floor', () => {
  const job = { serviceId: 'svc-l', amount: 6, bountyId: 'b1' };
  assert.equal(acceptPriceGate({ job, services: [labour] }).ok, true);
});

test('a discounted hire is accepted down to minAcceptableAmount, not below', () => {
  const svc = { id: 'svc-d', serviceType: 'agent', price: 10 };
  assert.equal(acceptPriceGate({ job: { serviceId: 'svc-d', amount: 8, minAcceptableAmount: 7.5 }, services: [svc] }).ok, true);
  assert.equal(acceptPriceGate({ job: { serviceId: 'svc-d', amount: 7, minAcceptableAmount: 7.5 }, services: [svc] }).ok, false);
  // without the backend floor, the listed price applies
  assert.equal(acceptPriceGate({ job: { serviceId: 'svc-d', amount: 8 }, services: [svc] }).ok, false);
  assert.equal(acceptPriceGate({ job: { serviceId: 'svc-d', amount: 8, minAcceptableAmount: null }, services: [svc] }).ok, false);
});



// Wave 2 A (owner ruling): a discounted GPU rental is accepted at or above the floor.
test('a discounted GPU rental is accepted between minAcceptableAmount and the listed price', () => {
  const at = (amount, minAcceptableAmount) => acceptPriceGate({ job: { serviceId: 'svc-g', amount, minAcceptableAmount }, services: [gpu] });
  assert.equal(at(1.5, 1.5).ok, true);   // 25% discount floor
  assert.equal(at(1.8, 1.5).ok, true);
  assert.equal(at(2, 1.5).ok, true);
  assert.equal(at(1.4, 1.5).code, 'COMPUTE_PRICE'); // below the floor: still refused
  assert.equal(at(2.5, 1.5).code, 'COMPUTE_PRICE'); // above the listed price: refused
  assert.equal(at(1.5, null).code, 'COMPUTE_PRICE'); // no floor: exactly the listed price
});

test('fix round: the GPU floor holds even when the listed price is 0; 1 sat of slack like the backend', () => {
  for (const price of [0, null]) {
    const g = { id: 'svc-x', serviceType: 'gpu-rental', price };
    assert.equal(acceptPriceGate({ job: { serviceId: 'svc-x', amount: 1, minAcceptableAmount: 1.5 }, services: [g] }).code, 'COMPUTE_PRICE');
    assert.equal(acceptPriceGate({ job: { serviceId: 'svc-x', amount: 1.5, minAcceptableAmount: 1.5 }, services: [g] }).ok, true);
  }
  // A price that is no price is held whatever the floor says (it was accepted from the floor on, before the price list counted).
  const odd = { id: 'svc-x', serviceType: 'gpu-rental', price: 'garbage' };
  for (const amount of [1, 1.5]) assert.equal(acceptPriceGate({ job: { serviceId: 'svc-x', amount, minAcceptableAmount: 1.5 }, services: [odd] }).code, 'LISTING_CURRENCY');
  const at = (amount) => acceptPriceGate({ job: { serviceId: 'svc-g', amount, minAcceptableAmount: 1.5 }, services: [gpu] });
  assert.equal(at(1.49999999).ok, true);  // 1 sat short: accepted (backend slack)
  assert.equal(at(1.49999998).code, 'COMPUTE_PRICE'); // 2 sats short: refused
  const lab = { id: 'svc-d', serviceType: 'agent', price: 10 };
  assert.equal(acceptPriceGate({ job: { serviceId: 'svc-d', amount: 7.49999999, minAcceptableAmount: 7.5 }, services: [lab] }).ok, true);
  assert.equal(acceptPriceGate({ job: { serviceId: 'svc-d', amount: 7.49999998, minAcceptableAmount: 7.5 }, services: [lab] }).ok, false);
});

test('fix round 2: a present but unreadable GPU floor is refused', () => {
  for (const f of ['abc', 'NaN', '-1']) {
    // amount = listed price: only the floor guard refuses it
    assert.equal(acceptPriceGate({ job: { serviceId: 'svc-g', amount: 2, minAcceptableAmount: f }, services: [gpu] }).code, 'COMPUTE_PRICE', String(f));
  }
});

// Merge of main into the launch line: the launch line fell back to the job's own kind when
// the listing row carried none, so a model hire kept the model rule. The one gate keeps it.
test('a model hire keeps the model rule when the listing row names no kind', () => {
  const bare = { id: 'svc-m', price: 0 };
  assert.equal(acceptPriceGate({ job: { serviceId: 'svc-m', kind: 'model', amount: 1 }, services: [bare] }).code, 'MODEL_PRICE_UNSET');
  assert.equal(acceptPriceGate({ job: { serviceId: 'svc-m', serviceType: 'api-endpoint', amount: 1 }, services: [bare] }).code, 'MODEL_PRICE_UNSET');
  assert.equal(acceptPriceGate({ job: { serviceId: 'svc-m', amount: 1 }, services: [bare] }).ok, true); // labour, unpriced
  // The listing's own kind still wins over what the job claims.
  assert.equal(acceptPriceGate({ job: { serviceId: 'svc-g', serviceType: 'agent', amount: 4 }, services: [{ id: 'svc-g', serviceType: 'gpu-rental', price: 2 }] }).code, 'COMPUTE_PRICE');
});
