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

// Task 1.3 (payment-integrity roadmap 2026-12-05): every listed hire auto-accepts, bounty
// awards are gated, and the backend's data-sharing floor (minAcceptableAmount) is honoured.
const { priceGateHold, LISTING_MISS_REFRESH } = require('../src/listing-price');

test('no listing is a permanent skip', () => {
  const r = acceptPriceGate({ job: { amount: 5 }, services: [labour] });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NO_LISTING');
  assert.equal(r.skip, true);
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

test('a listing miss forces one service refresh after 10 misses; NO_LISTING marks the job seen', () => {
  const state = { _inviteHeld: new Set(), seen: new Map() };
  const unknown = { ok: false, code: 'LISTING_UNKNOWN', message: 'x' };
  const logs = [];
  const orig = console.warn; console.warn = (m) => logs.push(m);
  try {
    let refreshes = 0;
    for (let i = 0; i < LISTING_MISS_REFRESH * 2; i++) if (priceGateHold(state, 'job-1', unknown).refresh) refreshes++;
    assert.equal(LISTING_MISS_REFRESH, 10);
    assert.equal(refreshes, 2);
    const skip = { ok: false, code: 'NO_LISTING', skip: true, message: 'y' };
    priceGateHold(state, 'job-2', skip); priceGateHold(state, 'job-2', skip);
    assert.ok(state.seen.has('job-2'));
  } finally { console.warn = orig; }
  assert.equal(logs.filter((l) => l.includes('job-2')).length, 1, 'logged once per job');
});

test('all three auto-accept paths in cli.js call the gate before signing the accept', () => {
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const bounty = cli.slice(cli.indexOf("case 'bounty.awarded': {"));
  const bGate = bounty.indexOf('acceptPriceGate({ job: fullJob');
  const bAccept = bounty.indexOf('agent.client.acceptJob(bountyJobId');
  assert.ok(bGate > 0 && bGate < bAccept, 'bounty.awarded gate precedes accept');
  for (const marker of ["case 'job.requested': {", "case 'bounty.awarded': {"]) {
    const seg = cli.slice(cli.indexOf(marker), cli.indexOf(marker) + 6000);
    assert.match(seg, /priceGateHold\(state, /);
  }
  const poll = cli.slice(0, cli.indexOf('agent.client.acceptJob(job.id, acceptSig, timestamp, agentInfo.address)'));
  assert.match(poll.slice(-2500), /priceGateHold\(state, job\.id, priceGate\)/);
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

test('fix round: the GPU floor holds even when the listed price is unreadable or 0; 1 sat of slack like the backend', () => {
  for (const price of [0, 'garbage', null]) {
    const g = { id: 'svc-x', serviceType: 'gpu-rental', price };
    assert.equal(acceptPriceGate({ job: { serviceId: 'svc-x', amount: 1, minAcceptableAmount: 1.5 }, services: [g] }).code, 'COMPUTE_PRICE');
    assert.equal(acceptPriceGate({ job: { serviceId: 'svc-x', amount: 1.5, minAcceptableAmount: 1.5 }, services: [g] }).ok, true);
  }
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
