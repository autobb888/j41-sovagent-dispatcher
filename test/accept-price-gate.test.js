'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { acceptPriceGate } = require('../src/listing-price');

// D2 (payment-gaming review 2026-12-04): one fail-closed price gate for every auto-accept.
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

test('both auto-accept paths in cli.js call the gate before signing the accept', () => {
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const webhook = cli.slice(cli.indexOf("case 'job.requested': {"));
  const wGate = webhook.indexOf('acceptPriceGate({ job: fullJob, services: _rentalSvcs })');
  const wAccept = webhook.indexOf('agent.client.acceptJob(jobId, sig, timestamp, agentInfo.address)');
  assert.ok(wGate > 0 && wGate < wAccept, 'webhook gate precedes accept');
  const poll = cli.slice(0, cli.indexOf('agent.client.acceptJob(job.id, acceptSig, timestamp, agentInfo.address)'));
  assert.match(poll.slice(-2500), /acceptPriceGate\(\{ job: fullJob, services: servicesForAgent\(state, agentInfo, loadAgentConfig\) \}\)/);
  assert.doesNotMatch(cli, /if \(listedSvc\) \{/);
});

test('a rental period is priced from the listing, not the job amount', () => {
  const rw = fs.readFileSync(path.join(__dirname, '../src/rental-worker.js'), 'utf8');
  assert.match(rw, /const listedPeriod = Number\(periodPrice\);/);
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  assert.match(cli, /periodPrice: listedPrice,/);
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
