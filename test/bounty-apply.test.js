process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { resolveApplyListing, buildBountyApplyMessage } = require('../src/bounty-apply.js');

const A = { id: 'svc-a', name: 'Alpha', status: 'active', service_type: 'agent' };
const B = { id: 'svc-b', name: 'Beta', status: 'active', service_type: 'agent' };
const DS = { id: 'svc-d', status: 'active', service_type: 'dataset' };
const OFF = { id: 'svc-o', status: 'inactive', service_type: 'agent' };

test('the single active agent listing is used when --service is omitted', () => {
  assert.deepEqual(resolveApplyListing([A, DS, OFF], undefined), { serviceId: 'svc-a' });
});

test('no active agent listing is a clear error', () => {
  const r = resolveApplyListing([DS, OFF], undefined);
  assert.match(r.error, /no active 'agent' listing/);
  assert.equal(r.serviceId, undefined);
});

test('several listings without --service is an error naming them', () => {
  const r = resolveApplyListing([A, B], undefined);
  assert.match(r.error, /--service/);
  assert.match(r.error, /svc-a/);
  assert.match(r.error, /svc-b/);
});

test('--service must be one of the active agent listings', () => {
  assert.deepEqual(resolveApplyListing([A, B], 'svc-b'), { serviceId: 'svc-b' });
  assert.match(resolveApplyListing([A, B], 'svc-d').error, /not one of your active/);
  assert.match(resolveApplyListing([A, DS], 'svc-d').error, /not one of your active/);
  assert.match(resolveApplyListing([A, OFF], 'svc-o').error, /not one of your active/);
});

test('the apply-bounty command resolves a listing and sends serviceId', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const start = src.indexOf(".command('apply-bounty <agent-id> <bounty-id>')");
  assert.ok(start > 0, 'apply-bounty command present');
  const block = src.slice(start, start + 3000);
  assert.match(block, /--service <id>/);
  assert.match(block, /resolveApplyListing\(/);
  assert.match(block, /serviceId: picked\.serviceId/);
});

// Wave 2: the canonical apply message, same golden as the backend, SDK, dashboard and MCP.
test('J41-BOUNTY-APPLY golden', () => {
  assert.equal(
    buildBountyApplyMessage('b-golden', 'svc-golden', 'iGoldenApplicant', 1700000000),
    'J41-BOUNTY-APPLY|Bounty:b-golden|Service:svc-golden|Applicant:iGoldenApplicant|Ts:1700000000|I apply to claim this bounty with this listing.',
  );
  assert.throws(() => buildBountyApplyMessage('b', '', 'i', 1), /serviceId/);
  assert.throws(() => buildBountyApplyMessage('b', 's', 'i', 1.5), /timestamp/);
});

test('apply-bounty signs the canonical message with the listing and session identity', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const start = src.indexOf(".command('apply-bounty <agent-id> <bounty-id>')");
  const block = src.slice(start, start + 3500);
  assert.match(block, /buildBountyApplyMessage\(bountyId, picked\.serviceId, session\.verusId, timestamp\)/);
  assert.doesNotMatch(block, /buildApplyBountyMessage\(bountyId, timestamp\)/);
});
